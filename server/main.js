import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Store } from './store.js';
import { httpServer } from './http.js';

const filename = resolve(process.env.DB_PATH || 'data/interlock.sqlite');
mkdirSync(dirname(filename), { recursive: true });
const store = new Store(filename);
store.boot();
const server = httpServer(store);
const timer = setInterval(() => {
  try {
    store.tick();
  } catch (error) {
    console.error('Controller worker stopped after a persistence failure.', error);
    process.exit(1);
  }
}, 100);
server.listen(Number(process.env.PORT ?? 3000), process.env.HOST || '127.0.0.1', () => {
  const { address, port } = server.address();
  console.log('Factory Interlock listening at http://' + address + ':' + port);
});
function shutdown() {
  clearInterval(timer);
  server.close(() => store.db.close());
  server.closeIdleConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
