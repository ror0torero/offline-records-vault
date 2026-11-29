import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { openStore } from './store.mjs';
import { readDevice } from './authorization.mjs';
import { endBrowserSession, getBrowserSession, startBrowserSession } from './browser-session.mjs';
import { RequestError, isUuid, validateCursor, validateOperation } from './validation.mjs';
import { CHUNK_BYTES, validateAttachment } from './attachments.mjs';
import { createMetrics, requestOperation } from './metrics.mjs';
import { validateDigest } from './sync-digest.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/domain.mjs', ['domain.mjs', 'text/javascript; charset=utf-8']],
  ['/sync.mjs', ['sync.mjs', 'text/javascript; charset=utf-8']],
  ['/session.mjs', ['session.mjs', 'text/javascript; charset=utf-8']],
  ['/attachments.mjs', ['attachments.mjs', 'text/javascript; charset=utf-8']],
  ['/attachment-panel.mjs', ['attachment-panel.mjs', 'text/javascript; charset=utf-8']],
  ['/history.mjs', ['history.mjs', 'text/javascript; charset=utf-8']],
  ['/language.mjs', ['language.mjs', 'text/javascript; charset=utf-8']],
  ['/device-store.mjs', ['device-store.mjs', 'text/javascript; charset=utf-8']],
  ['/download.mjs', ['download.mjs', 'text/javascript; charset=utf-8']],
  ['/sw.mjs', ['sw.mjs', 'text/javascript; charset=utf-8']],
]);

const MAX_BODY_BYTES = 64 * 1024;

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function readBody(request, contentType, limit) {
  if (request.headers['content-type']?.split(';')[0].trim() !== contentType) {
    throw new RequestError(415, 'unsupported_content_type', 'Send ' + contentType + '.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  }
  if (size > limit) {
    throw new RequestError(413, 'payload_too_large', 'The operation exceeds the request size limit.');
  }
  return Buffer.concat(chunks);
}

async function readJson(request) {
  const body = await readBody(request, 'application/json', MAX_BODY_BYTES);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new RequestError(400, 'invalid_json', 'Send a valid JSON document.');
  }
}

function sendAttachment(response, { bytes, name }) {
  const escaped = encodeURIComponent(name).replace(/['()*]/g, (character) => '%' + character.charCodeAt(0).toString(16));
  response.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': "attachment; filename=\"download\"; filename*=UTF-8''" + escaped,
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
  });
  response.end(bytes);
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

function readPrefix(request) {
  const cursor = request.headers['x-vault-cursor'];
  const digest = request.headers['x-vault-digest'];
  if (cursor === undefined && digest === undefined) return undefined;
  if (typeof cursor !== 'string' || typeof digest !== 'string') {
    throw new RequestError(400, 'invalid_sync_prefix', 'Send the history cursor and digest together.');
  }
  return { cursor: validateCursor(cursor), digest: validateDigest(digest) };
}

export function createVaultServer(store, { log = console.info, findDevice } = {}) {
  const privateBrowser = Boolean(findDevice && store.findBrowserSession);
  const metrics = createMetrics();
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
      const operation = requestOperation(method, pathname);
      if (operation) {
        const start = performance.now();
        response.once('finish', () => metrics.observe(operation, response.statusCode, (performance.now() - start) / 1000));
      }

      if (method === 'GET' && pathname === '/health') return json(response, 200, { status: 'ok' });
      if (method === 'GET' && pathname === '/metrics') {
        response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
        return response.end(metrics.serialize());
      }
      if (method === 'GET' && pathname === '/ready') {
        await store.ready();
        return json(response, 200, { status: 'ready' });
      }
      if (privateBrowser && pathname === '/api/session') {
        if (method === 'GET') return json(response, 200, await getBrowserSession(store, request));
        if (method === 'POST') return json(response, 201, await startBrowserSession(store, request, response, origin, readJson));
        if (method === 'DELETE') {
          await endBrowserSession(store, request, response, origin);
          return json(response, 200, { status: 'signed_out' });
        }
      }
      const scopedStore = pathname.startsWith('/api/') && findDevice
        ? store.forAccount((privateBrowser && request.headers.authorization === undefined
          ? await getBrowserSession(store, request, { bound: true })
          : await readDevice(request, response, findDevice)).accountId)
        : store;
      if (method === 'GET' && pathname === '/api/sync') {
        return json(response, 200, await scopedStore.pull(validateCursor(url.searchParams.get('after')),
          validateDigest(url.searchParams.get('digest'))));
      }
      if (method === 'POST' && pathname === '/api/sync') {
        const operation = validateOperation(await readJson(request), request.headers['idempotency-key']);
        return json(response, 200, await scopedStore.write(operation, readPrefix(request)));
      }
      const history = pathname.match(/^\/api\/records\/([0-9a-f-]{36})\/history$/);
      if (method === 'GET' && history && isUuid(history[1])) {
        return json(response, 200, await scopedStore.history(history[1]));
      }

      const uploads = scopedStore.attachments;
      const recordAttachments = pathname.match(/^\/api\/records\/([0-9a-f-]{36})\/attachments$/);
      if (recordAttachments && isUuid(recordAttachments[1]) && uploads) {
        if (method === 'GET') return json(response, 200, await uploads.list(recordAttachments[1]));
        if (method === 'POST') {
          const file = validateAttachment(await readJson(request));
          return json(response, 200, await uploads.start(recordAttachments[1], file, readPrefix(request)));
        }
      }
      const attachmentRoute = pathname.match(/^\/api\/attachments\/([0-9a-f-]{36})(?:\/(complete|chunks\/([0-9]|[1-2][0-9]|3[01])))?$/);
      if (attachmentRoute && isUuid(attachmentRoute[1]) && uploads) {
        const [, id, action, index] = attachmentRoute;
        if (method === 'GET' && !action) return sendAttachment(response, await uploads.download(id));
        if (method === 'PUT' && index !== undefined) {
          const bytes = await readBody(request, 'application/octet-stream', CHUNK_BYTES);
          return json(response, 200, await uploads.put(id, Number(index), bytes, readPrefix(request)));
        }
        if (method === 'POST' && action === 'complete') return json(response, 200, await uploads.finish(id, readPrefix(request)));
        if (method === 'DELETE' && !action) {
          await uploads.discard(id, readPrefix(request));
          return json(response, 200, { status: 'discarded' });
        }
      }

      if (method === 'GET' && pathname === '/' && privateBrowser) {
        response.writeHead(302, { Location: '/private/', 'Cache-Control': 'no-store' });
        return response.end();
      }
      const privateAsset = privateBrowser && pathname.startsWith('/private/');
      const assetPath = privateAsset ? pathname.slice('/private'.length) : pathname;
      const asset = assets.get(assetPath);
      if (method === 'GET' && asset) {
        if (privateAsset && assetPath !== '/sw.mjs') {
          let content = await readFile(new URL('../public/' + asset[0], import.meta.url), 'utf8');
          if (assetPath === '/') {
            content = content.replace('name="vault-mode" content="demo"', 'name="vault-mode" content="private"')
              .replace('href="/styles.css"', 'href="/private/styles.css"')
              .replace('src="/app.mjs"', 'src="/private/app.mjs"');
          }
          response.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-store' });
          return response.end(content);
        }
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
  const bindHost = process.env.VAULT_BIND_HOST ?? '127.0.0.1';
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
  server.listen(port, bindHost, () => {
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
