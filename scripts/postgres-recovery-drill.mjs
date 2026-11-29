import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialDigest } from '../src/authorization.mjs';
import { createPostgresStore, issueDevice, migrate, openPostgresPool } from '../src/postgres-store.mjs';

function databaseSettings(name) {
  if (!process.env[name]) throw new Error('Set ' + name + ' to a disposable localhost PostgreSQL URL.');
  const url = new URL(process.env[name]);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !url.username || !url.pathname.slice(1) || url.search || url.hash) {
    throw new Error(name + ' must be a localhost database URL without query parameters.');
  }
  return {
    url,
    name: decodeURIComponent(url.pathname.slice(1)),
    env: {
      ...process.env,
      PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
      PGPORT: url.port || '5432',
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGCONNECT_TIMEOUT: '5',
    },
  };
}

function runPostgresTool(command, settings, args) {
  const binary = command + (process.platform === 'win32' ? '.exe' : '');
  const executable = process.env.VAULT_PG_BIN ? join(process.env.VAULT_PG_BIN, binary) : binary;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args, '--dbname', settings.name], {
      env: settings.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      signal: AbortSignal.timeout(30_000),
    });
    let details = '';
    child.stderr.on('data', (chunk) => { details = (details + chunk.toString()).slice(-4000); });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(command + ' failed (' + code + '): ' + details.trim()));
    });
  });
}

async function hasVaultSchema(pool) {
  const { rows: [{ existing }] } = await pool.query("SELECT to_regnamespace('vault') AS existing");
  return Boolean(existing);
}

const source = databaseSettings('VAULT_DRILL_SOURCE_URL');
const target = databaseSettings('VAULT_DRILL_TARGET_URL');
if (source.name === target.name) throw new Error('Use two different disposable database names.');

const directory = await mkdtemp(join(tmpdir(), 'vault-postgres-recovery-'));
const archive = join(directory, 'vault.dump');
const sourcePool = await openPostgresPool(source.url.href);
const targetPool = await openPostgresPool(target.url.href);
const sourceStore = createPostgresStore(sourcePool);
const targetStore = createPostgresStore(targetPool);
let seeded = false;
let restored = false;
try {
  const initial = await Promise.all([hasVaultSchema(sourcePool), hasVaultSchema(targetPool)]);
  if (initial.some(Boolean)) throw new Error('Both databases must start without a vault schema.');
  seeded = await migrate(sourcePool, 'up');
  assert.equal(seeded, true);

  const account = randomUUID();
  const digest = credentialDigest(randomBytes(32));
  const device = randomUUID();
  await issueDevice(sourcePool, { accountId: account, deviceId: device, newAccount: true, label: 'Recovery drill', digest });

  const create = {
    id: randomUUID(), recordId: randomUUID(), kind: 'create', changes: {
      title: { observed: [], value: 'Synthetic recovery record' },
      notes: { observed: [], value: 'Saved before the backup' },
      renewalDate: { observed: [], value: null },
    },
  };
  const original = sourceStore.forAccount(account);
  const receipt = await original.write(create);
  const bytes = Buffer.alloc(320 * 1024 + 17, 'r');
  const file = { id: randomUUID(), name: 'Recovery proof.txt', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  const upload = await original.attachments.start(create.recordId, file);
  for (let offset = 0; offset < bytes.length; offset += upload.chunkBytes) {
    await original.attachments.put(file.id, offset / upload.chunkBytes, bytes.subarray(offset, offset + upload.chunkBytes));
  }
  assert.equal((await original.attachments.finish(file.id)).completed, true);
  const before = await original.pull(0);

  const dumpStarted = performance.now();
  await runPostgresTool('pg_dump', source, ['--format=custom', '--schema=vault', '--no-password', '--file', archive]);
  const dumpMs = Math.round(performance.now() - dumpStarted);
  await original.write({ id: randomUUID(), recordId: create.recordId, kind: 'edit',
    changes: { notes: { observed: [create.id], value: 'Saved after the backup' } } });

  if (await hasVaultSchema(targetPool)) throw new Error('The target acquired a vault schema before restore.');
  const restoreStarted = performance.now();
  await runPostgresTool('pg_restore', target, ['--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges',
    '--no-password', archive]);
  restored = true;
  await targetStore.ready();

  const recovered = targetStore.forAccount(account);
  assert.deepEqual(await recovered.pull(0), before);
  assert.deepEqual(await recovered.write(create, { cursor: before.cursor, digest: before.cursorDigest }), receipt);
  assert.equal((await recovered.history(create.recordId)).length, 1);
  assert.deepEqual(await recovered.attachments.list(create.recordId), await original.attachments.list(create.recordId));
  assert.deepEqual((await recovered.attachments.download(file.id)).bytes, bytes);
  assert.deepEqual(await targetStore.findDevice(digest), { accountId: account, deviceId: device });
  const after = await original.pull(before.cursor, before.cursorDigest);
  assert.equal(after.cursor, before.cursor + 1);
  const pending = { ...file, id: randomUUID(), name: 'Pending after backup.txt' };
  const prefix = { cursor: after.cursor, digest: after.cursorDigest };
  await assert.rejects(recovered.attachments.start(create.recordId, pending, prefix), { code: 'cursor_ahead' });
  assert.equal((await original.attachments.start(create.recordId, pending, prefix)).received, 0);

  console.log(JSON.stringify({
    archiveBytes: (await stat(archive)).size, dumpMs, restoreAndVerificationMs: Math.round(performance.now() - restoreStarted),
    recoveredRecords: 1, verifiedAttachmentBytes: bytes.length, verifiedReceipts: 1, rejectedStaleUploads: 1,
  }, null, 2));
} finally {
  try {
    await Promise.all([
      seeded ? migrate(sourcePool, 'down') : undefined,
      restored ? migrate(targetPool, 'down') : undefined,
    ]);
  } finally {
    await Promise.all([sourcePool.end(), targetPool.end()]);
    await rm(archive, { force: true });
    await rmdir(directory);
  }
}
