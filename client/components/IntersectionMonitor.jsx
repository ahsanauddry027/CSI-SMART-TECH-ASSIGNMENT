import React from 'react';
import { DIRECTIONS, humanize, phaseLabel } from '../format.js';
import { StatusDot } from './StatusDot.jsx';

/**
 * The four-approach intersection. Each approach shows two lamps: the solid dot is the last
 * phase the controller confirmed; the ring is the phase the interlock requested.
 */
export function IntersectionMonitor({ junction }) {
  const clearanceSeconds = junction.clearance_until
    ? Math.max(0, Math.ceil((junction.clearance_until - Date.now()) / 1000))
    : 0;
  const description = DIRECTIONS.map(
    (direction) =>
      humanize(direction) +
      ': requested ' +
      junction.desired_signals[direction] +
      ', last confirmed ' +
      junction.actual_signals[direction] +
      ', queue ' +
      junction.queues[direction],
  ).join('. ');

  return (
    <section className="panel monitor">
      <div className="panel-head">
        <div>
          <div className="eyebrow">Signal monitor</div>
          <h2>Live intersection</h2>
        </div>
        <span className="outline-tag">{junction.id} / 4 approaches</span>
      </div>
      <div className="map" role="img" aria-label={description}>
        <div className="road vertical" />
        <div className="road horizontal" />
        <div className="crossing" />
        {DIRECTIONS.map((direction) => (
          <React.Fragment key={direction}>
            <div className={'stop stop-' + direction} />
            <div className={'station station-' + direction}>
              <b>{direction[0]}</b>
              <span className="lamps">
                <StatusDot color={junction.actual_signals[direction]} />
                <StatusDot color={junction.desired_signals[direction]} />
              </span>
              <small>{junction.queues[direction]} queued</small>
            </div>
          </React.Fragment>
        ))}
        <div className="map-key">
          <span className="solid-key" /> Confirmed <span className="ring-key" /> Desired
        </div>
      </div>
      <div className="phase-strip">
        <div>
          <span>Desired phase</span>
          <strong>{phaseLabel(junction.desired_state)}</strong>
        </div>
        <div>
          <span>Last confirmed</span>
          <strong>{phaseLabel(junction.actual_state)}</strong>
        </div>
        <div>
          <span>{junction.pending ? 'Controller command' : 'Clearance'}</span>
          <strong>
            {junction.pending
              ? 'Awaiting ACK'
              : clearanceSeconds
                ? clearanceSeconds + ' s remaining'
                : '—'}
          </strong>
        </div>
      </div>
    </section>
  );
}
