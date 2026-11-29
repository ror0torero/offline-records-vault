import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeAttachment, flushAttachments } from '../public/attachments.mjs';
import { SyncError } from '../public/sync.mjs';
import { CHUNK_BYTES } from '../src/attachments.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore, seedRecordId } from '../src/store.mjs';

test('the browser upload client resumes after a committed chunk response is lost', async (t) => {
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const bytes = Buffer.alloc(CHUNK_BYTES * 2 + 8, 'a');
  const file = new File([bytes], 'resume.txt');
  const entry = { ...await describeAttachment(seedRecordId, file) };
  let pending = [entry];
  const queue = {
    list: async () => pending,
    remove: async (id) => { pending = pending.filter(({ meta }) => meta.id !== id); },
    markError: async () => assert.fail('Disconnected writes must remain retryable.'),
  };
  const requests = [];
  let disconnect = true;
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(path, options) {
    requests.push(path);
    const response = await fetch(origin + path, options);
    if (disconnect && path.endsWith('/chunks/0')) {
      disconnect = false;
      assert.equal(response.status, 200);
      await response.json();
      throw new TypeError('Connection lost after commit');
    }
    const data = await response.json();
    if (!response.ok) throw new SyncError(response.status, data.code, data.message);
    return data;
  }
  await assert.rejects(flushAttachments(queue, request, () => true), /Connection lost/);
  assert.equal(pending.length, 1);
  assert.deepEqual(store.attachments.list(seedRecordId), []);
  await flushAttachments(queue, request, () => true);
  assert.equal(pending.length, 0);
  assert.equal(requests.filter((path) => path.endsWith('/chunks/0')).length, 1);
  assert.equal(requests.filter((path) => path.endsWith('/chunks/1')).length, 1);
  assert.deepEqual(store.attachments.download(entry.meta.id).bytes, bytes);
});
