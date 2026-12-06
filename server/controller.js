// Simulation of a latest-command-wins PLC. A real adapter would transmit the
// persisted command ID as a fence and read back the applied lamps with that ID.
export function simulate(s, domain, now) {
  const p = s.pending;
  if (!p || !s.auto_ack || s.controller_status === 'OFFLINE' || p.delayed) return;
  if (now - p.sent_at >= 800) domain.acknowledge({ command_id: p.command_id, response: 'ACK' });
}
