import {
  CONTROLLER_RESPONSES,
  DIRECTIONS,
  OPERATING_MODES,
  OPERATOR_COMMANDS,
  SIGNAL_PHASES,
  TELEMETRY_TYPES,
  VEHICLE_TYPES,
} from '../domain/index.js';
import { ServiceError } from '../errors.js';

// Every inbound payload, REST or MQTT, passes through one of the parse* functions below.
// Each returns a normalized object built field by field, so unknown fields never reach the
// domain and equal inputs serialize identically (telemetry idempotency compares JSON).

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const COMMAND_ID = /^[A-Za-z0-9_.-]+\/[1-9]\d*$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses a request body. A leading UTF-8 byte-order mark is ignored because common Windows
 * tools (for example PowerShell pipes) add one.
 */
export function parseJsonText(text) {
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new ServiceError(400, 'Malformed JSON.');
  }
}

export function parseJunction(body) {
  expectFields(body, ['id', 'name']);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) reject('Name must contain 1–80 characters.');
  return { id: identifier(body.id, 'junction ID'), name };
}

export function parseTelemetryEvent(body) {
  expectFields(body, [
    'junction_id',
    'event_id',
    'vehicle_id',
    'vehicle_type',
    'direction',
    'sequence_no',
    'type',
    'timestamp',
  ]);
  return {
    junction_id: identifier(body.junction_id, 'junction_id'),
    event_id: identifier(body.event_id, 'event_id'),
    vehicle_id: identifier(body.vehicle_id, 'vehicle_id'),
    vehicle_type: oneOf(body.vehicle_type, VEHICLE_TYPES, 'vehicle_type'),
    direction: oneOf(body.direction, DIRECTIONS, 'direction'),
    sequence_no: integerInRange(body.sequence_no, 0, Number.MAX_SAFE_INTEGER, 'sequence_no'),
    type: oneOf(body.type, TELEMETRY_TYPES, 'type'),
    timestamp: isoTimestamp(body.timestamp),
  };
}

export function parseOperatorCommand(body) {
  const isManual = body?.type === 'MANUAL_GREEN_REQUEST';
  expectFields(body, isManual ? ['type', 'direction'] : ['type']);
  const type = oneOf(body.type, OPERATOR_COMMANDS, 'type');
  return isManual ? { type, direction: oneOf(body.direction, DIRECTIONS, 'direction') } : { type };
}

/** Controller feedback. OFFLINE may omit command_id (a link-level outage); every other reply quotes one. */
export function parseControllerReply(body) {
  expectFields(body, ['junction_id', 'command_id', 'response', 'delay_ms', 'actual_state']);
  const reply = {
    junction_id: identifier(body.junction_id, 'junction_id'),
    response: oneOf(body.response, CONTROLLER_RESPONSES, 'response'),
  };
  if (reply.response !== 'OFFLINE' || body.command_id !== undefined) {
    const valid =
      typeof body.command_id === 'string' &&
      body.command_id.length <= 100 &&
      COMMAND_ID.test(body.command_id);
    if (!valid) reject('A valid command_id is required.');
    reply.command_id = body.command_id;
  }
  if (body.actual_state !== undefined) {
    if (reply.response !== 'ACK' && reply.response !== 'DELAYED_ACK')
      reject('Only an acknowledgment can report actual_state.');
    reply.actual_state = oneOf(body.actual_state, SIGNAL_PHASES, 'actual_state');
  }
  if (reply.response === 'DELAYED_ACK')
    reply.delay_ms = integerInRange(body.delay_ms, 1, 60000, 'delay_ms');
  else if (body.delay_ms !== undefined) reject('delay_ms requires DELAYED_ACK.');
  return reply;
}

export function parseSimulatorConfig(body) {
  expectFields(body, ['auto_ack']);
  if (typeof body.auto_ack !== 'boolean') reject('auto_ack must be boolean.');
  return { auto_ack: body.auto_ack };
}

export function parseHistoryFilters(searchParams) {
  const query = Object.fromEntries(searchParams);
  expectFields(query, ['type', 'direction', 'mode', 'before', 'limit']);
  if (query.direction) oneOf(query.direction, DIRECTIONS, 'direction');
  if (query.mode) oneOf(query.mode, OPERATING_MODES, 'mode');
  if (query.type && !/^[A-Z_]{1,64}$/.test(query.type)) reject('Invalid event type.');
  return {
    type: query.type || undefined,
    direction: query.direction || undefined,
    mode: query.mode || undefined,
    limit: integerInRange(Number(query.limit ?? 50), 1, 200, 'limit'),
    before:
      query.before === undefined
        ? undefined
        : integerInRange(Number(query.before), 1, Number.MAX_SAFE_INTEGER, 'before'),
  };
}

// ─── Field checks ─────────────────────────────────────────────────────────────

function reject(message) {
  throw new ServiceError(400, message);
}

function expectFields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('Expected a JSON object.');
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) reject('Unknown field: ' + unknown);
}

function oneOf(value, options, field) {
  if (!options.includes(value)) reject(field + ' must be one of ' + options.join(', ') + '.');
  return value;
}

function identifier(value, field) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) reject('Invalid ' + field + '.');
  return value;
}

function integerInRange(value, min, max, field) {
  if (!Number.isSafeInteger(value) || value < min || value > max) reject('Invalid ' + field + '.');
  return value;
}

/** An ISO 8601 date-time with a timezone and a real calendar date, normalized to UTC. */
function isoTimestamp(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value)))
    reject('timestamp must be an ISO date-time with timezone.');
  const date = value.slice(0, 10);
  const realDate = new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
  if (!realDate || Number(value.slice(11, 13)) > 23) reject('Invalid calendar date or hour.');
  return new Date(value).toISOString();
}
