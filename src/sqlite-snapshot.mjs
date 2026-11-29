import { chmod, link, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const requiredTables = ['changes', 'field_versions', 'records'];

function verifySnapshot(path) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = database.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name IN ('changes', 'field_versions', 'records')
      ORDER BY name
    `).all().map(({ name }) => name);
    if (tables.join(',') !== requiredTables.join(',') ||
      database.prepare('PRAGMA integrity_check').all().some(({ integrity_check: message }) => message !== 'ok') ||
      database.prepare('PRAGMA foreign_key_check').all().length > 0) {
      throw new Error('The snapshot is not a valid records vault database.');
    }
  } finally {
    database.close();
  }
}

export async function copyVaultSnapshot(sourcePath, destinationPath) {
  const destination = resolve(destinationPath);
  const staging = await mkdtemp(join(dirname(destination), '.vault-snapshot-'));
  const candidate = join(staging, 'snapshot.sqlite');
  try {
    const source = new DatabaseSync(resolve(sourcePath), { readOnly: true });
    try {
      await backup(source, candidate);
    } finally {
      source.close();
    }
    verifySnapshot(candidate);
    await chmod(candidate, 0o600);
    // Linking publishes the verified file atomically and fails if the destination already exists.
    await link(candidate, destination);
  } finally {
    for (const suffix of ['', '-shm', '-wal', '-journal']) {
      await rm(candidate + suffix, { force: true });
    }
    await rmdir(staging);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    if (args.length !== 2) throw new Error('Usage: npm run snapshot -- <source.sqlite> <new-destination.sqlite>');
    await copyVaultSnapshot(...args);
    console.log('Verified snapshot written to a new file.');
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'The destination already exists. Choose a new file.' : error.message);
    process.exitCode = 1;
  }
}
