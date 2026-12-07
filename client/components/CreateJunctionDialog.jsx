import React, { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api.js';

/** Modal form for POST /api/junctions. Shows the server's error, such as a duplicate ID. */
export function CreateJunctionDialog({ onClose, onCreated }) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const dialog = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  async function submit(event) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      onCreated(await apiRequest('junctions', { id, name }));
    } catch (failure) {
      setError(failure.message);
      setSubmitting(false);
    }
  }

  return (
    <dialog ref={dialog} onCancel={onClose} aria-labelledby="create-title">
      <form onSubmit={submit}>
        <div className="dialog-head">
          <h2 id="create-title">Create junction</h2>
          <button type="button" aria-label="Close" onClick={onClose}>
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
        <button disabled={submitting} className="primary">
          {submitting ? 'Creating…' : 'Create junction'}
        </button>
      </form>
    </dialog>
  );
}
