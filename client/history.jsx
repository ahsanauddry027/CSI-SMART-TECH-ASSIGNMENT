import React, { useState } from 'react';
import { directions, title, time, usePolling } from './api.js';

const events = [
  'JUNCTION_CREATED',
  'VEHICLE_ARRIVED',
  'VEHICLE_CLEARED',
  'SIGNAL_REQUESTED',
  'SIGNAL_CONFIRMED',
  'DUPLICATE_EVENT',
  'STALE_EVENT_IGNORED',
  'EVENT_ID_CONFLICT',
  'MANUAL_GRANTED',
  'MANUAL_RELEASED',
  'MANUAL_EXPIRED',
  'MANUAL_PREEMPTED',
  'COMMAND_REJECTED',
  'SIMULATOR_CONFIGURED',
  'FAIL_SAFE_ENTERED',
  'ACK_DELAYED',
  'STALE_ACK_IGNORED',
  'STATE_MISMATCH',
  'RECOVERY_REQUESTED',
  'CONTROLLER_RECOVERED',
  'PROCESS_RESTARTED',
  'GREEN_SUPERSEDED',
];
const summary = (d) =>
  d.reason ||
  d.phase ||
  d.vehicle_id ||
  d.command_id ||
  d.event_id ||
  d.name ||
  (d.axis && d.axis + ' axis') ||
  '—';
export function History({ id, refresh }) {
  const [filters, setFilters] = useState({ type: '', direction: '', mode: '' });
  const [pages, setPages] = useState([]);
  const [expanded, setExpanded] = useState(null);
  const params = new URLSearchParams({ limit: '13' });
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  if (pages.length) params.set('before', pages.at(-1));
  const result = usePolling('junctions/' + id + '/history?' + params, refresh, 1300);
  const rows = result.data?.slice(0, 12) || [];
  function select(key, value) {
    setFilters({ ...filters, [key]: value });
    setPages([]);
    setExpanded(null);
  }
  return (
    <section className="panel history" id="history">
      <div className="panel-head">
        <div>
          <div className="eyebrow">Audit trail</div>
          <h2>Event history</h2>
        </div>
        <div className="filters">
          {Object.entries({
            type: events,
            direction: directions,
            mode: ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'],
          }).map(([key, values]) => (
            <select
              aria-label={'Filter ' + key}
              key={key}
              value={filters[key]}
              onChange={(e) => select(key, e.target.value)}
            >
              <option value="">All {key === 'type' ? 'events' : key + 's'}</option>
              {values.map((v) => (
                <option key={v} value={v}>
                  {title(v)}
                </option>
              ))}
            </select>
          ))}
        </div>
      </div>
      {result.error && (
        <p role="alert" className="notice bad">
          Audit history unavailable · {result.error}
        </p>
      )}
      <div className="scroll-table">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Event</th>
              <th>Approach</th>
              <th>Mode</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <React.Fragment key={r.id}>
                <tr>
                  <td className="mono">{time(r.at)}</td>
                  <td>
                    <button
                      className="row-toggle"
                      aria-expanded={expanded === r.id}
                      onClick={() => setExpanded(expanded === r.id ? null : r.id)}
                    >
                      <span aria-hidden="true">{expanded === r.id ? '−' : '+'}</span>
                      {title(r.type)}
                    </button>
                  </td>
                  <td>{title(r.direction)}</td>
                  <td>{title(r.mode)}</td>
                  <td className="detail" title={summary(r.details)}>
                    {summary(r.details)}
                  </td>
                </tr>
                {expanded === r.id && (
                  <tr>
                    <td colSpan="5">
                      <pre>{JSON.stringify({ at: r.at, ...r.details }, null, 2)}</pre>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && (
        <p className="empty">
          {result.data
            ? 'No events match these filters.'
            : result.error
              ? 'Waiting for connection.'
              : 'Loading events…'}
        </p>
      )}
      <div className="pager">
        <span>{pages.length ? 'Earlier records' : 'Latest records'}</span>
        <div>
          <button disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>
            Newer
          </button>
          <button
            disabled={(result.data?.length ?? 0) < 13}
            onClick={() => setPages([...pages, rows.at(-1).id])}
          >
            Older
          </button>
        </div>
      </div>
    </section>
  );
}
