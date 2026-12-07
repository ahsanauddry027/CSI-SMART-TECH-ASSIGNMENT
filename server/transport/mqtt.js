import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { ServiceError } from '../errors.js';
import {
  parseControllerReply,
  parseJsonText,
  parseOperatorCommand,
  parseTelemetryEvent,
} from './validation.js';

/**
 * MQTT transport, offered alongside REST (the brief's optional bonus).
 *
 *   interlock/junctions/{id}/telemetry           in   vehicle event, same JSON as REST
 *   interlock/junctions/{id}/commands            in   operator intent, same JSON as REST
 *   interlock/junctions/{id}/controller/ack      in   controller feedback, same JSON as REST
 *   interlock/junctions/{id}/results             out  outcome of each inbound message
 *   interlock/junctions/{id}/state               out  snapshot after each change (retained)
 *   interlock/junctions/{id}/audit               out  every new audit entry
 *   interlock/junctions/{id}/controller/command  out  latest controller command (retained)
 *
 * Inbound messages run through the same validation and service methods as REST, so both
 * transports share one transaction and idempotency path. Inbound payloads may omit
 * junction_id; when present it must match the topic. Outbound messages are published only
 * after the service has committed the change.
 *
 * Without `url`, an embedded broker is started on host:port, so `npm start` needs no
 * separate broker. With `url`, the service connects to an existing broker instead.
 */
export const TOPIC_ROOT = 'interlock/junctions';
const INBOUND = /^interlock\/junctions\/([A-Za-z0-9_.-]+)\/(telemetry|commands|controller\/ack)$/;
const MAX_PAYLOAD_BYTES = 16 * 1024;

export async function startMqttTransport(service, { url, host = '127.0.0.1', port = 1883 } = {}) {
  const broker = url ? null : await startEmbeddedBroker(host, port);
  const brokerUrl = url ?? broker.url;
  const client = await mqtt.connectAsync(brokerUrl, {
    clientId: 'interlock-service-' + randomUUID(),
    reconnectPeriod: 1000,
  });
  client.on('error', (error) => console.error('MQTT client error.', error.message));

  const publish = (topic, message, options = {}) =>
    client.publish(topic, JSON.stringify(message), { qos: 1, ...options }, (error) => {
      if (error) console.error('MQTT publish to ' + topic + ' failed.', error.message);
    });

  client.on('message', (topic, payload) => {
    const match = INBOUND.exec(topic);
    if (!match) return;
    const [, junctionId, channel] = match;
    const result = handleInbound(service, junctionId, channel, payload);
    publish(`${TOPIC_ROOT}/${junctionId}/results`, { source_topic: topic, ...result });
  });

  const onChange = ({ junctionId, snapshot, auditEntries }) => {
    const base = `${TOPIC_ROOT}/${junctionId}`;
    publish(base + '/state', snapshot, { retain: true });
    for (const entry of auditEntries) {
      publish(base + '/audit', entry);
      if (entry.type === 'SIGNAL_REQUESTED')
        publish(base + '/controller/command', entry.details, { retain: true });
    }
  };
  service.on('change', onChange);

  await client.subscribeAsync(
    ['telemetry', 'commands', 'controller/ack'].map((channel) => `${TOPIC_ROOT}/+/${channel}`),
    { qos: 1 },
  );

  return {
    url: brokerUrl,
    async close() {
      service.off('change', onChange);
      await client.endAsync();
      if (broker) await broker.close();
    },
  };
}

/** Applies one inbound message and returns { status, ...body } for the results topic. */
function handleInbound(service, junctionId, channel, payload) {
  let requestId = null;
  try {
    if (payload.length > MAX_PAYLOAD_BYTES) throw new ServiceError(413, 'Payload exceeds 16 KiB.');
    const message = parseJsonText(payload.toString('utf8'));
    requestId = message?.event_id ?? message?.command_id ?? null;
    const { status, body } = dispatch(service, junctionId, channel, message);
    return { status, request_id: requestId, ...body };
  } catch (error) {
    if (!(error instanceof ServiceError)) console.error(error);
    const status = error instanceof ServiceError ? error.status : 500;
    const message = error instanceof ServiceError ? error.message : 'Internal server error.';
    return { status, request_id: requestId, error: message };
  }
}

function dispatch(service, junctionId, channel, message) {
  if (channel === 'commands')
    return service.handleOperatorCommand(junctionId, parseOperatorCommand(message));
  const addressed = withJunction(message, junctionId);
  if (channel === 'telemetry') return service.ingestTelemetry(parseTelemetryEvent(addressed));
  return service.handleControllerReply(parseControllerReply(addressed));
}

/** The topic names the junction; a junction_id in the payload must agree with it. */
function withJunction(message, junctionId) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  if (message.junction_id !== undefined && message.junction_id !== junctionId)
    throw new ServiceError(400, 'junction_id does not match the topic.');
  return { ...message, junction_id: junctionId };
}

async function startEmbeddedBroker(host, port) {
  const aedes = await Aedes.createBroker();
  const server = createServer(aedes.handle);
  server.listen(port, host);
  try {
    await once(server, 'listening');
  } catch (error) {
    await new Promise((done) => aedes.close(done));
    throw error;
  }
  return {
    url: `mqtt://${host}:${server.address().port}`,
    close: () =>
      new Promise((done) => {
        aedes.close(() => server.close(() => done()));
      }),
  };
}
