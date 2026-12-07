import { STARVATION_THRESHOLD_MS, VEHICLE_TYPES } from './constants.js';
import { axisOfDirection, greenFor } from './signals.js';
import { byArrivalThenId, waitingVehicles } from './junction.js';

/**
 * Chooses the axis that should be green next, or null when nothing is waiting.
 *
 * 1. Emergency: the axis of the oldest waiting emergency vehicle (ties: lowest vehicle ID).
 * 2. Manual: the axis held by an active operator lease.
 * 3. Automatic: the best-ranked axis with waiting vehicles, where
 *
 *      score = 2 × queue length + 3 × highest vehicle weight + whole seconds waited
 *
 *    An axis that has waited STARVATION_THRESHOLD_MS is starved and outranks any axis that
 *    is not. Among starved axes the longest wait wins, then the score. Remaining ties go to NS.
 */
export function chooseNextAxis(state, now) {
  const waiting = waitingVehicles(state);
  const oldestEmergency = waiting
    .filter((vehicle) => vehicle.vehicle_type === 'EMERGENCY')
    .sort(byArrivalThenId)[0];
  if (oldestEmergency) return axisOfDirection(oldestEmergency.direction);
  if (state.manual) return state.manual.axis;

  const candidates = ['NS', 'EW']
    .map((axis) => scoreAxis(state, axis, now))
    .filter(Boolean)
    .sort(byRank);
  return candidates[0]?.axis ?? null;
}

/** Scores one axis; null when no vehicle waits on it. */
export function scoreAxis(state, axis, now) {
  const queue = waitingVehicles(state).filter(
    (vehicle) => axisOfDirection(vehicle.direction) === axis,
  );
  if (!queue.length) return null;

  // Waiting starts at the later of the oldest arrival and the axis's last service.
  // The axis that currently has green is being served, so it accrues no wait.
  const oldestArrival = Math.min(now, ...queue.map((vehicle) => vehicle.since));
  const waitedMs =
    state.actual_state === greenFor(axis)
      ? 0
      : Math.max(0, now - Math.max(oldestArrival, state.last_served_at[axis]));
  const highestWeight = Math.max(
    ...queue.map((vehicle) => VEHICLE_TYPES.indexOf(vehicle.vehicle_type) + 1),
  );
  return {
    axis,
    waitedMs,
    starved: waitedMs >= STARVATION_THRESHOLD_MS,
    score: 2 * queue.length + 3 * highestWeight + Math.floor(waitedMs / 1000),
  };
}

function byRank(a, b) {
  if (a.starved !== b.starved) return a.starved ? -1 : 1;
  if (a.starved && a.waitedMs !== b.waitedMs) return b.waitedMs - a.waitedMs;
  if (a.score !== b.score) return b.score - a.score;
  return a.axis === 'NS' ? -1 : 1;
}
