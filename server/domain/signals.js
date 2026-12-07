import { DIRECTIONS } from './constants.js';

// NORTH and SOUTH share the NS axis; EAST and WEST share the EW axis. A phase names at most
// one axis, which is how "no conflicting greens" is made unrepresentable rather than checked.

export const axisOfDirection = (direction) =>
  direction === 'NORTH' || direction === 'SOUTH' ? 'NS' : 'EW';

/** 'NS_GREEN' → 'NS', 'EW_YELLOW' → 'EW', 'ALL_RED' or 'UNKNOWN' → null. */
export function axisOfPhase(phase) {
  if (phase.startsWith('NS_')) return 'NS';
  if (phase.startsWith('EW_')) return 'EW';
  return null;
}

export const isGreen = (phase) => phase.endsWith('_GREEN');
export const isYellow = (phase) => phase.endsWith('_YELLOW');
export const greenFor = (axis) => axis + '_GREEN';
export const yellowFor = (axis) => axis + '_YELLOW';

/** Expands a phase into the lamp colour shown on each approach. */
export function lampsForPhase(phase) {
  const axis = axisOfPhase(phase);
  const colour = axis ? phase.slice(3) : 'RED';
  return Object.fromEntries(
    DIRECTIONS.map((direction) => {
      if (phase === 'UNKNOWN') return [direction, 'UNKNOWN'];
      return [direction, axisOfDirection(direction) === axis ? colour : 'RED'];
    }),
  );
}
