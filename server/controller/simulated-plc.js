/**
 * Controller adapter: a simulated PLC.
 *
 * The interlock sends each command with its ID. A real PLC would apply the latest command
 * and report the lamps it shows, quoting that ID. (Over MQTT, commands are published on
 * interlock/junctions/{id}/controller/command for an external controller.) This simulator
 * acknowledges the outstanding command after `ackDelayMs`, except when:
 * - automatic acknowledgment is off for the junction, so an operator answers by hand;
 * - the controller has been reported OFFLINE;
 * - a delayed acknowledgment is already scheduled for that command.
 */
export class SimulatedPlc {
  constructor({ ackDelayMs = 800 } = {}) {
    this.ackDelayMs = ackDelayMs;
  }

  /** The replies the simulator sends for this junction at `now`. */
  repliesFor(state, now) {
    const command = state.pending;
    if (!command || !state.auto_ack || state.controller_status === 'OFFLINE') return [];
    if (command.delayed_ack_due !== undefined) return [];
    if (now - command.sent_at < this.ackDelayMs) return [];
    return [{ junction_id: state.id, command_id: command.command_id, response: 'ACK' }];
  }
}
