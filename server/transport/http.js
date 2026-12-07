import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, resolve } from 'node:path';
import { ServiceError } from '../errors.js';
import {
  parseControllerReply,
  parseHistoryFilters,
  parseJsonText,
  parseJunction,
  parseOperatorCommand,
  parseSimulatorConfig,
  parseTelemetryEvent,
} from './validation.js';

const CONSOLE_BUILD = fileURLToPath(new URL('../../dist/', import.meta.url));
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
};
const MAX_BODY_BYTES = 16 * 1024;
const JUNCTION = '([A-Za-z0-9_.-]+)';

const ok = (body) => ({ status: 200, body });

/**
 * REST transport. Handlers validate input and call the service; none of them waits on a
 * timer. Clearance timing runs in the controller worker, so a request never sleeps.
 */
export function createHttpServer(service) {
  const routes = [
    route('GET', '/api/junctions', () => ok(service.listJunctions())),
    route('POST', '/api/junctions', async ({ body }) => ({
      status: 201,
      body: service.createJunction(parseJunction(await body())),
    })),
    route('GET', `/api/junctions/${JUNCTION}`, ({ params: [id] }) => ok(service.getSnapshot(id))),
    route('GET', `/api/junctions/${JUNCTION}/history`, ({ params: [id], url }) =>
      ok(service.history(id, parseHistoryFilters(url.searchParams))),
    ),
    route('POST', `/api/junctions/${JUNCTION}/commands`, async ({ params: [id], body }) =>
      service.handleOperatorCommand(id, parseOperatorCommand(await body())),
    ),
    route('POST', `/api/junctions/${JUNCTION}/controller-config`, async ({ params: [id], body }) =>
      service.configureSimulator(id, parseSimulatorConfig(await body())),
    ),
    route('POST', '/api/telemetry/events', async ({ body }) =>
      service.ingestTelemetry(parseTelemetryEvent(await body())),
    ),
    route('POST', '/api/controller/ack', async ({ body }) =>
      service.handleControllerReply(parseControllerReply(await body())),
    ),
  ];

  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const { status, body } = await dispatch(routes, request, url);
        sendJson(response, status, body);
      } else {
        await serveConsole(request, response, url.pathname);
      }
    } catch (error) {
      if (!(error instanceof ServiceError)) console.error(error);
      const status = error instanceof ServiceError ? error.status : 500;
      const message = error instanceof ServiceError ? error.message : 'Internal server error.';
      sendJson(response, status, { error: message });
    }
  });
}

function route(method, path, handle) {
  return { method, pattern: new RegExp('^' + path + '$'), handle };
}

/** 404 when no route has the path; 405 when one has the path but not the method. */
async function dispatch(routes, request, url) {
  let pathMatched = false;
  for (const { method, pattern, handle } of routes) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    pathMatched = true;
    if (method !== request.method) continue;
    return handle({ params: match.slice(1), url, body: () => readJson(request) });
  }
  throw pathMatched
    ? new ServiceError(405, 'Unsupported method.')
    : new ServiceError(404, 'Unknown endpoint.');
}

async function readJson(request) {
  const mediaType = request.headers['content-type']?.split(';')[0].trim();
  if (mediaType !== 'application/json') throw new ServiceError(415, 'Use application/json.');
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ServiceError(413, 'Payload exceeds 16 KiB.');
    chunks.push(chunk);
  }
  return parseJsonText(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

/** Serves the built console: index.html and hashed assets only, so no path can escape dist/. */
async function serveConsole(request, response, path) {
  if (request.method !== 'GET') throw new ServiceError(405, 'Unsupported method.');
  if (path === '/favicon.ico') {
    response.writeHead(204);
    response.end();
    return;
  }
  const file =
    path === '/' ? 'index.html' : /^\/assets\/[A-Za-z0-9_.-]+\.(js|css)$/.test(path) ? path.slice(1) : null;
  if (!file) throw new ServiceError(404, 'Page not found.');
  const bytes = await readFile(resolve(CONSOLE_BUILD, file)).catch(() => {
    throw new ServiceError(404, 'Console build missing. Run npm run build.');
  });
  response.writeHead(200, {
    'Content-Type': CONTENT_TYPES[extname(file)],
    'Cache-Control': file === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  response.end(bytes);
}
