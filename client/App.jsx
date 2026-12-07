import React, { useEffect, useState } from 'react';
import { usePolling } from './api.js';
import { clockTime } from './format.js';
import { JunctionDashboard } from './components/JunctionDashboard.jsx';
import { CreateJunctionDialog } from './components/CreateJunctionDialog.jsx';

/** Operator console shell: header, junction picker and the selected junction's dashboard. */
export function App() {
  const [refreshToken, setRefreshToken] = useState(0);
  const requestRefresh = () => setRefreshToken((n) => n + 1);
  const { data: junctions, error } = usePolling('junctions', refreshToken, 3500);
  const [selectedId, setSelectedId] = useState('');
  const [creating, setCreating] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const junctionId = selectedId || junctions?.[0]?.id;

  return (
    <>
      <header className="top">
        <div className="brand">
          <i className="mark" aria-hidden="true">
            <b />
            <b />
            <b />
            <b />
          </i>
          Interlock
        </div>
        <span className="navlink">Floor operations</span>
        <div className="topright">
          <span className="clock mono">{clockTime(now)}</span>
          <span className="station-tag">Operator console</span>
        </div>
      </header>
      <main>
        <div className="page-head">
          <div>
            <div className="breadcrumb">
              Factory floor <span>/</span> Traffic control
            </div>
            <h1>Floor operations</h1>
          </div>
          <div className="junction-picker">
            <label>
              Active junction
              <select
                disabled={!junctions?.length}
                value={junctionId || ''}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {(junctions || []).map((junction) => (
                  <option key={junction.id} value={junction.id}>
                    {junction.name}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={() => setCreating(true)}>+ New junction</button>
          </div>
        </div>
        {error && (
          <p role="alert" className="notice bad">
            Junction directory unavailable · {error}
          </p>
        )}
        {junctionId ? (
          <JunctionDashboard
            key={junctionId}
            junctionId={junctionId}
            refreshToken={refreshToken}
            requestRefresh={requestRefresh}
          />
        ) : (
          <p className="loading">Connecting to the factory floor…</p>
        )}
      </main>
      {creating && (
        <CreateJunctionDialog
          onClose={() => setCreating(false)}
          onCreated={(junction) => {
            setSelectedId(junction.id);
            setCreating(false);
            requestRefresh();
          }}
        />
      )}
    </>
  );
}
