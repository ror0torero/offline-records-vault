import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { distinctValues, projectRecords } from '../public/domain.mjs';
import { applyPage } from '../public/sync.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore, seedRecordId } from '../src/store.mjs';

function latest(store) {
  return store.pull(0).events.at(-1).record;
}

function edit(field, value, base, id = randomUUID()) {
  return {
    id,
    recordId: base.id,
    kind: 'edit',
    changes: { [field]: { observed: base.fields[field].map((entry) => entry.id), value } },
  };
}

test('same-field concurrent changes converge and preserve both values in either reconnect order', () => {
  const one = openStore(':memory:', { seed: true });
  const two = openStore(':memory:', { seed: true });
  try {
    const base = latest(one);
    const a = edit('notes', 'Keep the signed copy.', base);
    const b = edit('notes', 'Keep the scanned copy.', base);
    one.write(a);
    one.write(b);
    two.write(b);
    two.write(a);
    assert.deepEqual(latest(one), latest(two));
    assert.deepEqual(new Set(distinctValues(latest(one), 'notes')),
      new Set(['Keep the signed copy.', 'Keep the scanned copy.']));
    const resolution = edit('notes', 'Keep the signed copy.', latest(one));
    one.write(resolution);
    assert.deepEqual(distinctValues(latest(one), 'notes'), ['Keep the signed copy.']);
    assert.equal(one.history(base.id).length, 4);
    assert.equal(one.history(base.id)[1].record.fields.notes.length, 2);
  } finally {
    one.close();
    two.close();
  }
});

test('independent edits merge and edits made successively offline supersede their predecessor', () => {
  const store = openStore(':memory:', { seed: true });
  try {
    const base = latest(store);
    const title = edit('title', 'Laptop warranty', base);
    const notes = edit('notes', 'Paper copy in the desk.', base);
    const queued = projectRecords({
      records: { [base.id]: base },
      pending: [{ operation: title }],
    })[0];
    const rename = edit('title', 'Laptop warranty and invoice', queued);
    store.write(title);
    store.write(notes);
    store.write(rename);
    const record = latest(store);
    assert.deepEqual(distinctValues(record, 'title'), ['Laptop warranty and invoice']);
    assert.deepEqual(distinctValues(record, 'notes'), ['Paper copy in the desk.']);
  } finally {
    store.close();
  }
});

test('a resolution only supersedes versions it observed', () => {
  const store = openStore(':memory:', { seed: true });
  try {
    const base = latest(store);
    store.write(edit('notes', 'A', base));
    store.write(edit('notes', 'B', base));
    const resolve = edit('notes', 'A + B', latest(store));
    store.write(edit('notes', 'C', base));
    store.write(resolve);
    assert.deepEqual(new Set(distinctValues(latest(store), 'notes')), new Set(['A + B', 'C']));
  } finally {
    store.close();
  }
});

test('committed state and receipts survive restart, and altered key replays leave state intact', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'records-vault-test-'));
  const path = join(folder, 'vault.sqlite');
  let store = openStore(path, { seed: true });
  try {
    const operation = edit('notes', 'Persist this edit.', latest(store));
    const receipt = store.write(operation);
    store.close();
    store = openStore(path, { seed: true });
    assert.deepEqual(store.write(operation), receipt);
    operation.changes.notes.value = 'Different request.';
    assert.throws(() => store.write(operation), { code: 'idempotency_conflict' });
    assert.equal(store.pull(0).events.length, 2);
    assert.deepEqual(distinctValues(latest(store), 'notes'), ['Persist this edit.']);
  } finally {
    store.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('an unknown or cross-field version rolls back the whole multi-field edit', () => {
  const store = openStore(':memory:', { seed: true });
  try {
    const base = latest(store);
    const title = edit('title', 'A title edit', base);
    store.write(title);
    const invalid = edit('title', 'Another title edit', latest(store));
    invalid.changes.notes = { observed: [title.id], value: 'Invalid ancestry' };
    assert.throws(() => store.write(invalid), { code: 'unknown_version' });
    assert.equal(store.pull(0).events.length, 2);
    assert.deepEqual(distinctValues(latest(store), 'title'), ['A title edit']);
  } finally {
    store.close();
  }
});

test('a paginated change feed maintains order and refuses a cursor ahead of the server', () => {
  const store = openStore(':memory:', { seed: true });
  try {
    const base = latest(store);
    for (let index = 0; index < 101; index += 1) {
      store.write(edit('notes', String(index), base));
    }
    const first = store.pull(0);
    const second = store.pull(first.cursor);
    assert.equal(first.events.length, 100);
    assert.equal(first.more, true);
    assert.deepEqual(second.events.map(({ sequence }) => sequence), [101, 102]);
    assert.equal(second.more, false);
    assert.throws(() => store.pull(second.cursor + 1), { code: 'cursor_ahead' });
  } finally {
    store.close();
  }
});

test('overlapping pull responses never rewind the device or remove an unsynced edit', () => {
  const store = openStore(':memory:', { seed: true });
  try {
    const first = latest(store);
    const initial = store.pull(0);
    const sent = edit('title', 'Laptop', first);
    const unsent = edit('notes', 'Keep local', first);
    store.write(sent);
    const state = { cursor: 0, records: {}, pending: [{ operation: sent }, { operation: unsent }] };
    applyPage(state, store.pull(0));
    applyPage(state, initial);
    assert.equal(state.cursor, 2);
    assert.deepEqual(state.pending, [{ operation: unsent }]);
    assert.deepEqual(distinctValues(projectRecords(state)[0], 'title'), ['Laptop']);
    assert.deepEqual(distinctValues(projectRecords(state)[0], 'notes'), ['Keep local']);
  } finally {
    store.close();
  }
});

test('HTTP requests validate inputs, reject foreign origins and replay commits safely', async (t) => {
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store, { log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const operation = edit('notes', 'Offline edit', latest(store));
  const send = (payload, extra = {}) => fetch(baseUrl + '/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': operation.id, ...extra },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  assert.equal((await send(operation, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await send(operation, { 'Idempotency-Key': randomUUID() })).status, 400);
  assert.equal((await send('{')).status, 400);
  assert.equal((await send('x'.repeat(70_000))).status, 413);
  assert.equal((await send({ ...operation, changes: { contrived: {} } })).status, 400);
  assert.equal((await send({
    ...operation,
    changes: { renewalDate: { observed: [latest(store).fields.renewalDate[0].id], value: '2027-02-30' } },
  })).status, 400);
  const first = await send(operation);
  assert.equal(first.status, 200);
  assert.ok(first.headers.get('X-Request-Id'));
  assert.deepEqual(await (await send(operation)).json(), await first.json());
  assert.equal((await send({ ...operation, changes: { notes: { ...operation.changes.notes, value: 'Wrong retry' } } })).status, 409);
  const feed = await (await fetch(baseUrl + '/api/sync?after=1')).json();
  assert.equal(feed.events.length, 1);
  assert.equal(feed.events[0].operationId, operation.id);
  const history = await (await fetch(baseUrl + '/api/records/' + seedRecordId + '/history')).json();
  assert.equal(history.length, 2);
  assert.deepEqual(await (await fetch(baseUrl + '/ready')).json(), { status: 'ready' });
  for (const asset of ['/', '/styles.css', '/app.mjs', '/sw.mjs']) {
    assert.equal((await fetch(baseUrl + asset)).status, 200);
  }
});
