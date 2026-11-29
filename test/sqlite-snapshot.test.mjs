import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { copyVaultSnapshot } from '../src/sqlite-snapshot.mjs';
import { openStore } from '../src/store.mjs';

test('restore from a snapshot taken with the writer open and return the original receipt after replay', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'vault-snapshot-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, 'source.sqlite');
  const backup = join(temp, 'backup.sqlite');
  const destination = join(temp, 'restored.sqlite');
  const writer = openStore(source, { seed: true });
  try {
    const seed = writer.pull(0).events[0].record;
    const operation = {
      id: randomUUID(), recordId: seed.id, kind: 'edit',
      changes: { notes: { observed: [seed.fields.notes[0].id], value: 'Restorable note' } },
    };
    const receipt = writer.write(operation);
    const before = writer.pull(0);
    await copyVaultSnapshot(source, backup);
    writer.write({ ...operation, id: randomUUID() });

    await copyVaultSnapshot(backup, destination);
    const restored = openStore(destination);
    try {
      assert.deepEqual(restored.pull(0), before);
      assert.deepEqual(restored.write(operation), receipt);
      assert.deepEqual(restored.pull(0), before);
      assert.equal(restored.history(seed.id).length, 2);
    } finally {
      restored.close();
    }
    assert.equal(writer.pull(0).events.length, 3);
  } finally {
    writer.close();
  }
});

test('snapshots refuse to overwrite files and reject unrelated databases', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'vault-snapshot-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, 'vault.sqlite');
  const existing = join(temp, 'existing.sqlite');
  const unrelated = join(temp, 'unrelated.sqlite');
  const absent = join(temp, 'absent.sqlite');
  openStore(source, { seed: true }).close();
  await writeFile(existing, 'keep this');
  await assert.rejects(copyVaultSnapshot(source, existing), { code: 'EEXIST' });
  assert.equal(await readFile(existing, 'utf8'), 'keep this');

  const database = new DatabaseSync(unrelated);
  database.exec('CREATE TABLE unrelated (id INTEGER)');
  database.close();
  await assert.rejects(copyVaultSnapshot(unrelated, absent), /not a valid records vault/i);
  await assert.rejects(readFile(absent), { code: 'ENOENT' });
});
