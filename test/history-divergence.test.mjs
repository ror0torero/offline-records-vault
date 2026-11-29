import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { applyPage, SyncError, synchronize } from '../public/sync.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore, seedRecordId } from '../src/store.mjs';

test('equal cursors and identical last operations cannot hide divergent earlier history', async (t) => {
  const original = openStore(':memory:', { seed: true });
  const restored = openStore(':memory:', { seed: true });
  const server = createVaultServer(restored);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    original.close();
    restored.close();
  });
  const observed = original.pull(0).events[0].record.fields.notes[0].id;
  for (const [store, note] of [[original, 'Before failure'], [restored, 'After restoring']]) {
    store.write({ id: randomUUID(), recordId: seedRecordId, kind: 'edit',
      changes: { notes: { observed: [observed], value: note } } });
  }
  const last = {
    id: randomUUID(), recordId: randomUUID(), kind: 'create',
    changes: {
      title: { observed: [], value: 'Same on both' }, notes: { observed: [], value: '' },
      renewalDate: { observed: [], value: null },
    },
  };
  original.write(last);
  restored.write(last);
  const originalFeed = original.pull(0);
  const restoredFeed = restored.pull(0);
  assert.equal(originalFeed.cursor, restoredFeed.cursor);
  assert.equal(originalFeed.events.at(-1).operationId, restoredFeed.events.at(-1).operationId);
  assert.notEqual(originalFeed.cursorDigest, restoredFeed.cursorDigest);

  const state = applyPage({ records: {}, pending: [], cursor: 0 }, originalFeed);
  const queued = { id: randomUUID(), recordId: last.recordId, kind: 'edit',
    changes: { notes: { observed: [last.id], value: 'Preserve this offline edit' } } };
  state.pending.push({ operation: queued });
  const expected = structuredClone(state);
  const device = { read: async () => state, update: async () => assert.fail('Divergence must block local rewrites.') };
  const origin = 'http://127.0.0.1:' + server.address().port;
  const calls = [];
  async function request(path, options) {
    calls.push([path, options]);
    const response = await fetch(origin + path, options);
    const data = await response.json();
    if (!response.ok) throw new SyncError(response.status, data.code, data.message);
    return data;
  }
  await assert.rejects(synchronize(device, { request }), { code: 'history_diverged' });
  assert.deepEqual(state, expected);
  assert.equal(calls.length, 1);

  const bytes = Buffer.from('Keep queued file bytes on the device.');
  const file = { id: randomUUID(), name: 'proof.txt', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const collection = '/api/records/' + seedRecordId + '/attachments';
  const upload = '/api/attachments/' + file.id;
  const prefix = { 'X-Vault-Cursor': String(originalFeed.cursor), 'X-Vault-Digest': originalFeed.cursorDigest };
  const commonPrefix = { 'X-Vault-Cursor': '1', 'X-Vault-Digest': originalFeed.events[0].digest };
  const declare = (history) => request(collection, {
    method: 'POST', headers: { ...history, 'Content-Type': 'application/json' }, body: JSON.stringify(file),
  });
  const sendChunk = (history) => request(upload + '/chunks/0', {
    method: 'PUT', headers: { ...history, 'Content-Type': 'application/octet-stream' }, body: bytes,
  });
  await assert.rejects(declare({ 'X-Vault-Cursor': '1' }), { status: 400, code: 'invalid_sync_prefix' });
  await assert.rejects(declare(prefix), { status: 409, code: 'history_diverged' });
  assert.equal((await declare(commonPrefix)).received, 0);
  await assert.rejects(sendChunk(prefix), { status: 409, code: 'history_diverged' });
  assert.equal((await declare(commonPrefix)).received, 0);
  await sendChunk(commonPrefix);
  await assert.rejects(request(upload + '/complete', {
    method: 'POST', headers: { ...prefix, 'X-Vault-Cursor': '4' },
  }), { status: 409, code: 'cursor_ahead' });
  await assert.rejects(request(upload, { method: 'DELETE', headers: prefix }), { status: 409, code: 'history_diverged' });
  assert.equal((await declare(commonPrefix)).received, bytes.length);
  assert.deepEqual(await request(collection), []);
  assert.equal((await request(upload + '/complete', { method: 'POST', headers: commonPrefix })).completed, true);

  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': queued.id, 'X-Vault-Cursor': '3',
    'X-Vault-Digest': originalFeed.cursorDigest };
  const post = () => fetch(origin + '/api/sync', { method: 'POST', headers, body: JSON.stringify(queued) });
  assert.equal((await (await post()).json()).code, 'history_diverged');
  assert.equal(restored.pull(3).events.length, 0);
  headers['X-Vault-Digest'] = restoredFeed.cursorDigest;
  assert.equal((await post()).status, 200);
  assert.equal(restored.pull(3, restoredFeed.cursorDigest).events.length, 1);
});

test('opening a legacy SQLite database backfills its existing history digests', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'vault-digests-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'legacy.sqlite');
  const original = openStore(path, { seed: true });
  const legacy = original.pull(0);
  original.close();
  const raw = new DatabaseSync(path);
  raw.exec('DROP TABLE change_digests');
  raw.close();
  const migrated = openStore(path, { seed: true });
  try {
    assert.deepEqual(migrated.pull(0), legacy);
    assert.equal(migrated.pull(legacy.cursor, legacy.cursorDigest).cursorDigest, legacy.cursorDigest);
  } finally {
    migrated.close();
  }
});
