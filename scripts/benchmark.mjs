import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeAttachment, downloadAttachment, flushAttachments } from '../public/attachments.mjs';
import { fetchJson, historyHeaders } from '../public/sync.mjs';
import { credentialDigest } from '../src/authorization.mjs';
import { createPostgresStore, issueDevice, migrate, openPostgresPool } from '../src/postgres-store.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

function integer(value, fallback, max, min = 1) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error('Use an integer between ' + min + ' and ' + max);
  }
  return number;
}

const clients = integer(process.argv[2], 16, 64);
const rounds = integer(process.argv[3], 30, 100);
const uploads = integer(process.argv[4], 0, clients, 0);
const databaseUrl = process.env.VAULT_BENCH_DATABASE_URL;
const attachmentBytes = 640 * 1024;
let directory;
let database;
let store;
let server;
let pool;
let migrated = false;
let credential;
let origin;

function request(path, { headers, ...options } = {}) {
  return fetchJson(origin + path, {
    timeoutMs: 15_000,
    ...options,
    headers: { ...(credential ? { Authorization: 'Bearer ' + credential } : {}), ...headers },
  });
}

function write(operation, prefix) {
  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': operation.id, ...historyHeaders(prefix ?? {}) };
  return request('/api/sync', {
    method: 'POST',
    headers,
    body: JSON.stringify(operation),
  });
}

async function confirm(prefix, receipt) {
  for (;;) {
    const page = await request('/api/sync?after=' + prefix.cursor + '&digest=' + prefix.cursorDigest);
    const event = page.events.find(({ operationId }) => operationId === receipt.operationId);
    if (event) return { event, prefix: { cursor: page.cursor, cursorDigest: page.cursorDigest } };
    if (!page.more || page.cursor === prefix.cursor) throw new Error('Committed operation missing from change feed.');
    prefix = { cursor: page.cursor, cursorDigest: page.cursorDigest };
  }
}

function percentiles(samples) {
  const values = [...samples].sort((a, b) => a - b);
  const percentile = (p) => Number(values[Math.ceil(values.length * p) - 1].toFixed(2));
  return { p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99) };
}

async function verifyAttachment(recordId, index, prefix) {
  const bytes = Buffer.alloc(attachmentBytes, index);
  const file = new File([bytes], 'Synthetic proof ' + index + '.txt');
  const entry = await describeAttachment(recordId, file);
  let queued = [entry];
  const queue = {
    list: async () => queued,
    remove: async (id) => { queued = queued.filter(({ meta }) => meta.id !== id); },
    markError: async (_id, message) => { throw new Error(message); },
  };
  const send = (path, options = {}) => request(path, {
    ...options, headers: { ...options.headers, ...historyHeaders(prefix) },
  });
  const start = performance.now();
  await flushAttachments(queue, send, () => true);
  assert.deepEqual(queued, []);
  const downloaded = await downloadAttachment(request, entry.meta.id);
  assert.ok(Buffer.from(await downloaded.arrayBuffer()).equals(bytes), 'Attachment download differs from original bytes.');
  return performance.now() - start;
}

try {
  if (databaseUrl) {
    const url = new URL(databaseUrl);
    if (!['postgresql:', 'postgres:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || !url.pathname.slice(1) || url.search || url.hash) {
      throw new Error('Use a disposable localhost PostgreSQL database URL without query parameters.');
    }
    pool = await openPostgresPool(url.href);
    const { rows: [{ existing }] } = await pool.query("SELECT to_regnamespace('vault') AS existing");
    if (existing) throw new Error('The benchmark requires a disposable database without a vault schema.');
    migrated = await migrate(pool, 'up');
    assert.equal(migrated, true);
    store = createPostgresStore(pool);
    credential = 'rv1_' + randomBytes(32).toString('base64url');
    await issueDevice(pool, {
      accountId: randomUUID(), deviceId: randomUUID(), newAccount: true,
      label: 'Synthetic benchmark', digest: credentialDigest(credential),
    });
  } else {
    directory = await mkdtemp(join(tmpdir(), 'vault-benchmark-'));
    database = join(directory, 'bench.sqlite');
    store = openStore(database);
  }
  server = createVaultServer(store, { findDevice: store.findDevice });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  const devices = [];
  for (let i = 0; i < clients; i += 1) {
    const id = randomUUID();
    const recordId = randomUUID();
    await write({ id, recordId, kind: 'create', changes: {
      title: { observed: [], value: 'Synthetic warranty ' + (i + 1) },
      notes: { observed: [], value: '' },
      renewalDate: { observed: [], value: null },
    } });
    devices.push({ id, recordId });
  }
  const initial = await request('/api/sync?after=' + clients);
  const startPrefix = { cursor: initial.cursor, cursorDigest: initial.cursorDigest };
  const latencies = [];
  const attempts = [];
  const started = performance.now();
  const editors = devices.map(async (device) => {
    let prefix = startPrefix;
    for (let round = 0; round < rounds; round += 1) {
      const operation = { id: randomUUID(), recordId: device.recordId, kind: 'edit', changes: {
        notes: { observed: [device.id], value: 'Synthetic edit ' + round },
      } };
      const start = performance.now();
      const receipt = await write(operation, prefix);
      const confirmed = await confirm(prefix, receipt);
      const { event } = confirmed;
      assert.equal(event.sequence, receipt.sequence);
      assert.deepEqual(event.record.fields.notes, [{ id: operation.id, value: 'Synthetic edit ' + round }]);
      latencies.push(performance.now() - start);
      device.id = operation.id;
      prefix = confirmed.prefix;
      if (round === rounds - 1) attempts.push({ operation, receipt, prefix });
    }
  });
  const transfers = devices.slice(0, uploads).map(({ recordId }, index) => verifyAttachment(recordId, index, startPrefix));
  const results = await Promise.allSettled([...editors, ...transfers]);
  const elapsed = performance.now() - started;
  const errors = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
  if (errors.length) throw new AggregateError(errors, 'Benchmark did not complete.');
  const attachmentLatencies = results.slice(clients).map(({ value }) => value);
  for (const { operation, receipt, prefix } of attempts) assert.deepEqual(await write(operation, prefix), receipt);
  const expected = clients + clients * rounds;
  assert.equal((await request('/api/sync?after=' + expected)).events.length, 0);
  assert.equal((await request('/api/sync?after=' + (expected - 1))).events[0].sequence, expected);

  console.log(JSON.stringify({
    environment: { platform: platform(), arch: arch(), node: process.version, cpu: cpus()[0]?.model },
    backend: pool ? 'postgresql' : 'sqlite',
    clients,
    rounds,
    confirmedWrites: latencies.length,
    checkedReplays: attempts.length,
    writesPerSecond: Number((latencies.length * 1000 / elapsed).toFixed(1)),
    writeAndConfirmMilliseconds: percentiles(latencies),
    ...(uploads ? {
      verifiedAttachments: attachmentLatencies.length,
      bytesPerAttachment: attachmentBytes,
      uploadAndDownloadMilliseconds: percentiles(attachmentLatencies),
    } : {}),
    ...(database ? {
      sqliteBytes: (await stat(database)).size,
      walBytes: (await stat(database + '-wal')).size,
    } : {}),
  }, null, 2));
} finally {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  try {
    if (migrated) await migrate(pool, 'down');
  } finally {
    if (pool) await pool.end();
    else {
      store?.close();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
