import { useEffect, useState } from 'react';

/** Calls the REST API. GET without a body, POST with one. Rejects with the server's error text. */
export async function apiRequest(path, body, signal) {
  const response = await fetch('/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    signal,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Request failed (' + response.status + ').');
  return result;
}

/**
 * Polls `path` every `intervalMs` and immediately whenever `refreshToken` changes. While the
 * backend is unreachable it keeps the last data for the same path and reports the error.
 */
export function usePolling(path, refreshToken, intervalMs = 800) {
  const [result, setResult] = useState({ path, data: null, error: '' });
  useEffect(() => {
    let stopped = false;
    let timer;
    const abort = new AbortController();
    async function poll() {
      try {
        const data = await apiRequest(path, undefined, abort.signal);
        if (!stopped) setResult({ path, data, error: '' });
      } catch (error) {
        if (!stopped)
          setResult((previous) => ({
            path,
            data: previous.path === path ? previous.data : null,
            error: error.message,
          }));
      } finally {
        if (!stopped) timer = setTimeout(poll, intervalMs);
      }
    }
    poll();
    return () => {
      stopped = true;
      abort.abort();
      clearTimeout(timer);
    };
  }, [path, refreshToken, intervalMs]);
  return result.path === path ? result : { path, data: null, error: '' };
}

/** A VEHICLE_ARRIVED event for a new vehicle with fresh event and vehicle IDs. */
export function newArrival(junctionId, direction, vehicleType) {
  const uuid = () => crypto.randomUUID();
  return {
    junction_id: junctionId,
    event_id: uuid(),
    vehicle_id: vehicleType.split('_')[0].slice(0, 3) + '-' + uuid(),
    vehicle_type: vehicleType,
    direction,
    sequence_no: 1,
    type: 'VEHICLE_ARRIVED',
    timestamp: new Date().toISOString(),
  };
}
