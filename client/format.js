export const DIRECTIONS = ['NORTH', 'EAST', 'SOUTH', 'WEST'];
export const VEHICLE_KINDS = ['FORKLIFT', 'TRUCK', 'EMPLOYEE_VEHICLE', 'EMERGENCY'];
export const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];

/** 'EMPLOYEE_VEHICLE' → 'Employee vehicle'; null → '—'. */
export const humanize = (text) =>
  text
    ?.toLowerCase()
    .replaceAll('_', ' ')
    .replace(/^./, (first) => first.toUpperCase()) ?? '—';

/** Milliseconds since epoch → local 24-hour time. */
export const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour12: false });

/** 'NS_GREEN' → 'NS green', 'ALL_RED' → 'All red'. */
export function phaseLabel(phase) {
  if (phase === 'ALL_RED') return 'All red';
  if (phase === 'UNKNOWN') return 'Unknown';
  return phase.slice(0, 2) + ' ' + phase.split('_')[1].toLowerCase();
}
