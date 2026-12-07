import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTIONS,
  JunctionEngine,
  SIGNAL_PHASES,
  chooseNextAxis,
  createJunctionState,
  lampsForPhase,
  operatingMode,
  toSnapshot,
} from '../server/domain/index.js';

/** A junction driven by a hand-held clock, with no database, HTTP or browser involved. */
function junctionRig() {
  const state = createJunctionState('B', 'Bay B');
  let clock = 100000;
  const engine = () => new JunctionEngine(state, clock);
  const rig = {
    state,
    engine,
    now: () => clock,
    /** Moves time forward and lets the engine react, as the controller worker would. */
    wait(ms) {
      clock += ms;
      engine().advance();
    },
    /** Confirms the outstanding command, optionally reporting a different phase. */
    ack(actual_state) {
      return engine().acknowledge({ response: 'ACK', command_id: state.pending.command_id, actual_state });
    },
    arrive(vehicleId, direction, vehicleType = 'TRUCK', sequenceNo = 1, type = 'VEHICLE_ARRIVED') {
      return engine().ingestTelemetry({
        vehicle_id: vehicleId,
        vehicle_type: vehicleType,
        direction,
        sequence_no: sequenceNo,
        type,
        event_id: vehicleId + sequenceNo,
        timestamp: '2026-01-05T10:00:00Z',
      });
    },
    command: (command) => engine().handleOperatorCommand(command),
  };
  engine().initialize();
  return rig;
}

/** Confirms all-red, queues a northbound truck and confirms NS green. */
function reachNorthSouthGreen(rig) {
  rig.ack();
  rig.arrive('one', 'NORTH');
  rig.wait(2000);
  rig.ack();
  assert.equal(rig.state.actual_state, 'NS_GREEN');
}

test('feedback at the deadline trips fail-safe before a worker tick', () => {
  const rig = junctionRig();
  const commandId = rig.state.pending.command_id;
  const atDeadline = new JunctionEngine(rig.state, rig.state.pending.expires_at);
  assert.equal(atDeadline.acknowledge({ response: 'ACK', command_id: commandId }), 'stale');
  assert.equal(rig.state.actual_state, 'UNKNOWN');
  assert.equal(operatingMode(rig.state), 'DEGRADED');
  assert.notEqual(rig.state.pending.command_id, commandId);
});

test('the only expressible phases have no conflicting green', () => {
  for (const phase of SIGNAL_PHASES) {
    const lamps = lampsForPhase(phase);
    assert.equal(lamps.NORTH, lamps.SOUTH);
    assert.equal(lamps.EAST, lamps.WEST);
    assert.ok(!(lamps.NORTH === 'GREEN' && lamps.EAST === 'GREEN'));
  }
});

test('emergency on opposing axis starts clearance immediately and both timers start at confirmation', () => {
  const rig = junctionRig();
  reachNorthSouthGreen(rig);
  rig.arrive('ambulance', 'WEST', 'EMERGENCY');
  assert.equal(rig.state.desired_state, 'NS_YELLOW');
  assert.equal(rig.state.actual_state, 'NS_GREEN');
  rig.wait(2500);
  rig.ack();
  rig.wait(4999);
  assert.equal(rig.state.pending, null);
  rig.wait(1);
  assert.equal(rig.state.desired_state, 'ALL_RED');
  rig.wait(3200);
  rig.ack();
  rig.wait(1999);
  assert.equal(rig.state.pending, null);
  rig.wait(1);
  assert.equal(rig.state.desired_state, 'EW_GREEN');
  rig.ack();
  assert.equal(rig.state.actual_state, 'EW_GREEN');
});

test('new demand during clearance selects the current target without resetting yellow or skipping red', () => {
  const rig = junctionRig();
  reachNorthSouthGreen(rig);
  rig.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'WEST' });
  rig.ack();
  rig.wait(4500);
  rig.arrive('rescue', 'SOUTH', 'EMERGENCY');
  rig.wait(500);
  assert.equal(rig.state.desired_state, 'ALL_RED');
  rig.ack();
  rig.wait(2000);
  assert.equal(rig.state.desired_state, 'NS_GREEN');
  assert.equal(rig.state.manual, null);
});

test('opposing emergency fences an unconfirmed green immediately', () => {
  const rig = junctionRig();
  rig.ack();
  rig.arrive('truck', 'NORTH');
  rig.wait(2000);
  const superseded = rig.state.pending.command_id;
  rig.arrive('rescue', 'EAST', 'EMERGENCY');
  assert.equal(rig.state.desired_state, 'NS_YELLOW');
  assert.equal(rig.engine().acknowledge({ command_id: superseded, response: 'ACK' }), 'stale');
  rig.ack();
  rig.wait(5000);
  rig.ack();
  rig.wait(2000);
  assert.equal(rig.state.desired_state, 'EW_GREEN');
});

test('manual lease arbitration, rejection, preemption, expiration and return to automatic', () => {
  const rig = junctionRig();
  reachNorthSouthGreen(rig);
  const requestGreen = (direction) => rig.command({ type: 'MANUAL_GREEN_REQUEST', direction });
  assert.equal(requestGreen('NORTH').accepted, true);
  assert.equal(requestGreen('EAST').accepted, false);
  rig.arrive('rescue', 'NORTH', 'EMERGENCY');
  assert.equal(operatingMode(rig.state), 'EMERGENCY');
  assert.equal(rig.state.manual, null);
  assert.equal(requestGreen('EAST').accepted, false);
  rig.arrive('rescue', 'NORTH', 'EMERGENCY', 2, 'VEHICLE_CLEARED');
  requestGreen('NORTH');
  rig.wait(29999);
  assert.equal(operatingMode(rig.state), 'MANUAL');
  rig.wait(1);
  assert.equal(operatingMode(rig.state), 'AUTOMATIC');
  requestGreen('NORTH');
  rig.command({ type: 'RETURN_TO_AUTOMATIC' });
  assert.equal(rig.state.manual, null);
});

test('normal scheduling is deterministic, considers priority, queue size, age, and promotes a starved phase', () => {
  const rig = junctionRig();
  rig.ack();
  rig.arrive('light', 'EAST', 'EMPLOYEE_VEHICLE');
  rig.arrive('heavy', 'SOUTH', 'TRUCK');
  assert.equal(chooseNextAxis(rig.state, rig.now()), 'NS');
  for (let i = 0; i < 4; i++) rig.arrive('light' + i, 'EAST', 'EMPLOYEE_VEHICLE');
  assert.equal(chooseNextAxis(rig.state, rig.now()), 'EW');
  rig.state.actual_state = 'NS_GREEN';
  for (let i = 0; i < 100; i++) rig.arrive('bulk' + i, 'NORTH');
  assert.equal(chooseNextAxis(rig.state, rig.now() + 29999), 'NS');
  assert.equal(chooseNextAxis(rig.state, rig.now() + 30000), 'EW');

  const tie = junctionRig();
  tie.ack();
  tie.arrive('a', 'WEST');
  tie.arrive('b', 'SOUTH');
  assert.equal(chooseNextAxis(tie.state, tie.now()), 'NS');

  const older = junctionRig();
  older.ack();
  older.arrive('a', 'EAST');
  older.wait(1000);
  older.arrive('b', 'NORTH');
  assert.equal(chooseNextAxis(older.state, older.now()), 'EW');
});

test('clear-before-arrival, replayed sequences, repeated arrivals and movement preserve queue counts', () => {
  const rig = junctionRig();
  rig.ack();
  rig.arrive('v', 'EAST', 'TRUCK', 9, 'VEHICLE_CLEARED');
  assert.equal(rig.arrive('v', 'EAST', 'TRUCK', 8), 'stale');
  assert.deepEqual(Object.values(toSnapshot(rig.state).queues), [0, 0, 0, 0]);
  rig.arrive('v', 'EAST', 'TRUCK', 10);
  const since = rig.state.vehicles['v:v'].since;
  rig.wait(10);
  rig.arrive('v', 'EAST', 'TRUCK', 11);
  assert.equal(rig.state.vehicles['v:v'].since, since);
  rig.arrive('v', 'NORTH', 'TRUCK', 12);
  assert.equal(toSnapshot(rig.state).queues.NORTH, 1);
  assert.equal(toSnapshot(rig.state).queues.EAST, 0);
  assert.equal(rig.arrive('v', 'SOUTH', 'TRUCK', 12, 'VEHICLE_CLEARED'), 'stale');
});

test('timeout fences late replies and an explicit recovery gates the next green', () => {
  const rig = junctionRig();
  reachNorthSouthGreen(rig);
  rig.arrive('e', 'EAST', 'EMERGENCY');
  const timedOut = rig.state.pending.command_id;
  rig.wait(4000);
  assert.equal(operatingMode(rig.state), 'DEGRADED');
  assert.equal(rig.engine().acknowledge({ response: 'ACK', command_id: timedOut }), 'stale');
  assert.equal(rig.state.actual_state, 'NS_GREEN');
  rig.ack();
  rig.wait(5000);
  rig.ack();
  rig.wait(60000);
  assert.equal(rig.state.actual_state, 'ALL_RED');
  assert.equal(rig.state.pending, null);
  assert.equal(rig.command({ type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' }).accepted, false);
  rig.command({ type: 'RECOVER_CONTROLLER' });
  assert.equal(rig.state.desired_state, 'EW_GREEN');
});

test('mismatched feedback and NACK trip fail-safe, repeated loss suspends and can be recovered', () => {
  const rig = junctionRig();
  rig.ack('EW_GREEN');
  assert.equal(operatingMode(rig.state), 'DEGRADED');
  assert.equal(rig.state.desired_state, 'EW_YELLOW');
  assert.equal(rig.state.actual_state, 'EW_GREEN');
  rig.engine().acknowledge({ command_id: rig.state.pending.command_id, response: 'NACK' });
  assert.equal(rig.state.fault.suspended, true);
  assert.equal(rig.state.pending, null);
  rig.command({ type: 'RECOVER_CONTROLLER' });
  rig.ack();
  rig.wait(5000);
  rig.ack();
  rig.wait(1999);
  assert.equal(operatingMode(rig.state), 'DEGRADED');
  rig.wait(1);
  assert.equal(operatingMode(rig.state), 'AUTOMATIC');
});

test('restart reconciliation releases a waiting emergency without an operator once clearance is confirmed', () => {
  const rig = junctionRig();
  reachNorthSouthGreen(rig);
  rig.arrive('rescue', 'EAST', 'EMERGENCY'); // NS yellow requested, then the service dies
  const interrupted = rig.state.pending.command_id;
  rig.wait(1500);
  rig.engine().reconcileAfterRestart();
  assert.equal(operatingMode(rig.state), 'DEGRADED');
  assert.equal(rig.state.fault.reset_requested, true);
  assert.equal(rig.state.pending.phase, 'NS_YELLOW');
  assert.notEqual(rig.state.pending.command_id, interrupted);
  assert.equal(rig.engine().acknowledge({ response: 'ACK', command_id: interrupted }), 'stale');
  rig.ack();
  rig.wait(4999);
  assert.equal(rig.state.pending, null, 'yellow is held for a full 5 s after the restart');
  rig.wait(1);
  rig.ack();
  rig.wait(1999);
  assert.equal(rig.state.pending, null, 'no green before 2 s of confirmed all-red');
  rig.wait(1);
  assert.equal(rig.state.fault, null);
  assert.equal(rig.state.desired_state, 'EW_GREEN');
});

test('restart during an unresolved controller fault still requires an operator', () => {
  const rig = junctionRig();
  reachNorthSouthGreen(rig);
  rig.engine().acknowledge({ response: 'OFFLINE' });
  rig.wait(4000); // protective command times out: retries suspended
  assert.equal(rig.state.fault.suspended, true);
  rig.engine().reconcileAfterRestart();
  assert.equal(rig.state.fault.reset_requested, false);
  rig.ack();
  rig.wait(5000);
  rig.ack();
  rig.wait(10000);
  assert.equal(operatingMode(rig.state), 'DEGRADED', 'the earlier fault is not cleared by a restart');
  rig.command({ type: 'RECOVER_CONTROLLER' });
  assert.equal(operatingMode(rig.state), 'AUTOMATIC');
});

test('restart reconciliation that gets no controller reply falls back to operator recovery', () => {
  const rig = junctionRig();
  reachNorthSouthGreen(rig);
  rig.engine().reconcileAfterRestart();
  rig.wait(4000);
  assert.equal(rig.state.fault.suspended, true);
  assert.equal(rig.state.fault.reset_requested, false);
  assert.ok(!rig.state.desired_state.endsWith('_GREEN'));
});

test('seeded random sequence of 6,000 inputs preserves confirmed clearance intervals', () => {
  const rig = junctionRig();
  let seed = 98127;
  let priorPhase = 'UNKNOWN';
  let phaseSince = 0;
  const random = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const sequences = new Map();
  for (let i = 0; i < 6000; i++) {
    rig.wait(random(560));
    const action = random(8);
    if (action < 3) {
      const id = 'v' + random(18);
      const sequenceNo = (sequences.get(id) || 0) + 1;
      sequences.set(id, sequenceNo);
      rig.arrive(
        id,
        DIRECTIONS[random(4)],
        random(3) === 0 ? 'EMERGENCY' : 'TRUCK',
        sequenceNo,
        action === 0 ? 'VEHICLE_CLEARED' : 'VEHICLE_ARRIVED',
      );
    } else if (action === 3) rig.command({ type: 'MANUAL_GREEN_REQUEST', direction: DIRECTIONS[random(4)] });
    else if (action === 4 && rig.state.fault) rig.command({ type: 'RECOVER_CONTROLLER' });
    else if (rig.state.pending) {
      if (random(60) === 0)
        rig.engine().acknowledge({ response: 'NACK', command_id: rig.state.pending.command_id });
      else rig.ack();
    }
    const phase = rig.state.actual_state;
    if (phase !== priorPhase) {
      if (phase.endsWith('_GREEN')) {
        assert.equal(priorPhase, 'ALL_RED');
        assert.ok(rig.now() - phaseSince >= 2000);
      }
      if (priorPhase.endsWith('_GREEN')) assert.equal(phase, priorPhase.replace('GREEN', 'YELLOW'));
      if (priorPhase.endsWith('_YELLOW') && phase === 'ALL_RED') assert.ok(rig.now() - phaseSince >= 5000);
      priorPhase = phase;
      phaseSince = rig.now();
    }
    if (rig.state.fault) assert.ok(!rig.state.desired_state.endsWith('_GREEN'));
    assert.ok(Object.values(toSnapshot(rig.state).queues).every((n) => n >= 0));
  }
});
