import React, { useState } from 'react';
import { usePolling } from '../api.js';
import { DIRECTIONS, MODES, clockTime, humanize } from '../format.js';

const EVENT_TYPES = [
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
const PAGE_SIZE = 12;

/** The most useful single field of an audit entry's details. */
const summarize = (details) =>
  details.reason ||
  details.phase ||
  details.vehicle_id ||
  details.command_id ||
  details.event_id ||
  details.name ||
  (details.axis && details.axis + ' axis') ||
  '—';

/** The audit log with server-side filters by event type, direction and mode, newest first. */
export function EventHistory({ junctionId, refreshToken }) {
  const [filters, setFilters] = useState({ type: '', direction: '', mode: '' });
  const [pageStarts, setPageStarts] = useState([]);
  const [expandedId, setExpandedId] = useState(null);

  // Ask for one extra row to learn whether an older page exists.
  const query = new URLSearchParams({ limit: String(PAGE_SIZE + 1) });
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
  if (pageStarts.length) query.set('before', pageStarts.at(-1));
  const result = usePolling('junctions/' + junctionId + '/history?' + query, refreshToken, 1300);
  const rows = result.data?.slice(0, PAGE_SIZE) || [];
  const hasOlder = (result.data?.length ?? 0) > PAGE_SIZE;

  function setFilter(key, value) {
    setFilters({ ...filters, [key]: value });
    setPageStarts([]);
    setExpandedId(null);
  }

  return (
    <section className="panel history" id="history">
      <div className="panel-head">
        <div>
          <div className="eyebrow">Audit trail</div>
          <h2>Event history</h2>
        </div>
        <div className="filters">
          {Object.entries({ type: EVENT_TYPES, direction: DIRECTIONS, mode: MODES }).map(
            ([key, values]) => (
              <select
                aria-label={'Filter ' + key}
                key={key}
                value={filters[key]}
                onChange={(e) => setFilter(key, e.target.value)}
              >
                <option value="">All {key === 'type' ? 'events' : key + 's'}</option>
                {values.map((value) => (
                  <option key={value} value={value}>
                    {humanize(value)}
                  </option>
                ))}
              </select>
            ),
          )}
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
            {rows.map((row) => (
              <React.Fragment key={row.id}>
                <tr>
                  <td className="mono">{clockTime(row.at)}</td>
                  <td>
                    <button
                      className="row-toggle"
                      aria-expanded={expandedId === row.id}
                      onClick={() => setExpandedId(expandedId === row.id ? null : row.id)}
                    >
                      <span aria-hidden="true">{expandedId === row.id ? '−' : '+'}</span>
                      {humanize(row.type)}
                    </button>
                  </td>
                  <td>{humanize(row.direction)}</td>
                  <td>{humanize(row.mode)}</td>
                  <td className="detail" title={summarize(row.details)}>
                    {summarize(row.details)}
                  </td>
                </tr>
                {expandedId === row.id && (
                  <tr>
                    <td colSpan="5">
                      <pre>{JSON.stringify({ at: row.at, ...row.details }, null, 2)}</pre>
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
        <span>{pageStarts.length ? 'Earlier records' : 'Latest records'}</span>
        <div>
          <button disabled={!pageStarts.length} onClick={() => setPageStarts(pageStarts.slice(0, -1))}>
            Newer
          </button>
          <button disabled={!hasOlder} onClick={() => setPageStarts([...pageStarts, rows.at(-1).id])}>
            Older
          </button>
        </div>
      </div>
    </section>
  );
}
