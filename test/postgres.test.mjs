import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { credentialDigest } from '../src/authorization.mjs';
import { createPostgresStore, issueDevice, migrate, openPostgresPool, revokeDevice } from '../src/postgres-store.mjs';

const connectionString = process.env.VAULT_TEST_DATABASE_URL;

test('PostgreSQL commits cursors in order and isolates accounts, receipts, and device credentials', {
  skip: !connectionString && 'Set VAULT_TEST_DATABASE_URL to a disposable empty database.',
}, async (t) => {
  const pool = await openPostgresPool(connectionString);
  t.after(() => pool.end());
  const { rows: [{ existing }] } = await pool.query("SELECT to_regnamespace('vault') AS existing");
  assert.equal(existing, null, 'The integration test requires an empty database without a vault schema.');
  assert.equal(await migrate(pool, 'up'), true);
  assert.equal(await migrate(pool, 'up'), false);
  const store = createPostgresStore(pool);
  await store.ready();

  const accountA = randomUUID();
  const accountB = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  const digestA = credentialDigest(randomBytes(32));
  const digestB = credentialDigest(randomBytes(32));
  await issueDevice(pool, { accountId: accountA, deviceId: deviceA, newAccount: true, label: 'A', digest: digestA });
  await issueDevice(pool, { accountId: accountB, deviceId: deviceB, newAccount: true, label: 'B', digest: digestB });
  assert.deepEqual(await store.findDevice(digestA), { accountId: accountA, deviceId: deviceA });
  assert.deepEqual(await store.findDevice(digestB), { accountId: accountB, deviceId: deviceB });

  const a = store.forAccount(accountA);
  const b = store.forAccount(accountB);
  const create = {
    id: randomUUID(), recordId: randomUUID(), kind: 'create',
    changes: {
      title: { observed: [], value: 'A' }, notes: { observed: [], value: 'Original' },
      renewalDate: { observed: [], value: null },
    },
  };
  const first = await a.write(create);
  assert.equal(first.sequence, 1);
  assert.deepEqual(await b.pull(0), { events: [], cursor: 0, more: false });
  assert.deepEqual(await b.history(create.recordId), []);
  assert.equal((await b.write({
    ...create, changes: { ...create.changes, notes: { observed: [], value: 'Different account' } },
  })).sequence, 1);

  const makeEdit = (index) => ({
    id: randomUUID(), recordId: create.recordId, kind: 'edit',
    changes: { notes: { observed: [create.id], value: 'Concurrent note ' + index } },
  });
  const edits = Array.from({ length: 32 }, (_, index) => makeEdit(index));
  const writes = Promise.all(edits.map((edit) => a.write(edit)));
  let cursor = 1;
  const observed = [];
  const deadline = Date.now() + 8000;
  while (observed.length < edits.length && Date.now() < deadline) {
    const page = await a.pull(cursor);
    observed.push(...page.events.map(({ sequence }) => sequence));
    cursor = page.cursor;
  }
  const receipts = await writes;
  assert.deepEqual(observed, Array.from({ length: 32 }, (_, index) => index + 2));
  const snapshot = (await a.pull(32)).events[0].record;
  assert.equal(snapshot.fields.notes.length, 32);
  assert.deepEqual(await a.write(edits[0]), receipts[0]);
  await assert.rejects(a.write({
    ...edits[0], changes: { notes: { observed: [create.id], value: 'Different payload' } },
  }), { code: 'idempotency_conflict' });
  const invalid = makeEdit('invalid');
  invalid.changes.notes.observed = [randomUUID()];
  await assert.rejects(a.write(invalid), { code: 'unknown_version' });
  assert.deepEqual(await a.pull(33), { events: [], cursor: 33, more: false });
  await assert.rejects(b.pull(2), { code: 'cursor_ahead' });

  await pool.query("UPDATE vault.devices SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1", [deviceB]);
  assert.equal(await store.findDevice(digestB), null);
  assert.equal(await revokeDevice(pool, deviceA), true);
  assert.equal(await revokeDevice(pool, deviceA), false);
  assert.equal(await store.findDevice(digestA), null);

  assert.equal(await migrate(pool, 'down'), true);
  assert.equal(await migrate(pool, 'down'), false);
  assert.equal(await migrate(pool, 'up'), true);
  assert.equal(await migrate(pool, 'down'), true);
});
