import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../server/store.js';
import { httpServer } from '../server/http.js';
import { snapshot } from '../server/domain.js';

async function fixture(t) {
  let clock = 100000;
  const store = new Store(':memory:', () => clock);
  store.boot();
  const server = httpServer(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/';
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    store.db.close();
  });
  async function request(path, body) {
    const r = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { code: r.status, data: await r.json() };
  }
  return {
    store,
    request,
    url,
    step(ms) {
      clock += ms;
      store.tick();
    },
  };
}
const event = (id, extra = {}) => ({
  junction_id: 'A',
  event_id: id,
  vehicle_id: id,
  vehicle_type: 'TRUCK',
  direction: 'NORTH',
  sequence_no: 1,
  type: 'VEHICLE_ARRIVED',
  timestamp: '2026-01-01T12:00:00Z',
  ...extra,
});

test('parallel HTTP events, retries and operator intents are atomic and isolated by junction', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('junctions', { id: 'B', name: 'Receiving bay' })).code, 201);
  const truck = event('t');
  const emergency = event('e', { vehicle_type: 'EMERGENCY', direction: 'WEST' });
  const jobs = [
    ...Array.from({ length: 32 }, () => f.request('telemetry/events', truck)),
    f.request('telemetry/events', emergency),
    f.request('junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' }),
    f.request('telemetry/events', event('b', { junction_id: 'B', vehicle_id: 't' })),
  ];
  const ran = await Promise.all(jobs);
  assert.equal(ran.filter((r) => r.data.outcome === 'duplicate').length, 31);
  const a = (await f.request('junctions/A')).data;
  assert.deepEqual(a.queues, { NORTH: 1, EAST: 0, SOUTH: 0, WEST: 1 });
  assert.equal(a.mode, 'EMERGENCY');
  assert.equal(a.manual, null);
  assert.equal((await f.request('junctions/B')).data.mode, 'AUTOMATIC');
  assert.equal((await f.request('junctions')).data.length, 2);
  assert.equal((await f.request('telemetry/events', { ...truck, direction: 'WEST' })).code, 409);
  const hist = (
    await f.request('junctions/A/history?type=VEHICLE_ARRIVED&direction=WEST&mode=EMERGENCY')
  ).data;
  assert.equal(hist.length, 1);
  assert.equal(hist[0].details.event_id, 'e');
  const first = (await f.request('junctions/A/history?limit=4')).data;
  const next = (await f.request('junctions/A/history?limit=4&before=' + first.at(-1).id)).data;
  assert.ok(next[0].id < first.at(-1).id);
});

test('malformed telemetry and direct state writes leave queues unchanged', async (t) => {
  const f = await fixture(t);
  for (const extra of [
    { direction: 'UP' },
    { type: 'HACK' },
    { sequence_no: -1 },
    { sequence_no: 1.5 },
    { vehicle_id: '' },
    { timestamp: '2026-02-31T10:00:00Z' },
    { timestamp: 'yesterday' },
    { vehicle_type: 'AGV' },
    { actual_state: 'EW_GREEN' },
  ])
    assert.equal((await f.request('telemetry/events', event('bad', extra))).code, 400);
  for (const body of [
    null,
    [],
    {},
    { type: 'MANUAL_GREEN_REQUEST', direction: 'WEST', actual_state: 'EW_GREEN' },
  ])
    assert.equal((await f.request('junctions/A/commands', body)).code, 400);
  assert.equal((await f.request('junctions', { id: 'A', name: 'Duplicate' })).code, 409);
  assert.equal((await f.request('junctions', { id: 'bad/id', name: 'No' })).code, 400);
  assert.equal((await f.request('junctions/Z')).code, 404);
  assert.equal((await f.request('junctions/A/history?limit=10001')).code, 400);
  assert.equal((await f.request('junctions/A/history?mode=FAST')).code, 400);
  assert.equal(
    (await fetch(f.url + 'telemetry/events', { method: 'POST', body: '{}' })).status,
    415,
  );
  assert.equal(
    (
      await fetch(f.url + 'telemetry/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      })
    ).status,
    400,
  );
  assert.equal(
    (await f.request('telemetry/events', event('big', { vehicle_id: 'x'.repeat(18000) }))).code,
    413,
  );
  assert.equal((await f.request('junctions/A')).data.vehicles.length, 0);
});

test('delayed deliveries, timeout fencing, offline, NACK and explicit recovery via HTTP', async (t) => {
  const f = await fixture(t);
  const ack = (data) => f.request('controller/ack', { junction_id: 'A', ...data });
  const state = () => f.store.read('A');
  let cmd = state().pending.command_id;
  assert.equal(
    (await ack({ response: 'DELAYED_ACK', command_id: cmd, delay_ms: 1200 })).data.outcome,
    'scheduled',
  );
  f.step(1000);
  assert.equal(state().actual_state, 'UNKNOWN');
  f.step(200);
  assert.equal(state().actual_state, 'ALL_RED');
  await f.request('telemetry/events', event('t'));
  f.step(2000);
  cmd = state().pending.command_id;
  await ack({ response: 'DELAYED_ACK', command_id: cmd, delay_ms: 5000 });
  f.step(4000);
  assert.equal(snapshot(state()).mode, 'DEGRADED');
  f.step(1000);
  assert.equal((await f.request('junctions/A/history?type=STALE_ACK_IGNORED')).data.length, 1);
  await ack({ response: 'OFFLINE' });
  assert.equal(state().controller_status, 'OFFLINE');
  await f.request('junctions/A/controller-config', { auto_ack: false });
  await f.request('junctions/A/commands', { type: 'RECOVER_CONTROLLER' });
  assert.equal(
    (await ack({ response: 'NACK', command_id: state().pending.command_id })).data.outcome,
    'degraded',
  );
  assert.equal(state().fault.suspended, true);
  await f.request('junctions/A/commands', { type: 'RECOVER_CONTROLLER' });
  await ack({ response: 'ACK', command_id: state().pending.command_id });
  f.step(5000);
  assert.equal(state().desired_state, 'ALL_RED');
  await ack({ response: 'ACK', command_id: state().pending.command_id });
  f.step(2000);
  assert.equal(state().fault, null);
  assert.equal(state().desired_state, 'NS_GREEN');
});

test('audit cannot be changed and failed audit insert rolls back both state and event receipt', async (t) => {
  const f = await fixture(t);
  const db = f.store.db;
  assert.throws(() => db.exec("UPDATE audit SET mode='MANUAL'"), /append-only/);
  assert.throws(() => db.exec('DELETE FROM audit'), /append-only/);
  db.exec(
    "CREATE TRIGGER inject_failure BEFORE INSERT ON audit WHEN NEW.type='VEHICLE_ARRIVED' BEGIN SELECT RAISE(ABORT,'injected'); END;",
  );
  assert.throws(() => f.store.ingest(event('retry')), /injected/);
  assert.equal(snapshot(f.store.read('A')).vehicles.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 0);
  db.exec('DROP TRIGGER inject_failure');
  assert.equal(f.store.ingest(event('retry')).outcome, 'applied');
});
