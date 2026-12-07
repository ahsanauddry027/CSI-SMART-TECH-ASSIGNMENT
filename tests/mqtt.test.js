import test from 'node:test';
import assert from 'node:assert/strict';
import mqtt from 'mqtt';
import { InterlockService } from '../server/application/interlock-service.js';
import { startMqttTransport } from '../server/transport/mqtt.js';

test('MQTT telemetry, commands and controller feedback share the REST consistency path', async (t) => {
  let clock = 100000;
  const service = InterlockService.open({ filename: ':memory:', clock: () => clock });
  service.start();
  const transport = await startMqttTransport(service, { host: '127.0.0.1', port: 0 });
  const client = await mqtt.connectAsync(transport.url);
  t.after(async () => {
    await client.endAsync();
    await transport.close();
    service.close();
  });

  const received = [];
  client.on('message', (topic, payload) => {
    // The test also sees its own inbound messages, including a deliberately malformed one.
    if (!/\/(results|state|audit|controller\/command)$/.test(topic)) return;
    received.push({ topic, message: JSON.parse(payload) });
  });
  await client.subscribeAsync('interlock/junctions/#', { qos: 1 });
  const topic = (suffix) => 'interlock/junctions/' + suffix;
  async function nextMessage(suffix, predicate = () => true) {
    for (let i = 0; i < 200; i++) {
      const found = received.find((m) => m.topic === topic(suffix) && predicate(m.message));
      if (found) {
        received.splice(received.indexOf(found), 1);
        return found.message;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('No message on ' + suffix);
  }
  const send = (suffix, body) =>
    client.publishAsync(topic(suffix), typeof body === 'string' ? body : JSON.stringify(body), { qos: 1 });

  // Telemetry: junction_id comes from the topic; outcome, state and audit are published.
  const arrival = {
    event_id: 'mqtt-1',
    vehicle_id: 'truck-9',
    vehicle_type: 'TRUCK',
    direction: 'NORTH',
    sequence_no: 1,
    type: 'VEHICLE_ARRIVED',
    timestamp: '2026-12-07T08:30:00Z',
  };
  await send('A/telemetry', arrival);
  assert.deepEqual(await nextMessage('A/results'), {
    source_topic: topic('A/telemetry'),
    status: 200,
    request_id: 'mqtt-1',
    outcome: 'applied',
  });
  assert.equal((await nextMessage('A/state', (s) => s.queues.NORTH === 1)).mode, 'AUTOMATIC');
  assert.equal((await nextMessage('A/audit', (e) => e.type === 'VEHICLE_ARRIVED')).direction, 'NORTH');

  // Idempotency and validation are the same as over REST.
  await send('A/telemetry', arrival);
  assert.equal((await nextMessage('A/results')).outcome, 'duplicate');
  await send('A/telemetry', { ...arrival, direction: 'EAST' });
  assert.equal((await nextMessage('A/results')).status, 409);
  await send('A/telemetry', '{not json');
  assert.equal((await nextMessage('A/results')).status, 400);
  // Windows tools such as PowerShell pipes prefix a UTF-8 byte-order mark.
  await send('A/telemetry', '﻿' + JSON.stringify(arrival));
  assert.equal((await nextMessage('A/results')).outcome, 'duplicate');
  await send('A/telemetry', { ...arrival, event_id: 'mqtt-2', junction_id: 'B' });
  assert.match((await nextMessage('A/results')).error, /does not match the topic/);
  await send('Z/commands', { type: 'RETURN_TO_AUTOMATIC' });
  assert.equal((await nextMessage('Z/results')).status, 404);
  assert.equal(service.getSnapshot('A').queues.NORTH, 1);

  // Controller loop over MQTT: confirm all-red, receive the green command, confirm it.
  const allRed = service.getSnapshot('A').pending.command_id;
  await send('A/controller/ack', { command_id: allRed, response: 'ACK' });
  assert.equal((await nextMessage('A/results')).outcome, 'applied');
  clock += 2000;
  service.runControllerCycle();
  const command = await nextMessage('A/controller/command', (c) => c.phase === 'NS_GREEN');
  await send('A/controller/ack', { command_id: command.command_id, response: 'ACK' });
  assert.equal((await nextMessage('A/results')).outcome, 'applied');
  assert.equal(service.getSnapshot('A').actual_state, 'NS_GREEN');

  // Operator intents, including the conflict policy.
  await send('A/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' });
  assert.equal((await nextMessage('A/results')).outcome, 'accepted');
  await send('A/commands', { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' });
  assert.deepEqual(await nextMessage('A/results'), {
    source_topic: topic('A/commands'),
    status: 409,
    request_id: null,
    error: 'An operator lease is already active.',
  });
  assert.equal((await nextMessage('A/controller/command', (c) => c.phase === 'NS_YELLOW')).command_id, 'A/3');
});
