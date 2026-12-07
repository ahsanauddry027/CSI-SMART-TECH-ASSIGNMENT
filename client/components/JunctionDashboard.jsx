import React, { useEffect, useRef, useState } from 'react';
import { usePolling } from '../api.js';
import { humanize } from '../format.js';
import { StatusDot } from './StatusDot.jsx';
import { IntersectionMonitor } from './IntersectionMonitor.jsx';
import { OperatorControls } from './OperatorControls.jsx';
import { EventHistory } from './EventHistory.jsx';

/** Live view of one junction: status tiles, intersection, controls and audit history. */
export function JunctionDashboard({ junctionId, refreshToken, requestRefresh }) {
  const { data: junction, error: connectionError } = usePolling(
    'junctions/' + junctionId,
    refreshToken,
  );
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const actionInFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Runs one request at a time, disables the controls meanwhile and reports the outcome. */
  async function runAction(label, work) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const result = await work();
      if (mounted.current)
        setNotice({ text: label + ' · ' + (result.message || result.outcome || 'saved') });
    } catch (error) {
      if (mounted.current) setNotice({ failed: true, text: label + ' · ' + error.message });
    } finally {
      if (mounted.current) {
        setBusy(false);
        requestRefresh();
      }
      actionInFlight.current = false;
    }
  }

  const totalQueued = junction
    ? Object.values(junction.queues).reduce((sum, count) => sum + count, 0)
    : 0;

  return (
    <>
      {connectionError && (
        <p role="alert" className="notice bad">
          Backend unavailable. Displaying the last received state. Controls will resume when
          connected.
        </p>
      )}
      {!junction ? (
        <p className="loading">Loading junction telemetry…</p>
      ) : (
        <>
          {junction.fault && (
            <div className="notice bad" role="alert">
              <strong>Fail-safe active.</strong> {junction.fault.reason}{' '}
              {junction.fault.reset_requested
                ? 'Recovery in progress.'
                : 'Open Controller to request recovery.'}
            </div>
          )}
          <div className="metrics">
            <div>
              <span>Operating mode</span>
              <strong>
                <i className={'mode-icon ' + junction.mode} />
                {humanize(junction.mode)}
              </strong>
            </div>
            <div>
              <span>Queued vehicles</span>
              <strong>
                {String(totalQueued).padStart(2, '0')} <small>across 4 approaches</small>
              </strong>
            </div>
            <div>
              <span>Controller link</span>
              <strong>
                <StatusDot
                  color={!connectionError && junction.controller_status === 'ONLINE' ? 'GREEN' : 'YELLOW'}
                />
                {connectionError ? 'Unavailable' : humanize(junction.controller_status)}
              </strong>
            </div>
          </div>
          {notice && (
            <div className={'notice ' + (notice.failed ? 'bad' : '')} role={notice.failed ? 'alert' : 'status'}>
              {notice.text}
              <button aria-label="Dismiss message" onClick={() => setNotice(null)}>
                ×
              </button>
            </div>
          )}
          <div className="workbench">
            <IntersectionMonitor junction={junction} />
            <OperatorControls
              junction={junction}
              disabled={busy || !!connectionError}
              runAction={runAction}
            />
          </div>
          <EventHistory junctionId={junctionId} refreshToken={refreshToken} />
        </>
      )}
    </>
  );
}
