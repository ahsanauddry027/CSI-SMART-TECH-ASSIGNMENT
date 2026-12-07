import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { InterlockService } from './application/interlock-service.js';
import { createHttpServer } from './transport/http.js';
import { startMqttTransport } from './transport/mqtt.js';

const CONTROLLER_CYCLE_MS = 100;
const env = process.env;
const config = {
  databaseFile: resolve(env.DB_PATH || 'data/interlock.sqlite'),
  http: { host: env.HOST || '127.0.0.1', port: Number(env.PORT ?? 3000) },
  mqtt:
    env.MQTT === 'off'
      ? null
      : { url: env.MQTT_URL, host: env.MQTT_HOST || '127.0.0.1', port: Number(env.MQTT_PORT ?? 1883) },
};

mkdirSync(dirname(config.databaseFile), { recursive: true });
const service = InterlockService.open({ filename: config.databaseFile });
service.start();

// The controller worker: deadlines, clearance timers and simulated replies. HTTP and MQTT
// handlers never wait on time themselves.
const worker = setInterval(() => {
  try {
    service.runControllerCycle();
  } catch (error) {
    // Fail fast: with persistence failing, the safe state is a stopped process that a
    // supervisor restarts. The restart then reconciles every junction with its controller.
    console.error('Controller worker stopped after a persistence failure.', error);
    process.exit(1);
  }
}, CONTROLLER_CYCLE_MS);

const httpServer = createHttpServer(service);
let mqttTransport = null;
httpServer.listen(config.http.port, config.http.host, async () => {
  const { address, port } = httpServer.address();
  console.log('Factory Interlock listening at http://' + address + ':' + port);
  if (!config.mqtt) return;
  try {
    mqttTransport = await startMqttTransport(service, config.mqtt);
    console.log('MQTT transport ready at ' + mqttTransport.url);
  } catch (error) {
    console.warn('MQTT transport unavailable (' + error.message + '). REST continues.');
  }
});

async function shutdown() {
  clearInterval(worker);
  await mqttTransport?.close().catch(() => {});
  httpServer.close(() => service.close());
  httpServer.closeIdleConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
