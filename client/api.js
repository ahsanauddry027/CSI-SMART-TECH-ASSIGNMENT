import { useEffect, useState } from 'react';

export const directions = ['NORTH', 'EAST', 'SOUTH', 'WEST'];
export const kinds = ['FORKLIFT', 'TRUCK', 'EMPLOYEE_VEHICLE', 'EMERGENCY'];
export const title = (text) =>
  text
    ?.toLowerCase()
    .replaceAll('_', ' ')
    .replace(/^./, (c) => c.toUpperCase()) ?? '—';
export const time = (ms) => new Date(ms).toLocaleTimeString([], { hour12: false });
export async function api(path, data, signal) {
  const response = await fetch('/api/' + path, {
    method: data === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    signal,
    headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Request failed (' + response.status + ').');
  return result;
}
export function usePolling(path, refresh, interval = 800) {
  const [result, setResult] = useState({ path, data: null, error: '' });
  useEffect(() => {
    let stopped = false;
    let timer;
    const abort = new AbortController();
    async function poll() {
      try {
        const data = await api(path, undefined, abort.signal);
        if (!stopped) setResult({ path, data, error: '' });
      } catch (error) {
        if (!stopped)
          setResult((old) => ({
            path,
            data: old.path === path ? old.data : null,
            error: error.message,
          }));
      } finally {
        if (!stopped) timer = setTimeout(poll, interval);
      }
    }
    poll();
    return () => {
      stopped = true;
      abort.abort();
      clearTimeout(timer);
    };
  }, [path, refresh, interval]);
  return result.path === path ? result : { path, data: null, error: '' };
}

export function arrival(junction_id, direction, vehicle_type) {
  const uid = () => crypto.randomUUID();
  return {
    junction_id,
    event_id: uid(),
    vehicle_id: vehicle_type.split('_')[0].slice(0, 3) + '-' + uid(),
    vehicle_type,
    direction,
    sequence_no: 1,
    type: 'VEHICLE_ARRIVED',
    timestamp: new Date().toISOString(),
  };
}
