import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CHUNK_BYTES } from '../src/attachments.mjs';
import { createVaultServer } from '../src/server.mjs';
import { copyVaultSnapshot } from '../src/sqlite-snapshot.mjs';
import { openStore, seedRecordId } from '../src/store.mjs';
import { privateFixture } from '../test-support/private-fixture.mjs';

function declaration(bytes, name = 'Résumé.txt') {
  return { id: randomUUID(), name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

const close = (server) => new Promise((resolve) => server.close(resolve));
const part = (bytes) => ({ method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes });
const jsonPost = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('attachments resume across a server restart and survive a verified backup restore', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'vault-files-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'live.sqlite');
  const restored = join(temp, 'restored.sqlite');
  const first = Buffer.alloc(CHUNK_BYTES, 'a');
  const tail = Buffer.from('remaining');
  const bytes = Buffer.concat([first, tail]);
  const file = declaration(bytes);

  let store = openStore(path, { seed: true });
  let server = createVaultServer(store);
  try {
    let origin = await listen(server);
    const record = '/api/records/' + seedRecordId + '/attachments';
    const upload = '/api/attachments/' + file.id;
    let response = await fetch(origin + record, jsonPost(file));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).received, 0);
    const [outOfOrder, incomplete] = await Promise.all([
      fetch(origin + upload + '/chunks/1', part(tail)), fetch(origin + upload + '/complete', { method: 'POST' }),
    ]);
    assert.equal(outOfOrder.status, 409);
    assert.equal(incomplete.status, 409);
    response = await fetch(origin + upload + '/chunks/0', part(first));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).received, CHUNK_BYTES);
    await close(server);
    store.close();

    store = openStore(path);
    server = createVaultServer(store);
    origin = await listen(server);
    response = await fetch(origin + record, jsonPost(file));
    assert.equal((await response.json()).received, CHUNK_BYTES);
    assert.equal((await fetch(origin + upload)).status, 404);
    assert.deepEqual(await (await fetch(origin + record)).json(), []);
    assert.equal((await fetch(origin + upload + '/chunks/0', part(first))).status, 200);
    assert.equal((await fetch(origin + upload + '/chunks/0', part(Buffer.alloc(CHUNK_BYTES, 'b')))).status, 409);
    assert.equal((await fetch(origin + upload + '/chunks/1', part(tail))).status, 200);
    for (let retry = 0; retry < 2; retry += 1) {
      response = await fetch(origin + upload + '/complete', { method: 'POST' });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).completed, true);
    }
    response = await fetch(origin + upload);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.match(response.headers.get('content-disposition'), /^attachment;.*filename\*=UTF-8''R%C3%A9sum%C3%A9.txt/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await (await fetch(origin + record)).json()).length, 1);

    await copyVaultSnapshot(path, restored);
    const recovery = openStore(restored);
    try {
      assert.deepEqual(recovery.attachments.download(file.id).bytes, bytes);
      assert.equal(recovery.attachments.list(seedRecordId)[0].sha256, file.sha256);
    } finally {
      recovery.close();
    }
  } finally {
    if (server.listening) await close(server);
    store.close();
  }
});

test('upload validation reserves capacity, verifies content, expires abandoned uploads and keeps published files', (t) => {
  const store = openStore(':memory:', { seed: true });
  try {
    const files = store.attachments;
    const bad = declaration(Buffer.from('X'));
    files.start(seedRecordId, bad);
    files.put(bad.id, 0, Buffer.from('Y'));
    assert.throws(() => files.finish(bad.id), { code: 'checksum_mismatch' });
    assert.deepEqual(files.list(seedRecordId), []);
    files.discard(bad.id);
    assert.throws(() => files.finish(bad.id), { code: 'attachment_not_found' });

    const file = declaration(Buffer.alloc(0));
    assert.equal(files.start(seedRecordId, file).received, 0);
    assert.equal(files.finish(file.id).completed, true);
    files.discard(file.id);
    assert.equal(files.list(seedRecordId).length, 1);
    assert.throws(() => files.start(seedRecordId, { ...file, name: 'Changed' }), { code: 'attachment_changed' });

    const large = { ...file, size: 8 * 1024 * 1024 };
    const abandoned = { ...large, id: randomUUID() };
    files.start(seedRecordId, abandoned);
    for (let i = 1; i < 8; i += 1) files.start(seedRecordId, { ...large, id: randomUUID() });
    assert.throws(() => files.start(seedRecordId, { ...large, id: randomUUID() }), { code: 'attachment_quota' });
    const later = Date.now() + 25 * 60 * 60 * 1000;
    t.mock.method(Date, 'now', () => later);
    assert.throws(() => files.finish(abandoned.id), { code: 'attachment_not_found' });
    assert.equal(files.start(seedRecordId, { ...large, id: randomUUID() }).received, 0);
    assert.equal(files.list(seedRecordId).length, 1);
  } finally {
    store.close();
  }
});

test('attachment HTTP routes isolate accounts and validate names, sizes, and chunk types', async (t) => {
  const fixture = privateFixture();
  const origin = await listen(fixture.server);
  t.after(async () => {
    await close(fixture.server);
    await fixture.close();
  });
  const a = fixture.newDevice();
  const b = fixture.newDevice();
  const headers = (device) => ({ Authorization: 'Bearer ' + device.credential });
  const op = { id: randomUUID(), recordId: randomUUID(), kind: 'create', changes: {
    title: { observed: [], value: 'Example' }, notes: { observed: [], value: '' }, renewalDate: { observed: [], value: null },
  } };
  const createRecord = jsonPost(op);
  createRecord.headers = { ...createRecord.headers, ...headers(a), 'Idempotency-Key': op.id };
  assert.equal((await fetch(origin + '/api/sync', createRecord)).status, 200);
  const record = origin + '/api/records/' + op.recordId + '/attachments';
  const file = declaration(Buffer.from('A'));
  const start = (device, descriptor) => {
    const options = jsonPost(descriptor);
    options.headers = { ...options.headers, ...headers(device) };
    return fetch(record, options);
  };
  assert.equal((await start(b, file)).status, 404);
  assert.equal((await start(a, { ...file, name: 'x\ny.txt' })).status, 400);
  assert.equal((await start(a, { ...file, size: 9 * 1024 * 1024 })).status, 400);
  assert.equal((await start(a, file)).status, 200);
  const base = origin + '/api/attachments/' + file.id;
  assert.equal((await fetch(base + '/chunks/0', { method: 'PUT', headers: headers(a), body: 'A' })).status, 415);
  const options = part(Buffer.from('A'));
  options.headers = { ...options.headers, ...headers(a) };
  assert.equal((await fetch(base + '/chunks/0', options)).status, 200);
  assert.equal((await fetch(base + '/complete', { method: 'POST', headers: headers(a) })).status, 200);
  assert.equal((await fetch(base, { headers: headers(b) })).status, 404);
  assert.deepEqual(await (await fetch(record, { headers: headers(b) })).json(), []);
  assert.equal((await fetch(base, { headers: headers(a) })).status, 200);
});
