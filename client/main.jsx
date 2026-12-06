import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, directions, title, time, usePolling } from './api.js';
import { Controls } from './controls.jsx';
import { History } from './history.jsx';
import './style.css';

const phaseName = (s) =>
  s === 'ALL_RED'
    ? 'All red'
    : s === 'UNKNOWN'
      ? 'Unknown'
      : s.slice(0, 2) + ' ' + s.split('_')[1].toLowerCase();
function Dot({ color }) {
  return <i aria-hidden="true" className={'dot ' + color.toLowerCase()} />;
}

function Intersection({ s }) {
  const remaining = s.clearance_until
    ? Math.max(0, Math.ceil((s.clearance_until - Date.now()) / 1000))
    : 0;
  return (
    <section className="panel monitor">
      <div className="panel-head">
        <div>
          <div className="eyebrow">Signal monitor</div>
          <h2>Live intersection</h2>
        </div>
        <span className="outline-tag">{s.id} / 4 approaches</span>
      </div>
      <div
        className="map"
        role="img"
        aria-label={directions
          .map(
            (d) =>
              title(d) +
              ': requested ' +
              s.desired_signals[d] +
              ', last confirmed ' +
              s.actual_signals[d] +
              ', queue ' +
              s.queues[d],
          )
          .join('. ')}
      >
        <div className="road vertical" />
        <div className="road horizontal" />
        <div className="crossing" />
        {directions.map((d) => (
          <React.Fragment key={d}>
            <div className={'stop stop-' + d} />
            <div className={'station station-' + d}>
              <b>{d[0]}</b>
              <span className="lamps">
                <Dot color={s.actual_signals[d]} />
                <Dot color={s.desired_signals[d]} />
              </span>
              <small>{s.queues[d]} queued</small>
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
          <strong>{phaseName(s.desired_state)}</strong>
        </div>
        <div>
          <span>Last confirmed</span>
          <strong>{phaseName(s.actual_state)}</strong>
        </div>
        <div>
          <span>{s.pending ? 'Controller command' : 'Clearance'}</span>
          <strong>
            {s.pending ? 'Awaiting ACK' : remaining ? remaining + ' s remaining' : '—'}
          </strong>
        </div>
      </div>
    </section>
  );
}

function Junction({ id, refresh, update }) {
  const { data: s, error } = usePolling('junctions/' + id, refresh);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  async function act(label, work) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const r = await work();
      if (active.current) setMessage({ text: label + ' · ' + (r.message || r.outcome || 'saved') });
    } catch (err) {
      if (active.current) setMessage({ bad: true, text: label + ' · ' + err.message });
    } finally {
      if (active.current) {
        setBusy(false);
        update();
      }
      lock.current = false;
    }
  }
  const total = s ? Object.values(s.queues).reduce((a, b) => a + b, 0) : 0;
  return (
    <>
      {error && (
        <p role="alert" className="notice bad">
          Backend unavailable. Displaying the last received state. Controls will resume when
          connected.
        </p>
      )}
      {!s ? (
        <p className="loading">Loading junction telemetry…</p>
      ) : (
        <>
          {s.fault && (
            <div className="notice bad" role="alert">
              <strong>Fail-safe active.</strong> {s.fault.reason}{' '}
              {s.fault.reset_requested
                ? 'Recovery in progress.'
                : 'Open Controller to request recovery.'}
            </div>
          )}
          <div className="metrics">
            <div>
              <span>Operating mode</span>
              <strong>
                <i className={'mode-icon ' + s.mode} />
                {title(s.mode)}
              </strong>
            </div>
            <div>
              <span>Queued vehicles</span>
              <strong>
                {String(total).padStart(2, '0')} <small>across 4 approaches</small>
              </strong>
            </div>
            <div>
              <span>Controller link</span>
              <strong>
                <Dot color={!error && s.controller_status === 'ONLINE' ? 'GREEN' : 'YELLOW'} />
                {error ? 'Unavailable' : title(s.controller_status)}
              </strong>
            </div>
          </div>
          {message && (
            <div
              className={'notice ' + (message.bad ? 'bad' : '')}
              role={message.bad ? 'alert' : 'status'}
            >
              {message.text}
              <button aria-label="Dismiss message" onClick={() => setMessage(null)}>
                ×
              </button>
            </div>
          )}
          <div className="workbench">
            <Intersection s={s} />
            <Controls s={s} busy={busy || !!error} act={act} />
          </div>
          <History id={id} refresh={refresh} />
        </>
      )}
    </>
  );
}

function CreateJunction({ close, created }) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const d = ref.current;
    d.showModal();
    return () => d.close();
  }, []);
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const j = await api('junctions', { id, name });
      created(j);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }
  return (
    <dialog ref={ref} onCancel={close} aria-labelledby="create-title">
      <form onSubmit={submit}>
        <div className="dialog-head">
          <h2 id="create-title">Create junction</h2>
          <button type="button" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        <label>
          Junction ID
          <input
            required
            autoFocus
            maxLength="80"
            pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*"
            placeholder="B"
            value={id}
            onChange={(e) => setId(e.target.value)}
          />
        </label>
        <label>
          Display name
          <input
            required
            maxLength="80"
            placeholder="Junction B"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="notice bad">
            {error}
          </p>
        )}
        <button disabled={busy} className="primary">
          {busy ? 'Creating…' : 'Create junction'}
        </button>
      </form>
    </dialog>
  );
}

function App() {
  const [refresh, setRefresh] = useState(0);
  const update = () => setRefresh((n) => n + 1);
  const { data: list, error } = usePolling('junctions', refresh, 3500);
  const [selected, setSelected] = useState('');
  const [creating, setCreating] = useState(false);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const id = selected || list?.[0]?.id;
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
          <span className="clock mono">{time(clock)}</span>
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
                disabled={!list?.length}
                value={id || ''}
                onChange={(e) => setSelected(e.target.value)}
              >
                {(list || []).map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.name}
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
        {id ? (
          <Junction key={id} id={id} refresh={refresh} update={update} />
        ) : (
          <p className="loading">Connecting to the factory floor…</p>
        )}
      </main>
      {creating && (
        <CreateJunction
          close={() => setCreating(false)}
          created={(j) => {
            setSelected(j.id);
            setCreating(false);
            update();
          }}
        />
      )}
    </>
  );
}
createRoot(document.getElementById('root')).render(<App />);
