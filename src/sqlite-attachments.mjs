import { attachmentStore } from './attachments.mjs';

export function installSqliteAttachments(db, verifyWritePrefix) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachments (
      account_id TEXT NOT NULL,
      id TEXT NOT NULL,
      record_id TEXT NOT NULL REFERENCES records(id),
      name TEXT NOT NULL,
      size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 8388608),
      sha256 TEXT NOT NULL,
      received INTEGER NOT NULL DEFAULT 0 CHECK(received BETWEEN 0 AND size),
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      PRIMARY KEY (account_id, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS attachments_record ON attachments (account_id, record_id, created_at, id);
    CREATE TABLE IF NOT EXISTS attachment_chunks (
      account_id TEXT NOT NULL,
      attachment_id TEXT NOT NULL,
      chunk_number INTEGER NOT NULL CHECK(chunk_number BETWEEN 0 AND 31),
      bytes BLOB NOT NULL CHECK(length(bytes) BETWEEN 1 AND 262144),
      PRIMARY KEY (account_id, attachment_id, chunk_number),
      FOREIGN KEY (account_id, attachment_id) REFERENCES attachments (account_id, id) ON DELETE CASCADE
    ) STRICT;
  `);

  const statements = new Map();
  function read(operation) {
    const iterator = operation();
    let result = iterator.next();
    while (!result.done) {
      const [sql, params] = result.value;
      if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
      result = iterator.next(statements.get(sql).all(...params));
    }
    return result.value;
  }

  function write(operation, prefix) {
    db.exec('BEGIN IMMEDIATE');
    try {
      verifyWritePrefix(prefix);
      const value = read(operation);
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return attachmentStore({ accountId: 'demo', namespace: '', read, write });
}
