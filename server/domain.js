export const DIRECTIONS = ['NORTH', 'EAST', 'SOUTH', 'WEST'];
export const TYPES = ['EMPLOYEE_VEHICLE', 'FORKLIFT', 'TRUCK', 'EMERGENCY'];
export const PHASES = ['ALL_RED', 'NS_YELLOW', 'EW_YELLOW', 'NS_GREEN', 'EW_GREEN'];
export const YELLOW_MS = 5000;
export const ALL_RED_MS = 2000;
export const TIMEOUT_MS = 4000;
export const LEASE_MS = 30000;
const MIN_GREEN_MS = 8000;
const STARVATION_MS = 30000;
export const axisOf = (direction) => (['NORTH', 'SOUTH'].includes(direction) ? 'NS' : 'EW');
const axisName = (phase) => phase?.slice(0, 2);
const vehicles = (state) => Object.values(state.vehicles).filter((vehicle) => vehicle.present);
const oldestFirst = (a, b) =>
  a.since - b.since || (a.vehicle_id < b.vehicle_id ? -1 : a.vehicle_id > b.vehicle_id ? 1 : 0);

export function createState(id, name) {
  return {
    id,
    name,
    vehicles: {},
    actual_state: 'UNKNOWN',
    desired_state: 'ALL_RED',
    confirmed_at: null,
    risk_axis: null,
    pending: null,
    serial: 0,
    manual: null,
    fault: null,
    controller_status: 'CONNECTING',
    auto_ack: true,
    last_grant: { NS: 0, EW: 0 },
  };
}

export function mode(s) {
  if (s.fault) return 'DEGRADED';
  if (vehicles(s).some((v) => v.vehicle_type === 'EMERGENCY')) return 'EMERGENCY';
  return s.manual ? 'MANUAL' : 'AUTOMATIC';
}

export function chooseAxis(s, now) {
  const active = vehicles(s);
  const emergency = active.filter((v) => v.vehicle_type === 'EMERGENCY').sort(oldestFirst)[0];
  if (emergency) return axisOf(emergency.direction);
  if (s.manual) return s.manual.axis;
  const ranks = ['NS', 'EW']
    .map((axis) => {
      const queue = active.filter((v) => axisOf(v.direction) === axis);
      if (!queue.length) return null;
      const firstWait = queue.reduce((oldest, v) => Math.min(oldest, v.since), now);
      const waiting =
        s.actual_state === axis + '_GREEN'
          ? 0
          : Math.max(0, now - Math.max(firstWait, s.last_grant[axis]));
      const priority = queue.reduce(
        (highest, v) => Math.max(highest, TYPES.indexOf(v.vehicle_type) + 1),
        0,
      );
      const score = 2 * queue.length + 3 * priority + Math.floor(waiting / 1000);
      return { axis, starved: waiting >= STARVATION_MS, score, waiting };
    })
    .filter(Boolean);
  ranks.sort(
    (a, b) =>
      Number(b.starved) - Number(a.starved) ||
      (a.starved ? b.waiting - a.waiting : 0) ||
      b.score - a.score ||
      (a.axis === 'NS' ? -1 : 1),
  );
  return ranks[0]?.axis ?? null;
}

export function signalMap(phase) {
  return Object.fromEntries(
    DIRECTIONS.map((direction) => {
      if (phase === 'UNKNOWN') return [direction, 'UNKNOWN'];
      return [direction, phase.startsWith(axisOf(direction) + '_') ? phase.split('_')[1] : 'RED'];
    }),
  );
}

export function snapshot(s) {
  const active = vehicles(s).sort(oldestFirst);
  const queues = Object.fromEntries(
    DIRECTIONS.map((d) => [d, active.filter((v) => v.direction === d).length]),
  );
  const duration = s.actual_state.endsWith('_YELLOW')
    ? YELLOW_MS
    : s.actual_state === 'ALL_RED'
      ? ALL_RED_MS
      : 0;
  return {
    id: s.id,
    name: s.name,
    mode: mode(s),
    queues,
    vehicles: active,
    desired_state: s.desired_state,
    actual_state: s.actual_state,
    desired_signals: signalMap(s.desired_state),
    actual_signals: signalMap(s.actual_state),
    confirmed_at: s.confirmed_at,
    clearance_until:
      duration && s.confirmed_at !== null && !s.pending ? s.confirmed_at + duration : null,
    pending: s.pending,
    manual: s.manual,
    fault: s.fault,
    controller_status: s.controller_status,
    auto_ack: s.auto_ack,
  };
}

// The caller owns the input snapshot and commits it with every audit entry below.
// All decisions use the supplied clock. There is no I/O or framework dependency.
export function engine(s, now) {
  const entries = [];
  const log = (type, details = {}, direction = null) =>
    entries.push({
      at: now,
      type,
      direction,
      mode: mode(s),
      details,
    });

  function issue(phase) {
    s.serial += 1;
    s.desired_state = phase;
    if (phase.endsWith('_GREEN')) s.risk_axis = axisName(phase);
    s.pending = {
      command_id: s.id + '/' + s.serial,
      phase,
      sent_at: now,
      expires_at: now + TIMEOUT_MS,
    };
    log('SIGNAL_REQUESTED', { ...s.pending });
  }

  function safeStop() {
    issue(s.risk_axis ? s.risk_axis + '_YELLOW' : 'ALL_RED');
  }

  function trip(reason, status, force = false) {
    const previous = s.pending;
    const alreadyTripped = Boolean(s.fault);
    s.fault = { reason, at: now, reset_requested: false, suspended: alreadyTripped && !force };
    s.controller_status = status;
    s.pending = null;
    s.confirmed_at = null;
    log('FAIL_SAFE_ENTERED', { reason, interrupted_command: previous?.command_id ?? null });
    if (!s.fault.suspended) safeStop();
  }

  function advance() {
    if (s.manual && now >= s.manual.expires_at) {
      const expired = s.manual;
      s.manual = null;
      log('MANUAL_EXPIRED', expired);
    }
    if (s.pending && now >= s.pending.expires_at) {
      trip(
        'Controller acknowledgment timed out',
        s.controller_status === 'OFFLINE' ? 'OFFLINE' : 'UNRESPONSIVE',
      );
      return;
    }
    if (s.pending) {
      if (
        !s.fault &&
        s.pending.phase.endsWith('_GREEN') &&
        mode(s) === 'EMERGENCY' &&
        chooseAxis(s, now) !== axisName(s.pending.phase)
      ) {
        log('GREEN_SUPERSEDED', { command_id: s.pending.command_id, phase: s.pending.phase });
        issue(axisName(s.pending.phase) + '_YELLOW');
      }
      return;
    }
    if (s.fault?.suspended || s.confirmed_at === null) return;
    const age = now - s.confirmed_at;
    if (s.actual_state.endsWith('_YELLOW')) {
      if (age >= YELLOW_MS) issue('ALL_RED');
      return;
    }
    if (s.fault) {
      if (s.actual_state !== 'ALL_RED' || age < ALL_RED_MS || !s.fault.reset_requested) return;
      s.fault = null;
      log('CONTROLLER_RECOVERED');
    }
    const next = chooseAxis(s, now);
    if (!next) return;
    if (s.actual_state === 'ALL_RED') {
      if (age >= ALL_RED_MS) issue(next + '_GREEN');
      return;
    }
    const current = axisName(s.actual_state);
    if (current !== next && (mode(s) !== 'AUTOMATIC' || age >= MIN_GREEN_MS))
      issue(current + '_YELLOW');
  }

  function acknowledge(reply) {
    if (s.pending && now >= s.pending.expires_at) advance();
    if (reply.response === 'OFFLINE' && !reply.command_id) {
      trip('Controller reported offline', 'OFFLINE');
      return 'offline';
    }
    if (!s.pending || reply.command_id !== s.pending.command_id) {
      log('STALE_ACK_IGNORED', { command_id: reply.command_id, response: reply.response });
      return 'stale';
    }
    if (reply.response !== 'ACK') {
      trip('Controller reported ' + reply.response, reply.response);
      return 'degraded';
    }
    const pending = s.pending;
    const reported = reply.actual_state ?? pending.phase;
    const previousPhase = s.actual_state;
    s.actual_state = reported;
    if (reported.endsWith('_GREEN') || reported.endsWith('_YELLOW'))
      s.risk_axis = axisName(reported);
    if (reported !== pending.phase) {
      log('STATE_MISMATCH', { command_id: reply.command_id, expected: pending.phase, reported });
      trip('Controller feedback disagrees with the requested signal', 'MISMATCH');
      return 'degraded';
    }
    s.pending = null;
    s.confirmed_at = now;
    s.controller_status = 'ONLINE';
    if (reported === 'ALL_RED') s.risk_axis = null;
    if (reported.endsWith('_GREEN')) s.last_grant[axisName(reported)] = now;
    if (previousPhase.endsWith('_GREEN') && reported !== previousPhase)
      s.last_grant[axisName(previousPhase)] = now;
    log('SIGNAL_CONFIRMED', { command_id: reply.command_id, phase: reported });
    advance();
    return 'applied';
  }

  function telemetry(e) {
    const key = 'v:' + e.vehicle_id;
    const previous = s.vehicles[key];
    if (previous && e.sequence_no <= previous.sequence_no) {
      log('STALE_EVENT_IGNORED', { ...e, latest_sequence: previous.sequence_no }, e.direction);
      return 'stale';
    }
    const present = e.type === 'VEHICLE_ARRIVED';
    const sameVisit =
      previous?.present &&
      present &&
      previous.direction === e.direction &&
      previous.vehicle_type === e.vehicle_type;
    s.vehicles[key] = {
      vehicle_id: e.vehicle_id,
      vehicle_type: e.vehicle_type,
      direction: e.direction,
      sequence_no: e.sequence_no,
      since: sameVisit ? previous.since : now,
      present,
    };
    log(
      e.type,
      {
        event_id: e.event_id,
        vehicle_id: e.vehicle_id,
        vehicle_type: e.vehicle_type,
        sequence_no: e.sequence_no,
        timestamp: e.timestamp,
      },
      e.direction,
    );
    if (present && e.vehicle_type === 'EMERGENCY' && s.manual) {
      const cancelled = s.manual;
      s.manual = null;
      log('MANUAL_PREEMPTED', cancelled, e.direction);
    }
    advance();
    return 'applied';
  }

  function operator(c) {
    const reject = (message) => {
      log('COMMAND_REJECTED', { command: c.type, reason: message }, c.direction);
      return { status: 409, error: message };
    };
    if (c.type === 'RECOVER_CONTROLLER') {
      if (!s.fault) return reject('The controller is already in service.');
      if (!s.fault.reset_requested) {
        s.fault.reset_requested = true;
        if (s.fault.suspended || s.controller_status !== 'ONLINE') {
          s.fault.suspended = false;
          s.controller_status = 'CONNECTING';
          safeStop();
        }
        log('RECOVERY_REQUESTED');
      }
    } else if (c.type === 'RETURN_TO_AUTOMATIC') {
      s.manual = null;
      log('MANUAL_RELEASED');
    } else {
      if (s.fault) return reject('Recover the controller before requesting green.');
      if (mode(s) === 'EMERGENCY') return reject('An emergency vehicle has priority.');
      if (s.manual) return reject('An operator lease is already active.');
      s.manual = { axis: axisOf(c.direction), expires_at: now + LEASE_MS };
      log('MANUAL_GRANTED', s.manual, c.direction);
    }
    advance();
    return { status: 200, outcome: 'accepted' };
  }
  return { entries, log, issue, trip, advance, acknowledge, telemetry, operator };
}
