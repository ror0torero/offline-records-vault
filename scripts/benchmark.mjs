import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVaultServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

function integer(value, fallback, max) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error('Use an integer between 1 and ' + max);
  return number;
}

const clients = integer(process.argv[2], 16, 64);
const rounds = integer(process.argv[3], 30, 100);
const directory = await mkdtemp(join(tmpdir(), 'vault-benchmark-'));
const database = join(directory, 'bench.sqlite');
const store = openStore(database);
const server = createVaultServer(store);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;

async function request(path, options) {
  const response = await fetch(origin + path, { ...options, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('Benchmark request failed with status ' + response.status);
  return response.json();
}

function write(operation, prefix) {
  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': operation.id };
  if (prefix) {
    headers['X-Vault-Cursor'] = String(prefix.cursor);
    headers['X-Vault-Digest'] = prefix.cursorDigest;
  }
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

try {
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
  const latencies = [];
  const attempts = [];
  const started = performance.now();
  await Promise.all(devices.map(async (device) => {
    let prefix = { cursor: initial.cursor, cursorDigest: initial.cursorDigest };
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
  }));
  const elapsed = performance.now() - started;
  for (const { operation, receipt, prefix } of attempts) assert.deepEqual(await write(operation, prefix), receipt);
  const expected = clients + clients * rounds;
  assert.equal(store.pull(expected).events.length, 0);
  assert.equal(store.pull(expected - 1).events[0].sequence, expected);

  console.log(JSON.stringify({
    environment: { platform: platform(), arch: arch(), node: process.version, cpu: cpus()[0]?.model },
    clients,
    rounds,
    confirmedWrites: latencies.length,
    checkedReplays: attempts.length,
    writesPerSecond: Number((latencies.length * 1000 / elapsed).toFixed(1)),
    writeAndConfirmMilliseconds: percentiles(latencies),
    sqliteBytes: (await stat(database)).size,
    walBytes: (await stat(database + '-wal')).size,
  }, null, 2));
} finally {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  await rm(directory, { recursive: true, force: true });
}
