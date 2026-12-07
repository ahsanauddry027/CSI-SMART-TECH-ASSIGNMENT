// Vocabulary and timing rules of the interlock. Every duration is in milliseconds.

export const DIRECTIONS = ['NORTH', 'EAST', 'SOUTH', 'WEST'];

/** Vehicle classes from lowest to highest priority. A class's scheduler weight is its index + 1. */
export const VEHICLE_TYPES = ['EMPLOYEE_VEHICLE', 'FORKLIFT', 'TRUCK', 'EMERGENCY'];

/** Every phase the interlock can request or accept. None of them lights both axes. */
export const SIGNAL_PHASES = ['ALL_RED', 'NS_YELLOW', 'EW_YELLOW', 'NS_GREEN', 'EW_GREEN'];

export const OPERATING_MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];
export const TELEMETRY_TYPES = ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'];
export const OPERATOR_COMMANDS = ['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC', 'RECOVER_CONTROLLER'];
export const CONTROLLER_RESPONSES = ['ACK', 'NACK', 'OFFLINE', 'DELAYED_ACK'];

/** Minimum confirmed yellow before all-red may be requested. */
export const YELLOW_CLEARANCE_MS = 5000;
/** Minimum confirmed all-red before any green may be requested. */
export const ALL_RED_CLEARANCE_MS = 2000;
/** A command not confirmed within this time puts the junction in fail-safe. */
export const CONTROLLER_ACK_TIMEOUT_MS = 4000;
/** Lifetime of an operator's manual green lease. */
export const MANUAL_LEASE_MS = 30000;
/** In automatic mode, a confirmed green is held at least this long before it is cleared. */
export const MIN_AUTOMATIC_GREEN_MS = 8000;
/** An axis that has waited this long outranks any axis that has not. */
export const STARVATION_THRESHOLD_MS = 30000;
