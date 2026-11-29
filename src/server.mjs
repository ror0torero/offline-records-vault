import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { openStore } from './store.mjs';
import { readDevice } from './authorization.mjs';
import { RequestError, isUuid, validateCursor, validateOperation } from './validation.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/domain.mjs', ['domain.mjs', 'text/javascript; charset=utf-8']],
  ['/sync.mjs', ['sync.mjs', 'text/javascript; charset=utf-8']],
  ['/device-store.mjs', ['device-store.mjs', 'text/javascript; charset=utf-8']],
  ['/sw.mjs', ['sw.mjs', 'text/javascript; charset=utf-8']],
]);

const MAX_BODY_BYTES = 64 * 1024;

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new RequestError(415, 'unsupported_content_type', 'Send application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) {
    throw new RequestError(413, 'payload_too_large', 'The operation exceeds the request size limit.');
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'invalid_json', 'Send a valid JSON document.');
  }
}

function setHeaders(response) {
  response.setHeader('X-Request-Id', randomUUID());
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy',
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
}

function localHost(host) {
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host ?? '');
}

export function createVaultServer(store, { log = console.info, findDevice } = {}) {
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    setHeaders(response);
    const method = request.method;
    let pathname = '/';
    try {
      if (!localHost(request.headers.host)) {
        throw new RequestError(403, 'invalid_host', 'Use localhost to access the demo.');
      }
      const origin = 'http://' + request.headers.host;
      if (request.headers.origin && request.headers.origin !== origin) {
        throw new RequestError(403, 'invalid_origin', 'Use the vault’s own origin.');
      }
      const url = new URL(request.url, origin);
      pathname = url.pathname;

      if (method === 'GET' && pathname === '/health') return json(response, 200, { status: 'ok' });
      if (method === 'GET' && pathname === '/ready') {
        await store.ready();
        return json(response, 200, { status: 'ready' });
      }
      const scopedStore = pathname.startsWith('/api/') && findDevice
        ? store.forAccount((await readDevice(request, response, findDevice)).accountId)
        : store;
      if (method === 'GET' && pathname === '/api/sync') {
        return json(response, 200, await scopedStore.pull(validateCursor(url.searchParams.get('after'))));
      }
      if (method === 'POST' && pathname === '/api/sync') {
        const operation = validateOperation(await readJson(request), request.headers['idempotency-key']);
        return json(response, 200, await scopedStore.write(operation));
      }
      const history = pathname.match(/^\/api\/records\/([0-9a-f-]{36})\/history$/);
      if (method === 'GET' && history && isUuid(history[1])) {
        return json(response, 200, await scopedStore.history(history[1]));
      }

      const asset = assets.get(pathname);
      if (method === 'GET' && asset) {
        if (findDevice) {
          if (pathname === '/') {
            response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            return response.end('Authenticated Records Vault API. See the README for device setup.\n');
          }
          return json(response, 404, { code: 'not_found', message: 'This path does not exist.' });
        }
        const content = await readFile(new URL('../public/' + asset[0], import.meta.url));
        response.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache' });
        return response.end(content);
      }
      return json(response, 404, { code: 'not_found', message: 'This path does not exist.' });
    } catch (error) {
      if (error instanceof RequestError) {
        return json(response, error.status, { code: error.code, message: error.message });
      }
      log(JSON.stringify({
        level: 'error', requestId: response.getHeader('X-Request-Id'), method,
        error: error.code ?? error.name,
      }));
      return json(response, 503, { code: 'temporarily_unavailable', message: 'The vault is temporarily unavailable.' });
    }
  });
}

if (import.meta.main) {
  const port = Number(process.env.VAULT_PORT ?? '4173');
  const databaseUrl = process.env.VAULT_DATABASE_URL;
  let store;
  if (databaseUrl) {
    const { openPostgresStore } = await import('./postgres-store.mjs');
    store = await openPostgresStore(databaseUrl);
    try {
      await store.ready();
    } catch (error) {
      await store.close();
      if (error.code === '42P01') throw new Error('Run npm run db:migrate before starting the PostgreSQL API.');
      throw error;
    }
  } else {
    const databasePath = resolve(process.env.VAULT_DATABASE ?? 'data/vault.sqlite');
    mkdirSync(dirname(databasePath), { recursive: true });
    store = openStore(databasePath, { seed: true });
  }
  const server = createVaultServer(store, { findDevice: store.findDevice });
  server.listen(port, '127.0.0.1', () => {
    console.info((databaseUrl ? 'Authenticated API' : 'Demo vault') + ' available at http://127.0.0.1:' + server.address().port);
  });
  const stop = () => server.close(async () => {
    try {
      await store.close();
    } catch {
      process.exitCode = 1;
    }
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
