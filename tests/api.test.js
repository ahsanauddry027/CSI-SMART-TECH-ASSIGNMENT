import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { InterlockService } from '../server/application/interlock-service.js';
import { createHttpServer } from '../server/transport/http.js';

/** A service on an in-memory database with a hand-held clock, served over real HTTP. */
async function fixture(t) {
  let clock = 100000;
  const service = InterlockService.open({ filename: ':memory:', clock: () => clock });
  service.start();
  const server = createHttpServer(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/';
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    service.close();
  });
  async function request(path, body) {
    const response = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { code: response.status, data: await response.json() };
  }
  return {
    service,
    request,
    url,
    junctionA: () => service.getSnapshot('A'),
    /** Moves time forward by one controller cycle. */
    wait(ms) {
      clock += ms;
      service.runControllerCycle();
    },
  };
}

const arrival = (id, extra = {}) => ({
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
  const truck = arrival('t');
  const emergency = arrival('e', { vehicle_type: 'EMERGENCY', direction: 'WEST' });
  const responses = await Promise.all([
    ...Array.from({ length: 32 }, () => f.request('telemetry/events', truck)),
    f.request('telemetry/events', emergency),
    f.request('junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' }),
    f.request('telemetry/events', arrival('b', { junction_id: 'B', vehicle_id: 't' })),
  ]);
  assert.equal(responses.filter((r) => r.data.outcome === 'duplicate').length, 31);
  const a = (await f.request('junctions/A')).data;
  assert.deepEqual(a.queues, { NORTH: 1, EAST: 0, SOUTH: 0, WEST: 1 });
  assert.equal(a.mode, 'EMERGENCY');
  assert.equal(a.manual, null);
  assert.equal((await f.request('junctions/B')).data.mode, 'AUTOMATIC');
  assert.equal((await f.request('junctions')).data.length, 2);
  assert.equal((await f.request('telemetry/events', { ...truck, direction: 'WEST' })).code, 409);
  const filtered = (
    await f.request('junctions/A/history?type=VEHICLE_ARRIVED&direction=WEST&mode=EMERGENCY')
  ).data;
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].details.event_id, 'e');
  const firstPage = (await f.request('junctions/A/history?limit=4')).data;
  const nextPage = (await f.request('junctions/A/history?limit=4&before=' + firstPage.at(-1).id)).data;
  assert.ok(nextPage[0].id < firstPage.at(-1).id);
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
    assert.equal((await f.request('telemetry/events', arrival('bad', extra))).code, 400);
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
  assert.equal((await fetch(f.url + 'junctions/A/commands')).status, 405);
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
    (await f.request('telemetry/events', arrival('big', { vehicle_id: 'x'.repeat(18000) }))).code,
    413,
  );
  assert.equal((await f.request('junctions/A')).data.vehicles.length, 0);
});

test('delayed deliveries, timeout fencing, offline, NACK and explicit recovery via HTTP', async (t) => {
  const f = await fixture(t);
  const reply = (data) => f.request('controller/ack', { junction_id: 'A', ...data });
  let commandId = f.junctionA().pending.command_id;
  assert.equal(
    (await reply({ response: 'DELAYED_ACK', command_id: commandId, delay_ms: 1200 })).data.outcome,
    'scheduled',
  );
  f.wait(1000);
  assert.equal(f.junctionA().actual_state, 'UNKNOWN');
  f.wait(200);
  assert.equal(f.junctionA().actual_state, 'ALL_RED');
  await f.request('telemetry/events', arrival('t'));
  f.wait(2000);
  commandId = f.junctionA().pending.command_id;
  await reply({ response: 'DELAYED_ACK', command_id: commandId, delay_ms: 5000 });
  f.wait(4000);
  assert.equal(f.junctionA().mode, 'DEGRADED');
  f.wait(1000);
  assert.equal((await f.request('junctions/A/history?type=STALE_ACK_IGNORED')).data.length, 1);
  await reply({ response: 'OFFLINE' });
  assert.equal(f.junctionA().controller_status, 'OFFLINE');
  await f.request('junctions/A/controller-config', { auto_ack: false });
  await f.request('junctions/A/commands', { type: 'RECOVER_CONTROLLER' });
  assert.equal(
    (await reply({ response: 'NACK', command_id: f.junctionA().pending.command_id })).data.outcome,
    'degraded',
  );
  assert.equal(f.junctionA().fault.suspended, true);
  await f.request('junctions/A/commands', { type: 'RECOVER_CONTROLLER' });
  await reply({ response: 'ACK', command_id: f.junctionA().pending.command_id });
  f.wait(5000);
  assert.equal(f.junctionA().desired_state, 'ALL_RED');
  await reply({ response: 'ACK', command_id: f.junctionA().pending.command_id });
  f.wait(2000);
  assert.equal(f.junctionA().fault, null);
  assert.equal(f.junctionA().desired_state, 'NS_GREEN');
});

test('audit cannot be changed and failed audit insert rolls back both state and event receipt', async (t) => {
  const f = await fixture(t);
  const db = f.service.database;
  assert.throws(() => db.exec("UPDATE audit_log SET mode='MANUAL'"), /append-only/);
  assert.throws(() => db.exec('DELETE FROM audit_log'), /append-only/);
  db.exec(
    "CREATE TRIGGER inject_failure BEFORE INSERT ON audit_log WHEN NEW.type='VEHICLE_ARRIVED' BEGIN SELECT RAISE(ABORT,'injected'); END;",
  );
  assert.throws(() => f.service.ingestTelemetry(arrival('retry')), /injected/);
  assert.equal(f.junctionA().vehicles.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telemetry_receipts').get().n, 0);
  db.exec('DROP TRIGGER inject_failure');
  assert.equal(f.service.ingestTelemetry(arrival('retry')).body.outcome, 'applied');
});

test('change notifications fire only after commit', async (t) => {
  const f = await fixture(t);
  const notified = [];
  f.service.on('change', ({ auditEntries }) => notified.push(...auditEntries.map((e) => e.type)));
  f.service.database.exec(
    "CREATE TRIGGER inject_failure BEFORE INSERT ON audit_log WHEN NEW.type='VEHICLE_ARRIVED' BEGIN SELECT RAISE(ABORT,'injected'); END;",
  );
  assert.throws(() => f.service.ingestTelemetry(arrival('x')));
  assert.deepEqual(notified, [], 'a rolled-back input is never announced');
  f.service.database.exec('DROP TRIGGER inject_failure');
  f.service.ingestTelemetry(arrival('x'));
  assert.ok(notified.includes('VEHICLE_ARRIVED'));
});
