import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { credentialDigest } from '../src/authorization.mjs';
import { emptyDigest, nextDigest } from '../src/sync-digest.mjs';
import { createPostgresStore, grantRuntimeRole, issueDevice, migrate, openPostgresPool, revokeDevice } from '../src/postgres-store.mjs';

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
  const tokenA = credentialDigest(randomBytes(32));
  const tokenB = credentialDigest(randomBytes(32));
  const browserA = await store.startBrowserSession({ id: randomUUID(), digest: tokenA, deviceDigest: digestA,
    previousDigest: null, duration: 3600 });
  assert.deepEqual(await store.findBrowserSession(tokenA), browserA);
  assert.equal(browserA.deviceId, deviceA);
  const browserB = await store.startBrowserSession({ id: randomUUID(), digest: tokenB, deviceDigest: digestB,
    previousDigest: tokenA, duration: 3600 });
  assert.equal(browserB.accountId, accountB);
  assert.equal(await store.findBrowserSession(tokenA), null);
  assert.deepEqual(await store.findBrowserSession(tokenB), browserB);
  await store.endBrowserSession(tokenB);
  assert.equal(await store.findBrowserSession(tokenB), null);
  const resumedA = await store.startBrowserSession({ id: randomUUID(), digest: tokenA, deviceDigest: digestA,
    previousDigest: null, duration: 3600 });
  assert.equal(resumedA.accountId, accountA);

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
  assert.deepEqual(await b.pull(0), { events: [], cursor: 0, cursorDigest: emptyDigest, more: false });
  assert.deepEqual(await b.history(create.recordId), []);
  assert.equal((await b.write({
    ...create, changes: { ...create.changes, notes: { observed: [], value: 'Different account' } },
  })).sequence, 1);
  const bytes = Buffer.from('PostgreSQL resume');
  const file = { id: randomUUID(), name: 'resume.txt', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  const valid = { cursor: 1, digest: (await a.pull(0)).cursorDigest };
  const divergent = { cursor: 1, digest: (await b.pull(0)).cursorDigest };
  await assert.rejects(a.attachments.start(create.recordId, file, divergent), { code: 'history_diverged' });
  assert.equal((await a.attachments.start(create.recordId, file, valid)).received, 0);
  await assert.rejects(a.attachments.put(file.id, 0, bytes, divergent), { code: 'history_diverged' });
  assert.equal((await a.attachments.start(create.recordId, file, valid)).received, 0);
  await a.attachments.put(file.id, 0, bytes, valid);
  await assert.rejects(a.attachments.discard(file.id, divergent), { code: 'history_diverged' });
  assert.equal((await a.attachments.start(create.recordId, file, valid)).received, bytes.length);
  await assert.rejects(a.attachments.finish(file.id, { ...valid, cursor: 2 }), { code: 'cursor_ahead' });
  assert.deepEqual(await a.attachments.list(create.recordId), []);
  assert.equal((await a.attachments.finish(file.id, valid)).completed, true);
  assert.deepEqual((await a.attachments.download(file.id)).bytes, bytes);
  assert.deepEqual(await b.attachments.list(create.recordId), []);
  await assert.rejects(b.attachments.download(file.id), { code: 'attachment_not_found' });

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
  assert.deepEqual(await a.pull(33), { events: [], cursor: 33, cursorDigest: (await a.pull(32)).cursorDigest, more: false });
  await assert.rejects(a.pull(33, emptyDigest), { code: 'history_diverged' });
  await assert.rejects(a.write(makeEdit('mismatch'), { cursor: 33, digest: emptyDigest }), { code: 'history_diverged' });
  await assert.rejects(b.pull(2), { code: 'cursor_ahead' });

  await pool.query("UPDATE vault.devices SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1", [deviceB]);
  assert.equal(await store.findDevice(digestB), null);
  assert.equal(await revokeDevice(pool, deviceA), true);
  assert.equal(await revokeDevice(pool, deviceA), false);
  assert.equal(await store.findDevice(digestA), null);
  assert.equal(await store.findBrowserSession(tokenA), null);

  assert.equal(await migrate(pool, 'down'), true);
  assert.equal(await migrate(pool, 'down'), false);
  assert.equal(await migrate(pool, 'up'), true);
  assert.equal(await migrate(pool, 'down'), true);
});

test('migration upgrades the previous PostgreSQL schema without changing existing accounts', {
  skip: !connectionString && 'Set VAULT_TEST_DATABASE_URL to a disposable empty database.',
}, async (t) => {
  const { readFile } = await import('node:fs/promises');
  const pool = await openPostgresPool(connectionString);
  t.after(() => pool.end());
  const { rows: [{ existing }] } = await pool.query("SELECT to_regnamespace('vault') AS existing");
  assert.equal(existing, null, 'The upgrade test requires an empty database.');
  const original = await readFile(new URL('../db/001_initial.up.sql', import.meta.url), 'utf8');
  await pool.query(original);
  const accountId = randomUUID();
  const recordId = randomUUID();
  const operationId = randomUUID();
  const fingerprint = createHash('sha256').update('legacy operation').digest('hex');
  await pool.query('INSERT INTO vault.accounts (id) VALUES ($1)', [accountId]);
  await pool.query("INSERT INTO vault.records (account_id, id, snapshot) VALUES ($1, $2, '{}')", [accountId, recordId]);
  await pool.query(`INSERT INTO vault.changes (account_id, seq, operation_id, record_id, fingerprint, operation, snapshot)
    VALUES ($1, 1, $2, $3, $4, '{}', '{}')`, [accountId, operationId, recordId, fingerprint]);
  await pool.query('UPDATE vault.accounts SET head = 1 WHERE id = $1', [accountId]);
  const store = createPostgresStore(pool);
  await assert.rejects(store.ready(), { code: '42P01' });
  assert.equal(await migrate(pool, 'up'), true);
  await store.ready();
  const feed = await store.forAccount(accountId).pull(0);
  assert.equal(feed.events[0].operationId, operationId);
  assert.equal(feed.cursorDigest, nextDigest(emptyDigest, fingerprint));
  assert.equal(await migrate(pool, 'down'), true);
});

test('the dedicated PostgreSQL runtime login can sync and upload without administrator privileges', {
  skip: !connectionString && 'Set VAULT_TEST_DATABASE_URL to a disposable empty database.',
}, async () => {
  const admin = await openPostgresPool(connectionString);
  const name = 'vault_runtime_' + randomBytes(6).toString('hex');
  const secret = randomBytes(32).toString('hex');
  let roleCreated = false;
  let migrated = false;
  let runtimePool;
  try {
    const { rows: [{ existing, login }] } = await admin.query(
      "SELECT to_regnamespace('vault') AS existing, current_user AS login",
    );
    assert.equal(existing, null, 'Use an empty database for the privilege test.');
    migrated = await migrate(admin, 'up');
    assert.equal(migrated, true);
    if (/^[a-z_][a-z0-9_]{0,62}$/.test(login)) {
      await assert.rejects(grantRuntimeRole(admin, login), /dedicated login role/);
    }
    // The name and password are fresh hexadecimal values generated for this disposable test cluster.
    await admin.query('CREATE ROLE "' + name + '" LOGIN PASSWORD \'' + secret + '\'');
    roleCreated = true;
    await grantRuntimeRole(admin, name);
    await grantRuntimeRole(admin, name);

    const accountId = randomUUID();
    const deviceId = randomUUID();
    const tokenDigest = credentialDigest(randomBytes(32));
    await issueDevice(admin, { accountId, deviceId, newAccount: true, label: 'Runtime test', digest: tokenDigest });
    const runtimeUrl = new URL(connectionString);
    runtimeUrl.username = name;
    runtimeUrl.password = secret;
    runtimePool = await openPostgresPool(runtimeUrl.href);
    const store = createPostgresStore(runtimePool);
    await store.ready();
    assert.deepEqual(await store.findDevice(tokenDigest), { accountId, deviceId });

    const sessionDigest = credentialDigest(randomBytes(32));
    const session = await store.startBrowserSession({ id: randomUUID(), digest: sessionDigest,
      deviceDigest: tokenDigest, previousDigest: null, duration: 3600 });
    assert.equal(session.accountId, accountId);
    await store.endBrowserSession(sessionDigest);
    assert.equal(await store.findBrowserSession(sessionDigest), null);

    const vault = store.forAccount(accountId);
    const operation = {
      id: randomUUID(), recordId: randomUUID(), kind: 'create',
      changes: {
        title: { observed: [], value: 'Runtime test' }, notes: { observed: [], value: '' },
        renewalDate: { observed: [], value: null },
      },
    };
    const receipt = await vault.write(operation);
    assert.equal(receipt.sequence, 1);
    const feed = await vault.pull(0);
    assert.equal(feed.events[0].operationId, operation.id);
    assert.equal((await vault.history(operation.recordId)).length, 1);
    const content = Buffer.from('Synthetic attachment');
    const file = { id: randomUUID(), name: 'Test.txt', size: content.length,
      sha256: createHash('sha256').update(content).digest('hex') };
    const prefix = { cursor: feed.cursor, digest: feed.cursorDigest };
    await vault.attachments.start(operation.recordId, file, prefix);
    await vault.attachments.put(file.id, 0, content, prefix);
    await vault.attachments.finish(file.id, prefix);
    assert.deepEqual((await vault.attachments.download(file.id)).bytes, content);
    const abandoned = { ...file, id: randomUUID() };
    await vault.attachments.start(operation.recordId, abandoned);
    await vault.attachments.put(abandoned.id, 0, content);
    await vault.attachments.discard(abandoned.id);
    await assert.rejects(vault.attachments.finish(abandoned.id), { code: 'attachment_not_found' });

    await assert.rejects(runtimePool.query('UPDATE vault.devices SET revoked_at = now() WHERE id = $1', [deviceId]),
      { code: '42501' });
    await assert.rejects(runtimePool.query('DELETE FROM vault.changes WHERE account_id = $1', [accountId]),
      { code: '42501' });
    const privileges = await runtimePool.query("SELECT has_schema_privilege('vault', 'CREATE') AS write_schema");
    assert.equal(privileges.rows[0].write_schema, false);
  } finally {
    try {
      await runtimePool?.end();
      if (migrated) await migrate(admin, 'down');
      if (roleCreated) await admin.query('DROP ROLE "' + name + '"');
    } finally {
      await admin.end();
    }
  }
});
