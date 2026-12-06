import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createState,
  engine,
  chooseAxis,
  mode,
  snapshot,
  signalMap,
  PHASES,
  DIRECTIONS,
} from '../server/domain.js';

function rig() {
  const s = createState('B', 'Bay B');
  let clock = 100000;
  const d = () => engine(s, clock);
  function step(ms) {
    clock += ms;
    d().advance();
  }
  function ack(actual_state) {
    return d().acknowledge({ response: 'ACK', command_id: s.pending.command_id, actual_state });
  }
  function arrive(id, dir, kind = 'TRUCK', seq = 1, type = 'VEHICLE_ARRIVED') {
    return d().telemetry({
      vehicle_id: id,
      vehicle_type: kind,
      direction: dir,
      sequence_no: seq,
      type,
      event_id: id + seq,
      timestamp: '2026-01-05T10:00:00Z',
    });
  }
  d().issue('ALL_RED');
  return { s, d, step, ack, arrive, now: () => clock };
}
function green(r) {
  r.ack();
  r.arrive('one', 'NORTH');
  r.step(2000);
  r.ack();
  assert.equal(r.s.actual_state, 'NS_GREEN');
}
test('feedback at the deadline trips fail-safe before a worker tick', () => {
  const r = rig();
  const command_id = r.s.pending.command_id;
  const atDeadline = engine(r.s, r.s.pending.expires_at);
  assert.equal(atDeadline.acknowledge({ response: 'ACK', command_id }), 'stale');
  assert.equal(r.s.actual_state, 'UNKNOWN');
  assert.equal(mode(r.s), 'DEGRADED');
  assert.notEqual(r.s.pending.command_id, command_id);
});

test('the only expressible phases have no conflicting green', () => {
  for (const phase of PHASES) {
    const lamps = signalMap(phase);
    assert.equal(lamps.NORTH, lamps.SOUTH);
    assert.equal(lamps.EAST, lamps.WEST);
    assert.ok(!(lamps.NORTH === 'GREEN' && lamps.EAST === 'GREEN'));
  }
});

test('emergency on opposing axis starts clearance immediately and both timers start at confirmation', () => {
  const r = rig();
  green(r);
  r.arrive('ambulance', 'WEST', 'EMERGENCY');
  assert.equal(r.s.desired_state, 'NS_YELLOW');
  assert.equal(r.s.actual_state, 'NS_GREEN');
  r.step(2500);
  r.ack();
  r.step(4999);
  assert.equal(r.s.pending, null);
  r.step(1);
  assert.equal(r.s.desired_state, 'ALL_RED');
  r.step(3200);
  r.ack();
  r.step(1999);
  assert.equal(r.s.pending, null);
  r.step(1);
  assert.equal(r.s.desired_state, 'EW_GREEN');
  r.ack();
  assert.equal(r.s.actual_state, 'EW_GREEN');
});

test('new demand during clearance selects the current target without resetting yellow or skipping red', () => {
  const r = rig();
  green(r);
  r.d().operator({ type: 'MANUAL_GREEN_REQUEST', direction: 'WEST' });
  r.ack();
  r.step(4500);
  r.arrive('rescue', 'SOUTH', 'EMERGENCY');
  r.step(500);
  assert.equal(r.s.desired_state, 'ALL_RED');
  r.ack();
  r.step(2000);
  assert.equal(r.s.desired_state, 'NS_GREEN');
  assert.equal(r.s.manual, null);
});

test('opposing emergency fences an unconfirmed green immediately', () => {
  const r = rig();
  r.ack();
  r.arrive('truck', 'NORTH');
  r.step(2000);
  const old = r.s.pending.command_id;
  r.arrive('rescue', 'EAST', 'EMERGENCY');
  assert.equal(r.s.desired_state, 'NS_YELLOW');
  assert.equal(r.d().acknowledge({ command_id: old, response: 'ACK' }), 'stale');
  r.ack();
  r.step(5000);
  r.ack();
  r.step(2000);
  assert.equal(r.s.desired_state, 'EW_GREEN');
});

test('manual lease arbitration, rejection, preemption, expiration and return to automatic', () => {
  const r = rig();
  green(r);
  const manual = (direction) => r.d().operator({ type: 'MANUAL_GREEN_REQUEST', direction });
  assert.equal(manual('NORTH').status, 200);
  assert.equal(manual('EAST').status, 409);
  r.arrive('rescue', 'NORTH', 'EMERGENCY');
  assert.equal(mode(r.s), 'EMERGENCY');
  assert.equal(r.s.manual, null);
  assert.equal(manual('EAST').status, 409);
  r.arrive('rescue', 'NORTH', 'EMERGENCY', 2, 'VEHICLE_CLEARED');
  manual('NORTH');
  r.step(29999);
  assert.equal(mode(r.s), 'MANUAL');
  r.step(1);
  assert.equal(mode(r.s), 'AUTOMATIC');
  manual('NORTH');
  r.d().operator({ type: 'RETURN_TO_AUTOMATIC' });
  assert.equal(r.s.manual, null);
});

test('normal scheduling is deterministic, considers priority, queue size, age, and promotes a starved phase', () => {
  const r = rig();
  r.ack();
  r.arrive('light', 'EAST', 'EMPLOYEE_VEHICLE');
  r.arrive('heavy', 'SOUTH', 'TRUCK');
  assert.equal(chooseAxis(r.s, r.now()), 'NS');
  for (let i = 0; i < 4; i++) r.arrive('light' + i, 'EAST', 'EMPLOYEE_VEHICLE');
  assert.equal(chooseAxis(r.s, r.now()), 'EW');
  r.s.actual_state = 'NS_GREEN';
  for (let i = 0; i < 100; i++) r.arrive('bulk' + i, 'NORTH');
  assert.equal(chooseAxis(r.s, r.now() + 29999), 'NS');
  assert.equal(chooseAxis(r.s, r.now() + 30000), 'EW');
  r.s.actual_state = 'ALL_RED';
  const ties = rig();
  ties.ack();
  ties.arrive('a', 'WEST');
  ties.arrive('b', 'SOUTH');
  assert.equal(chooseAxis(ties.s, ties.now()), 'NS');
  const older = rig();
  older.ack();
  older.arrive('a', 'EAST');
  older.step(1000);
  older.arrive('b', 'NORTH');
  assert.equal(chooseAxis(older.s, older.now()), 'EW');
});

test('clear-before-arrival, replayed sequences, repeated arrivals and movement preserve queue counts', () => {
  const r = rig();
  r.ack();
  r.arrive('v', 'EAST', 'TRUCK', 9, 'VEHICLE_CLEARED');
  assert.equal(r.arrive('v', 'EAST', 'TRUCK', 8), 'stale');
  assert.deepEqual(Object.values(snapshot(r.s).queues), [0, 0, 0, 0]);
  r.arrive('v', 'EAST', 'TRUCK', 10);
  const since = r.s.vehicles['v:v'].since;
  r.step(10);
  r.arrive('v', 'EAST', 'TRUCK', 11);
  assert.equal(r.s.vehicles['v:v'].since, since);
  r.arrive('v', 'NORTH', 'TRUCK', 12);
  assert.equal(snapshot(r.s).queues.NORTH, 1);
  assert.equal(snapshot(r.s).queues.EAST, 0);
  assert.equal(r.arrive('v', 'SOUTH', 'TRUCK', 12, 'VEHICLE_CLEARED'), 'stale');
});

test('timeout fences late replies and an explicit recovery gates the next green', () => {
  const r = rig();
  green(r);
  r.arrive('e', 'EAST', 'EMERGENCY');
  const stale = r.s.pending.command_id;
  r.step(4000);
  assert.equal(mode(r.s), 'DEGRADED');
  assert.equal(r.d().acknowledge({ response: 'ACK', command_id: stale }), 'stale');
  assert.equal(r.s.actual_state, 'NS_GREEN');
  r.ack();
  r.step(5000);
  r.ack();
  r.step(60000);
  assert.equal(r.s.actual_state, 'ALL_RED');
  assert.equal(r.s.pending, null);
  assert.equal(r.d().operator({ type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' }).status, 409);
  r.d().operator({ type: 'RECOVER_CONTROLLER' });
  assert.equal(r.s.desired_state, 'EW_GREEN');
});

test('mismatched feedback and NACK trip fail-safe, repeated loss suspends and can be recovered', () => {
  const r = rig();
  r.ack('EW_GREEN');
  assert.equal(mode(r.s), 'DEGRADED');
  assert.equal(r.s.desired_state, 'EW_YELLOW');
  assert.equal(r.s.actual_state, 'EW_GREEN');
  r.d().acknowledge({ command_id: r.s.pending.command_id, response: 'NACK' });
  assert.equal(r.s.fault.suspended, true);
  assert.equal(r.s.pending, null);
  r.d().operator({ type: 'RECOVER_CONTROLLER' });
  r.ack();
  r.step(5000);
  r.ack();
  r.step(1999);
  assert.equal(mode(r.s), 'DEGRADED');
  r.step(1);
  assert.equal(mode(r.s), 'AUTOMATIC');
});

test('seeded interleavings preserve confirmed clearance intervals across 6,000 simulated inputs', () => {
  const r = rig();
  let seed = 98127,
    prior = 'UNKNOWN',
    at = 0;
  const rnd = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const seq = new Map();
  for (let i = 0; i < 6000; i++) {
    r.step(rnd(560));
    const action = rnd(8);
    if (action < 3) {
      const id = 'v' + rnd(18);
      const n = (seq.get(id) || 0) + 1;
      seq.set(id, n);
      r.arrive(
        id,
        DIRECTIONS[rnd(4)],
        rnd(3) === 0 ? 'EMERGENCY' : 'TRUCK',
        n,
        action === 0 ? 'VEHICLE_CLEARED' : 'VEHICLE_ARRIVED',
      );
    } else if (action === 3)
      r.d().operator({ type: 'MANUAL_GREEN_REQUEST', direction: DIRECTIONS[rnd(4)] });
    else if (action === 4 && r.s.fault) r.d().operator({ type: 'RECOVER_CONTROLLER' });
    else if (r.s.pending) {
      if (rnd(60) === 0)
        r.d().acknowledge({ response: 'NACK', command_id: r.s.pending.command_id });
      else r.ack();
    }
    const curr = r.s.actual_state;
    if (curr !== prior) {
      if (curr.endsWith('_GREEN')) {
        assert.equal(prior, 'ALL_RED');
        assert.ok(r.now() - at >= 2000);
      }
      if (prior.endsWith('_GREEN')) assert.equal(curr, prior.replace('GREEN', 'YELLOW'));
      if (prior.endsWith('_YELLOW') && curr === 'ALL_RED') assert.ok(r.now() - at >= 5000);
      prior = curr;
      at = r.now();
    }
    if (r.s.fault) assert.ok(!r.s.desired_state.endsWith('_GREEN'));
    const q = snapshot(r.s).queues;
    assert.ok(Object.values(q).every((n) => n >= 0));
  }
});
