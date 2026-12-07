import React, { useId, useState } from 'react';
import { apiRequest, newArrival } from '../api.js';
import { DIRECTIONS, VEHICLE_KINDS, humanize } from '../format.js';

const TABS = ['Traffic', 'Operator', 'Controller'];

function Choice({ label, value, onChange, values }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        {values.map((option) => (
          <option key={option} value={option}>
            {humanize(option)}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * Simulation panel. Every button submits an intent or simulated feedback; none writes a
 * signal. `runAction(label, work)` disables the panel while a request is in flight and
 * reports its outcome.
 */
export function OperatorControls({ junction, disabled, runAction }) {
  const [tab, setTab] = useState('Traffic');
  const [direction, setDirection] = useState('NORTH');
  const [vehicleKind, setVehicleKind] = useState('FORKLIFT');
  const [ackDelayMs, setAckDelayMs] = useState(1500);
  const junctionPath = 'junctions/' + junction.id;
  const waitingHere = junction.vehicles.filter((vehicle) => vehicle.direction === direction);
  const pending = junction.pending;
  const submit = (label, path, body) => runAction(label, () => apiRequest(path, body));

  function clearFirstVehicle() {
    const vehicle = waitingHere[0];
    if (!vehicle) return;
    submit('Vehicle cleared', 'telemetry/events', {
      junction_id: junction.id,
      type: 'VEHICLE_CLEARED',
      event_id: crypto.randomUUID(),
      vehicle_id: vehicle.vehicle_id,
      vehicle_type: vehicle.vehicle_type,
      direction,
      sequence_no: vehicle.sequence_no + 1,
      timestamp: new Date().toISOString(),
    });
  }

  function sendControllerReply(response) {
    const reply = { junction_id: junction.id, response };
    if (response !== 'OFFLINE') reply.command_id = pending?.command_id;
    if (response === 'DELAYED_ACK') reply.delay_ms = Number(ackDelayMs);
    submit(humanize(response) + ' response', 'controller/ack', reply);
  }

  /** Fires five requests at once: three arrivals, a retry of the first, and a manual request. */
  function runStressTest() {
    runAction('Stress test', async () => {
      const truck = newArrival(junction.id, 'NORTH', 'TRUCK');
      const requests = [
        ['Truck', apiRequest('telemetry/events', truck)],
        ['Emergency', apiRequest('telemetry/events', newArrival(junction.id, 'EAST', 'EMERGENCY'))],
        ['Forklift', apiRequest('telemetry/events', newArrival(junction.id, 'SOUTH', 'FORKLIFT'))],
        ['Truck retry', apiRequest('telemetry/events', truck)],
        [
          'Manual',
          apiRequest(junctionPath + '/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'WEST' }),
        ],
      ];
      const results = await Promise.allSettled(requests.map(([, request]) => request));
      const summary = results.map(
        (result, i) =>
          requests[i][0] +
          ' · ' +
          (result.status === 'fulfilled' ? result.value.outcome : result.reason.message),
      );
      return { message: summary.join(' / ') };
    });
  }

  const delayIsValid =
    Number.isInteger(Number(ackDelayMs)) && ackDelayMs >= 1 && ackDelayMs <= 60000;

  return (
    <section className="panel tools">
      <div className="panel-head">
        <div>
          <div className="eyebrow">Simulation</div>
          <h2>Operator controls</h2>
        </div>
      </div>
      <div className="tabbar" aria-label="Control category">
        {TABS.map((name) => (
          <button
            key={name}
            aria-pressed={name === tab}
            className={name === tab ? 'selected' : ''}
            onClick={() => setTab(name)}
          >
            {name}
          </button>
        ))}
      </div>
      <fieldset disabled={disabled} className="control-body">
        {tab === 'Traffic' && (
          <>
            <Choice label="Approach" value={direction} onChange={setDirection} values={DIRECTIONS} />
            <Choice
              label="Vehicle class"
              value={vehicleKind}
              onChange={setVehicleKind}
              values={VEHICLE_KINDS}
            />
            <button
              className="primary"
              onClick={() =>
                submit('Vehicle arrival', 'telemetry/events', newArrival(junction.id, direction, vehicleKind))
              }
            >
              + Add vehicle
            </button>
            <button disabled={!waitingHere.length} onClick={clearFirstVehicle}>
              Clear first vehicle · {waitingHere.length} waiting
            </button>
          </>
        )}
        {tab === 'Operator' && (
          <>
            <Choice
              label="Requested approach"
              value={direction}
              onChange={setDirection}
              values={DIRECTIONS}
            />
            <p className="hint">
              {junction.manual
                ? 'Lease expires at ' + new Date(junction.manual.expires_at).toLocaleTimeString()
                : 'A manual lease runs for 30 seconds. Emergency traffic takes priority.'}
            </p>
            <button
              className="primary"
              disabled={!!junction.fault || !!junction.manual || junction.mode === 'EMERGENCY'}
              onClick={() =>
                submit('Manual green request', junctionPath + '/commands', {
                  type: 'MANUAL_GREEN_REQUEST',
                  direction,
                })
              }
            >
              Request manual green
            </button>
            <button
              disabled={!junction.manual}
              onClick={() =>
                submit('Manual lease released', junctionPath + '/commands', {
                  type: 'RETURN_TO_AUTOMATIC',
                })
              }
            >
              Return to automatic
            </button>
          </>
        )}
        {tab === 'Controller' && (
          <>
            <button
              role="switch"
              aria-label="Automatic acknowledgments"
              aria-checked={junction.auto_ack}
              className="ack-switch"
              onClick={() =>
                submit('Simulator updated', junctionPath + '/controller-config', {
                  auto_ack: !junction.auto_ack,
                })
              }
            >
              Automatic acknowledgments <strong>{junction.auto_ack ? 'On' : 'Off'}</strong>
            </button>
            <span className="hint">
              {pending
                ? 'Awaiting ' + pending.command_id + ' · ' + humanize(pending.phase)
                : 'No outstanding command'}
            </span>
            <div className="button-row">
              <button disabled={!pending} onClick={() => sendControllerReply('ACK')}>
                Send ACK
              </button>
              <button disabled={!pending} onClick={() => sendControllerReply('NACK')}>
                Send NACK
              </button>
            </div>
            <label>
              ACK delay (ms)
              <input
                type="number"
                min="1"
                max="60000"
                step="1"
                value={ackDelayMs}
                onChange={(e) => setAckDelayMs(e.target.value)}
              />
            </label>
            <button
              disabled={!pending || pending.delayed_ack_due !== undefined || !delayIsValid}
              onClick={() => sendControllerReply('DELAYED_ACK')}
            >
              Schedule delayed ACK
            </button>
            <div className="button-row">
              <button onClick={() => sendControllerReply('OFFLINE')}>Go offline</button>
              <button
                disabled={!junction.fault || junction.fault.reset_requested}
                onClick={() =>
                  submit('Recovery requested', junctionPath + '/commands', {
                    type: 'RECOVER_CONTROLLER',
                  })
                }
              >
                Recover controller
              </button>
            </div>
          </>
        )}
      </fieldset>
      <div className="stress">
        <div>
          <h3>Concurrent stress test</h3>
          <p>Three arrivals, a retry and a manual request.</p>
        </div>
        <button disabled={disabled} onClick={runStressTest} aria-label="Run concurrent stress test">
          Run test <span aria-hidden="true">↗</span>
        </button>
      </div>
    </section>
  );
}
