import React, { useId, useState } from 'react';
import { api, arrival, directions, kinds, title } from './api.js';

function Choice({ label, value, onChange, values }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        {values.map((v) => (
          <option key={v} value={v}>
            {title(v)}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Controls({ s, busy, act }) {
  const [tab, setTab] = useState('Traffic');
  const [direction, setDirection] = useState('NORTH');
  const [kind, setKind] = useState('FORKLIFT');
  const [delay, setDelay] = useState(1500);
  const endpoint = 'junctions/' + s.id;
  const waiting = s.vehicles.filter((v) => v.direction === direction);
  const send = (label, path, data) => act(label, () => api(path, data));
  function clear() {
    const v = waiting[0];
    if (!v) return;
    send('Vehicle cleared', 'telemetry/events', {
      junction_id: s.id,
      type: 'VEHICLE_CLEARED',
      event_id: crypto.randomUUID(),
      vehicle_id: v.vehicle_id,
      vehicle_type: v.vehicle_type,
      direction,
      sequence_no: v.sequence_no + 1,
      timestamp: new Date().toISOString(),
    });
  }
  function feedback(response) {
    const body = { junction_id: s.id, response };
    if (response !== 'OFFLINE') body.command_id = s.pending?.command_id;
    if (response === 'DELAYED_ACK') body.delay_ms = Number(delay);
    send(title(response) + ' response', 'controller/ack', body);
  }
  function stress() {
    act('Stress test', async () => {
      const truck = arrival(s.id, 'NORTH', 'TRUCK');
      const events = [
        truck,
        arrival(s.id, 'EAST', 'EMERGENCY'),
        arrival(s.id, 'SOUTH', 'FORKLIFT'),
        truck,
      ];
      const results = await Promise.allSettled([
        ...events.map((e) => api('telemetry/events', e)),
        api(endpoint + '/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'WEST' }),
      ]);
      return {
        message: results
          .map(
            (r, i) =>
              ['Truck', 'Emergency', 'Forklift', 'Truck retry', 'Manual'][i] +
              ' · ' +
              (r.status === 'fulfilled' ? r.value.outcome : r.reason.message),
          )
          .join(' / '),
      };
    });
  }
  return (
    <section className="panel tools">
      <div className="panel-head">
        <div>
          <div className="eyebrow">Simulation</div>
          <h2>Operator controls</h2>
        </div>
      </div>
      <div className="tabbar" aria-label="Control category">
        {['Traffic', 'Operator', 'Controller'].map((t) => (
          <button
            key={t}
            aria-pressed={t === tab}
            className={t === tab ? 'selected' : ''}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </div>
      <fieldset disabled={busy} className="control-body">
        {tab === 'Traffic' && (
          <>
            <Choice
              label="Approach"
              value={direction}
              onChange={setDirection}
              values={directions}
            />
            <Choice label="Vehicle class" value={kind} onChange={setKind} values={kinds} />
            <button
              className="primary"
              onClick={() =>
                send('Vehicle arrival', 'telemetry/events', arrival(s.id, direction, kind))
              }
            >
              + Add vehicle
            </button>
            <button disabled={!waiting.length} onClick={clear}>
              Clear first vehicle · {waiting.length} waiting
            </button>
          </>
        )}
        {tab === 'Operator' && (
          <>
            <Choice
              label="Requested approach"
              value={direction}
              onChange={setDirection}
              values={directions}
            />
            <p className="hint">
              {s.manual
                ? 'Lease expires at ' + new Date(s.manual.expires_at).toLocaleTimeString()
                : 'A manual lease runs for 30 seconds. Emergency traffic takes priority.'}
            </p>
            <button
              className="primary"
              disabled={!!s.fault || !!s.manual || s.mode === 'EMERGENCY'}
              onClick={() =>
                send('Manual green request', endpoint + '/commands', {
                  type: 'MANUAL_GREEN_REQUEST',
                  direction,
                })
              }
            >
              Request manual green
            </button>
            <button
              disabled={!s.manual}
              onClick={() =>
                send('Manual lease released', endpoint + '/commands', {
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
              aria-checked={s.auto_ack}
              className="ack-switch"
              onClick={() =>
                send('Simulator updated', endpoint + '/controller-config', {
                  auto_ack: !s.auto_ack,
                })
              }
            >
              Automatic acknowledgments <strong>{s.auto_ack ? 'On' : 'Off'}</strong>
            </button>
            <span className="hint">
              {s.pending
                ? 'Awaiting ' + s.pending.command_id + ' · ' + title(s.pending.phase)
                : 'No outstanding command'}
            </span>
            <div className="button-row">
              <button disabled={!s.pending} onClick={() => feedback('ACK')}>
                Send ACK
              </button>
              <button disabled={!s.pending} onClick={() => feedback('NACK')}>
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
                value={delay}
                onChange={(e) => setDelay(e.target.value)}
              />
            </label>
            <button
              disabled={
                !s.pending ||
                !!s.pending.delayed ||
                !Number.isInteger(Number(delay)) ||
                delay < 1 ||
                delay > 60000
              }
              onClick={() => feedback('DELAYED_ACK')}
            >
              Schedule delayed ACK
            </button>
            <div className="button-row">
              <button onClick={() => feedback('OFFLINE')}>Go offline</button>
              <button
                disabled={!s.fault || s.fault.reset_requested}
                onClick={() =>
                  send('Recovery requested', endpoint + '/commands', { type: 'RECOVER_CONTROLLER' })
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
        <button disabled={busy} onClick={stress} aria-label="Run concurrent stress test">
          Run test <span aria-hidden="true">↗</span>
        </button>
      </div>
    </section>
  );
}
