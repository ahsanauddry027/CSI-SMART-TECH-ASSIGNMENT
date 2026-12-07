import { ALL_RED_CLEARANCE_MS, DIRECTIONS, YELLOW_CLEARANCE_MS } from './constants.js';
import { isYellow, lampsForPhase } from './signals.js';

/**
 * The persisted state of one junction. It is stored as one JSON document, so a single row
 * update commits a whole decision.
 */
export function createJunctionState(id, name) {
  return {
    id,
    name,
    /** Keyed by vehicleKey(). A cleared vehicle stays with present=false to keep its sequence watermark. */
    vehicles: {},
    /** The last phase the interlock requested. */
    desired_state: 'ALL_RED',
    /** The last phase the controller confirmed. Unknown until the first confirmation. */
    actual_state: 'UNKNOWN',
    /** When actual_state was confirmed. Clearance timers count from here, not from the request. */
    confirmed_at: null,
    /** The single outstanding controller command, or null. */
    pending: null,
    /** Source of increasing, junction-scoped command IDs ("A/1", "A/2", ...). */
    command_serial: 0,
    /** Axis that may still be lit (green or yellow) until all-red is confirmed. */
    energized_axis: null,
    /** When each axis last gained or lost a confirmed green. Waiting time starts no earlier. */
    last_served_at: { NS: 0, EW: 0 },
    /** Active operator lease: { axis, expires_at }. */
    manual: null,
    /** Fail-safe latch: { reason, at, reset_requested, suspended, after_restart? }. */
    fault: null,
    controller_status: 'CONNECTING',
    /** Whether the simulated PLC acknowledges commands by itself. */
    auto_ack: true,
  };
}

/** Prefixing keeps vehicle IDs such as "constructor" away from Object.prototype names. */
export const vehicleKey = (vehicleId) => 'v:' + vehicleId;

export const waitingVehicles = (state) =>
  Object.values(state.vehicles).filter((vehicle) => vehicle.present);

/** Earliest arrival first; vehicle ID breaks ties so ordering is deterministic. */
export function byArrivalThenId(a, b) {
  if (a.since !== b.since) return a.since - b.since;
  if (a.vehicle_id === b.vehicle_id) return 0;
  return a.vehicle_id < b.vehicle_id ? -1 : 1;
}

/** DEGRADED outranks EMERGENCY, which outranks MANUAL; otherwise AUTOMATIC. */
export function operatingMode(state) {
  if (state.fault) return 'DEGRADED';
  if (waitingVehicles(state).some((vehicle) => vehicle.vehicle_type === 'EMERGENCY'))
    return 'EMERGENCY';
  return state.manual ? 'MANUAL' : 'AUTOMATIC';
}

/** The read model returned by the API and published over MQTT. */
export function toSnapshot(state) {
  const vehicles = waitingVehicles(state).sort(byArrivalThenId);
  const queues = Object.fromEntries(
    DIRECTIONS.map((direction) => [
      direction,
      vehicles.filter((vehicle) => vehicle.direction === direction).length,
    ]),
  );
  return {
    id: state.id,
    name: state.name,
    mode: operatingMode(state),
    queues,
    vehicles,
    desired_state: state.desired_state,
    actual_state: state.actual_state,
    desired_signals: lampsForPhase(state.desired_state),
    actual_signals: lampsForPhase(state.actual_state),
    confirmed_at: state.confirmed_at,
    clearance_until: clearanceEndsAt(state),
    pending: state.pending,
    manual: state.manual,
    fault: state.fault,
    controller_status: state.controller_status,
    auto_ack: state.auto_ack,
  };
}

function clearanceEndsAt(state) {
  if (state.confirmed_at === null || state.pending) return null;
  if (isYellow(state.actual_state)) return state.confirmed_at + YELLOW_CLEARANCE_MS;
  if (state.actual_state === 'ALL_RED') return state.confirmed_at + ALL_RED_CLEARANCE_MS;
  return null;
}
