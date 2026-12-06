import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname } from 'node:path';
import { snapshot } from './domain.js';
import { Problem } from './store.js';
import * as check from './validation.js';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

async function jsonBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json')
    throw new Problem(415, 'Use application/json.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw new Problem(413, 'Payload exceeds 16 KiB.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Problem(400, 'Malformed JSON.');
  }
}

function json(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

export function httpServer(store) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const post = req.method === 'POST';
      const get = req.method === 'GET';
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (path.startsWith('/api/')) {
        let result;
        let status = 200;
        if (get && path === '/api/junctions') result = store.list();
        else if (post && path === '/api/junctions') {
          const j = check.junction(await jsonBody(req));
          result = store.create(j.id, j.name);
          status = 201;
        } else if (post && path === '/api/telemetry/events') {
          result = store.ingest(check.event(await jsonBody(req)));
        } else if (post && path === '/api/controller/ack') {
          result = store.feedback(check.reply(await jsonBody(req)));
        } else {
          const match =
            /^\/api\/junctions\/([A-Za-z0-9_.-]+)(?:\/(history|commands|controller-config))?$/.exec(
              path,
            );
          if (!match) throw new Problem(404, 'Unknown endpoint.');
          const [, id, action] = match;
          if (get && !action) result = snapshot(store.read(id));
          else if (get && action === 'history')
            result = store.history(id, check.filters(url.searchParams));
          else if (post && action === 'commands') {
            const c = check.command(await jsonBody(req));
            result = store.change(id, (_, d) => d.operator(c));
          } else if (post && action === 'controller-config') {
            const enabled = check.controllerConfig(await jsonBody(req));
            result = store.change(id, (s, d) => {
              s.auto_ack = enabled;
              d.log('SIMULATOR_CONFIGURED', { auto_ack: enabled });
              return { auto_ack: enabled };
            });
          } else throw new Problem(405, 'Unsupported method.');
        }
        json(res, result.status ?? status, result);
        return;
      }
      if (!get) throw new Problem(405, 'Unsupported method.');
      if (path === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      const file =
        path === '/'
          ? 'index.html'
          : /^\/assets\/[A-Za-z0-9_.-]+\.(js|css)$/.test(path)
            ? path.slice(1)
            : null;
      if (!file) throw new Problem(404, 'Page not found.');
      const bytes = await readFile(resolve(root, file)).catch(() => {
        throw new Problem(404, 'Console build missing. Run npm run build.');
      });
      res.writeHead(200, {
        'Content-Type': mime[extname(file)],
        'Cache-Control': file === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      });
      res.end(bytes);
    } catch (e) {
      if (!e.status) console.error(e);
      json(res, e.status ?? 500, { error: e.status ? e.message : 'Internal server error.' });
    }
  });
}
