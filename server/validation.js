import { DIRECTIONS, PHASES, TYPES } from './domain.js';
import { Problem } from './store.js';

function bad(message) {
  throw new Problem(400, message);
}
function keys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('Expected a JSON object.');
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) bad('Unknown field: ' + unknown);
}
function one(value, options, field) {
  if (!options.includes(value)) bad(field + ' must be one of ' + options.join(', ') + '.');
  return value;
}
function identifier(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value))
    bad('Invalid ' + field + '.');
  return value;
}
function integer(value, min, max, field) {
  if (!Number.isSafeInteger(value) || value < min || value > max) bad('Invalid ' + field + '.');
  return value;
}

export function junction(b) {
  keys(b, ['id', 'name']);
  const id = identifier(b.id, 'junction ID');
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 80)
    bad('Name must contain 1–80 characters.');
  return { id, name: b.name.trim() };
}

export function event(b) {
  keys(b, [
    'junction_id',
    'event_id',
    'vehicle_id',
    'vehicle_type',
    'direction',
    'sequence_no',
    'type',
    'timestamp',
  ]);
  if (
    typeof b.timestamp !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(b.timestamp) ||
    !Number.isFinite(Date.parse(b.timestamp))
  )
    bad('timestamp must be an ISO date-time with timezone.');
  const date = b.timestamp.slice(0, 10);
  if (
    new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date ||
    Number(b.timestamp.slice(11, 13)) > 23
  )
    bad('Invalid calendar date or hour.');
  return {
    junction_id: identifier(b.junction_id, 'junction_id'),
    event_id: identifier(b.event_id, 'event_id'),
    vehicle_id: identifier(b.vehicle_id, 'vehicle_id'),
    vehicle_type: one(b.vehicle_type, TYPES, 'vehicle_type'),
    direction: one(b.direction, DIRECTIONS, 'direction'),
    sequence_no: integer(b.sequence_no, 0, Number.MAX_SAFE_INTEGER, 'sequence_no'),
    type: one(b.type, ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'], 'type'),
    timestamp: new Date(b.timestamp).toISOString(),
  };
}

export function command(b) {
  keys(b, b?.type === 'MANUAL_GREEN_REQUEST' ? ['type', 'direction'] : ['type']);
  const type = one(
    b.type,
    ['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC', 'RECOVER_CONTROLLER'],
    'type',
  );
  return type === 'MANUAL_GREEN_REQUEST'
    ? { type, direction: one(b.direction, DIRECTIONS, 'direction') }
    : { type };
}

export function reply(b) {
  keys(b, ['junction_id', 'command_id', 'response', 'delay_ms', 'actual_state']);
  const response = one(b.response, ['ACK', 'NACK', 'OFFLINE', 'DELAYED_ACK'], 'response');
  const id = identifier(b.junction_id, 'junction_id');
  if (response !== 'OFFLINE' || b.command_id !== undefined) {
    if (
      typeof b.command_id !== 'string' ||
      b.command_id.length > 100 ||
      !/^[A-Za-z0-9_.-]+\/[1-9]\d*$/.test(b.command_id)
    )
      bad('A valid command_id is required.');
  }
  if (b.actual_state !== undefined) {
    if (!['ACK', 'DELAYED_ACK'].includes(response))
      bad('Only an acknowledgment can report actual_state.');
    one(b.actual_state, PHASES, 'actual_state');
  }
  if (response === 'DELAYED_ACK') integer(b.delay_ms, 1, 60000, 'delay_ms');
  else if (b.delay_ms !== undefined) bad('delay_ms requires DELAYED_ACK.');
  return b;
}

export function controllerConfig(b) {
  keys(b, ['auto_ack']);
  if (typeof b.auto_ack !== 'boolean') bad('auto_ack must be boolean.');
  return b.auto_ack;
}

export function filters(params) {
  const f = Object.fromEntries(params);
  keys(f, ['type', 'direction', 'mode', 'before', 'limit']);
  if (f.direction) one(f.direction, DIRECTIONS, 'direction');
  if (f.mode) one(f.mode, ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'], 'mode');
  if (f.type && !/^[A-Z_]{1,64}$/.test(f.type)) bad('Invalid event type.');
  f.limit = integer(Number(f.limit ?? 50), 1, 200, 'limit');
  if (f.before !== undefined)
    f.before = integer(Number(f.before), 1, Number.MAX_SAFE_INTEGER, 'before');
  return f;
}
