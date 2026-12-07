import {
  ALL_RED_CLEARANCE_MS,
  CONTROLLER_ACK_TIMEOUT_MS,
  MANUAL_LEASE_MS,
  MIN_AUTOMATIC_GREEN_MS,
  YELLOW_CLEARANCE_MS,
} from './constants.js';
import {
  axisOfDirection,
  axisOfPhase,
  greenFor,
  isGreen,
  isYellow,
  yellowFor,
} from './signals.js';
import { operatingMode, vehicleKey } from './junction.js';
import { chooseNextAxis } from './scheduler.js';

/**
 * The interlock state machine for one junction at one instant.
 *
 * Each public method applies one input to `state` and appends audit entries to
 * `auditEntries`. The caller persists the state and the entries in one transaction. The
 * engine does no I/O and reads no clock, so the same code runs in unit tests, behind REST
 * and behind MQTT.
 *
 * Safety rules enforced here:
 * - Phases change GREEN → YELLOW → ALL_RED → GREEN. Yellow must stay confirmed for 5 s and
 *   all-red for 2 s, both timed from the controller's confirmation, not from the request.
 * - Only the latest command can be confirmed. Replies for older command IDs are recorded as
 *   stale and change nothing.
 * - A NACK, a mismatched report, a timeout or an offline report latches DEGRADED. The engine
 *   then clears whatever axis may be lit, and requests no green until all-red has been
 *   confirmed for 2 s and recovery has been requested.
 */
export class JunctionEngine {
  auditEntries = [];

  constructor(state, now) {
    this.state = state;
    this.now = now;
  }

  record(type, details = {}, direction = null) {
    this.auditEntries.push({
      at: this.now,
      type,
      direction,
      mode: operatingMode(this.state),
      details,
    });
  }

  // ─── Inputs ──────────────────────────────────────────────────────────────────

  /** A new junction starts by requesting all-red and waiting for the controller. */
  initialize() {
    this.record('JUNCTION_CREATED', { name: this.state.name });
    this.#requestSignal('ALL_RED');
  }

  /**
   * After a service restart the lamps may have changed while nothing was watching. The
   * interrupted command is fenced with a fresh protective command. Recovery then completes by
   * itself once the controller confirms a full clearance, so a waiting emergency vehicle is
   * not held for an operator. A controller fault that was unresolved before the restart still
   * needs an operator.
   */
  reconcileAfterRestart() {
    const priorFault = this.state.fault;
    const operatorStillRequired = Boolean(
      priorFault && !priorFault.reset_requested && !priorFault.after_restart,
    );
    this.record('PROCESS_RESTARTED', {
      previous_mode: operatingMode(this.state),
      last_confirmed: this.state.actual_state,
      interrupted: this.state.pending,
      unresolved_fault: operatorStillRequired ? priorFault.reason : null,
    });
    const reason = operatorStillRequired
      ? 'Service restarted during an unresolved controller fault: ' + priorFault.reason
      : 'Service restarted. Reconciling with the controller before releasing traffic.';
    this.#enterFailSafe(reason, 'UNKNOWN', { restart: true });
    if (operatorStillRequired) return;
    this.state.fault.after_restart = true;
    this.state.fault.reset_requested = true;
    this.record('RECOVERY_REQUESTED', { requested_by: 'RESTART_RECONCILIATION' });
  }

  /** Applies a vehicle arrival or clearance. Returns 'applied' or 'stale'. */
  ingestTelemetry(event) {
    const key = vehicleKey(event.vehicle_id);
    const previous = this.state.vehicles[key];
    if (previous && event.sequence_no <= previous.sequence_no) {
      this.record(
        'STALE_EVENT_IGNORED',
        { ...event, latest_sequence: previous.sequence_no },
        event.direction,
      );
      return 'stale';
    }

    const present = event.type === 'VEHICLE_ARRIVED';
    const sameVisit =
      previous?.present &&
      present &&
      previous.direction === event.direction &&
      previous.vehicle_type === event.vehicle_type;
    this.state.vehicles[key] = {
      vehicle_id: event.vehicle_id,
      vehicle_type: event.vehicle_type,
      direction: event.direction,
      sequence_no: event.sequence_no,
      since: sameVisit ? previous.since : this.now,
      present,
    };
    this.record(
      event.type,
      {
        event_id: event.event_id,
        vehicle_id: event.vehicle_id,
        vehicle_type: event.vehicle_type,
        sequence_no: event.sequence_no,
        timestamp: event.timestamp,
      },
      event.direction,
    );

    if (present && event.vehicle_type === 'EMERGENCY' && this.state.manual) {
      const cancelledLease = this.state.manual;
      this.state.manual = null;
      this.record('MANUAL_PREEMPTED', cancelledLease, event.direction);
    }
    this.advance();
    return 'applied';
  }

  /** Applies an operator intent. Returns { accepted: true } or { accepted: false, reason }. */
  handleOperatorCommand(command) {
    const rejection = this.#rejectionFor(command);
    if (rejection) {
      this.record('COMMAND_REJECTED', { command: command.type, reason: rejection }, command.direction ?? null);
      return { accepted: false, reason: rejection };
    }
    if (command.type === 'MANUAL_GREEN_REQUEST') {
      this.state.manual = {
        axis: axisOfDirection(command.direction),
        expires_at: this.now + MANUAL_LEASE_MS,
      };
      this.record('MANUAL_GRANTED', this.state.manual, command.direction);
    } else if (command.type === 'RETURN_TO_AUTOMATIC') {
      this.state.manual = null;
      this.record('MANUAL_RELEASED');
    } else {
      this.#requestRecovery('OPERATOR');
    }
    this.advance();
    return { accepted: true };
  }

  /**
   * Applies controller feedback. Returns 'applied', 'degraded', 'offline' or 'stale'.
   * A reply arriving at or after its command's deadline is late: the timeout wins.
   */
  acknowledge(reply) {
    const { pending } = this.state;
    if (pending && this.now >= pending.expires_at) this.advance();

    if (reply.response === 'OFFLINE' && !reply.command_id) {
      this.#enterFailSafe('Controller reported offline', 'OFFLINE');
      return 'offline';
    }
    if (!this.state.pending || reply.command_id !== this.state.pending.command_id) {
      this.record('STALE_ACK_IGNORED', { command_id: reply.command_id, response: reply.response });
      return 'stale';
    }
    if (reply.response !== 'ACK') {
      this.#enterFailSafe('Controller reported ' + reply.response, reply.response);
      return 'degraded';
    }
    return this.#applyConfirmation(reply);
  }

  /** Runs everything that depends on time: lease expiry, command timeouts, clearance, scheduling. */
  advance() {
    this.#expireManualLease();
    if (this.state.pending) {
      this.#superviseOutstandingCommand();
      return;
    }
    this.#progressFromConfirmedPhase();
  }

  // ─── Time-driven steps ───────────────────────────────────────────────────────

  #expireManualLease() {
    const lease = this.state.manual;
    if (lease && this.now >= lease.expires_at) {
      this.state.manual = null;
      this.record('MANUAL_EXPIRED', lease);
    }
  }

  #superviseOutstandingCommand() {
    const { pending, fault, controller_status } = this.state;
    if (this.now >= pending.expires_at) {
      this.#enterFailSafe(
        'Controller acknowledgment timed out',
        controller_status === 'OFFLINE' ? 'OFFLINE' : 'UNRESPONSIVE',
      );
      return;
    }
    // An emergency on the other axis must not wait for a green that is not yet confirmed.
    const pendingAxis = axisOfPhase(pending.phase);
    const emergencyElsewhere =
      operatingMode(this.state) === 'EMERGENCY' &&
      chooseNextAxis(this.state, this.now) !== pendingAxis;
    if (!fault && isGreen(pending.phase) && emergencyElsewhere) {
      this.record('GREEN_SUPERSEDED', { command_id: pending.command_id, phase: pending.phase });
      this.#requestSignal(yellowFor(pendingAxis));
    }
  }

  #progressFromConfirmedPhase() {
    const state = this.state;
    if (state.fault?.suspended || state.confirmed_at === null) return;
    const heldFor = this.now - state.confirmed_at;

    if (isYellow(state.actual_state)) {
      if (heldFor >= YELLOW_CLEARANCE_MS) this.#requestSignal('ALL_RED');
      return;
    }
    if (state.fault && !this.#completeRecoveryIfSafe(heldFor)) return;

    const nextAxis = chooseNextAxis(state, this.now);
    if (!nextAxis) return; // An empty junction holds its current safe phase.

    if (state.actual_state === 'ALL_RED') {
      if (heldFor >= ALL_RED_CLEARANCE_MS) this.#requestSignal(greenFor(nextAxis));
      return;
    }
    const currentAxis = axisOfPhase(state.actual_state);
    const minimumGreenServed =
      operatingMode(state) !== 'AUTOMATIC' || heldFor >= MIN_AUTOMATIC_GREEN_MS;
    if (currentAxis !== nextAxis && minimumGreenServed) this.#requestSignal(yellowFor(currentAxis));
  }

  /** Leaves fail-safe only from all-red confirmed for 2 s, and only once recovery was requested. */
  #completeRecoveryIfSafe(heldFor) {
    const state = this.state;
    const safe = state.actual_state === 'ALL_RED' && heldFor >= ALL_RED_CLEARANCE_MS;
    if (!safe || !state.fault.reset_requested) return false;
    state.fault = null;
    this.record('CONTROLLER_RECOVERED');
    return true;
  }

  // ─── Controller commands and feedback ───────────────────────────────────────

  #requestSignal(phase) {
    const state = this.state;
    state.command_serial += 1;
    state.desired_state = phase;
    if (isGreen(phase)) state.energized_axis = axisOfPhase(phase);
    state.pending = {
      command_id: state.id + '/' + state.command_serial,
      phase,
      sent_at: this.now,
      expires_at: this.now + CONTROLLER_ACK_TIMEOUT_MS,
    };
    this.record('SIGNAL_REQUESTED', { ...state.pending });
  }

  /** Clears the axis that may be lit, or holds all-red when none may be. */
  #requestSafeStop() {
    const axis = this.state.energized_axis;
    this.#requestSignal(axis ? yellowFor(axis) : 'ALL_RED');
  }

  #applyConfirmation(reply) {
    const state = this.state;
    const requested = state.pending.phase;
    const reported = reply.actual_state ?? requested;
    const previousPhase = state.actual_state;

    state.actual_state = reported;
    if (axisOfPhase(reported)) state.energized_axis = axisOfPhase(reported);
    if (reported !== requested) {
      this.record('STATE_MISMATCH', { command_id: reply.command_id, expected: requested, reported });
      this.#enterFailSafe('Controller feedback disagrees with the requested signal', 'MISMATCH');
      return 'degraded';
    }

    state.pending = null;
    state.confirmed_at = this.now;
    state.controller_status = 'ONLINE';
    if (reported === 'ALL_RED') state.energized_axis = null;
    if (isGreen(reported)) state.last_served_at[axisOfPhase(reported)] = this.now;
    if (isGreen(previousPhase) && reported !== previousPhase)
      state.last_served_at[axisOfPhase(previousPhase)] = this.now;
    this.record('SIGNAL_CONFIRMED', { command_id: reply.command_id, phase: reported });
    this.advance();
    return 'applied';
  }

  // ─── Fail-safe and recovery ──────────────────────────────────────────────────

  /**
   * Latches DEGRADED and requests a protective command. A second failure while already
   * degraded suspends retries until an operator requests recovery; a restart never does.
   */
  #enterFailSafe(reason, controllerStatus, { restart = false } = {}) {
    const state = this.state;
    const interrupted = state.pending;
    const suspendRetries = Boolean(state.fault) && !restart;
    state.fault = { reason, at: this.now, reset_requested: false, suspended: suspendRetries };
    state.controller_status = controllerStatus;
    state.pending = null;
    state.confirmed_at = null;
    this.record('FAIL_SAFE_ENTERED', { reason, interrupted_command: interrupted?.command_id ?? null });
    if (!suspendRetries) this.#requestSafeStop();
  }

  #requestRecovery(requestedBy) {
    const state = this.state;
    if (state.fault.reset_requested) return;
    state.fault.reset_requested = true;
    if (state.fault.suspended || state.controller_status !== 'ONLINE') {
      state.fault.suspended = false;
      state.controller_status = 'CONNECTING';
      this.#requestSafeStop();
    }
    this.record('RECOVERY_REQUESTED', { requested_by: requestedBy });
  }

  /** Conflicting-command policy. Returns a reason to reject, or null to accept. */
  #rejectionFor(command) {
    const state = this.state;
    if (command.type === 'RECOVER_CONTROLLER')
      return state.fault ? null : 'The controller is already in service.';
    if (command.type !== 'MANUAL_GREEN_REQUEST') return null;
    if (state.fault) return 'Recover the controller before requesting green.';
    if (operatingMode(state) === 'EMERGENCY') return 'An emergency vehicle has priority.';
    if (state.manual) return 'An operator lease is already active.';
    return null;
  }
}
