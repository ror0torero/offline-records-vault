import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { applyOperation } from '../public/domain.mjs';
import { RequestError } from './validation.mjs';
import { installSqliteAttachments } from './sqlite-attachments.mjs';
import { emptyDigest, nextDigest, verifyPrefix } from './sync-digest.mjs';

const PAGE_SIZE = 100;

export const seedRecordId = 'c7931e9c-aa4a-4937-a259-a16e833955e6';
const seedOperation = {
  id: 'e2505c53-c076-4748-ad08-abb77618e474',
  recordId: seedRecordId,
  kind: 'create',
  changes: {
    title: { observed: [], value: 'Device warranty' },
    notes: { observed: [], value: 'Sample record. Keep a copy of the purchase receipt.' },
    renewalDate: { observed: [], value: null },
  },
};

export function openStore(path, { seed = false } = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      id TEXT PRIMARY KEY,
      snapshot TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL UNIQUE,
      fingerprint TEXT NOT NULL,
      record_id TEXT NOT NULL REFERENCES records(id),
      operation TEXT NOT NULL,
      snapshot TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS field_versions (
      record_id TEXT NOT NULL REFERENCES records(id),
      field TEXT NOT NULL,
      operation_id TEXT NOT NULL REFERENCES changes(operation_id),
      PRIMARY KEY (record_id, field, operation_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS change_digests (
      seq INTEGER PRIMARY KEY REFERENCES changes(seq) ON DELETE CASCADE,
      digest TEXT NOT NULL CHECK(length(digest) = 64)
    ) STRICT;
  `);

  const recordQuery = db.prepare('SELECT snapshot FROM records WHERE id = ?');
  const receiptQuery = db.prepare('SELECT seq, fingerprint FROM changes WHERE operation_id = ?');
  const findVersion = db.prepare('SELECT 1 FROM field_versions WHERE record_id = ? AND field = ? AND operation_id = ?');
  const saveRecord = db.prepare(`
    INSERT INTO records (id, snapshot) VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET snapshot = excluded.snapshot
  `);
  const saveChange = db.prepare(`
    INSERT INTO changes (operation_id, fingerprint, record_id, operation, snapshot)
    VALUES (?, ?, ?, ?, ?)
  `);
  const saveVersion = db.prepare('INSERT INTO field_versions (record_id, field, operation_id) VALUES (?, ?, ?)');
  const readChanges = db.prepare(`
    SELECT changes.seq, operation_id, snapshot, digest FROM changes
    JOIN change_digests ON change_digests.seq = changes.seq
    WHERE changes.seq > ? ORDER BY changes.seq LIMIT ?
  `);
  const readHead = db.prepare('SELECT COALESCE(MAX(seq), 0) AS head FROM changes');
  const readHistory = db.prepare(`
    SELECT seq, operation, snapshot FROM changes WHERE record_id = ? ORDER BY seq DESC LIMIT 50
  `);
  db.exec('CREATE INDEX IF NOT EXISTS changes_record_sequence ON changes(record_id, seq DESC)');
  const readDigest = db.prepare('SELECT digest FROM change_digests WHERE seq = ?');
  const saveDigest = db.prepare('INSERT INTO change_digests (seq, digest) VALUES (?, ?)');
  const digestAt = (sequence) => sequence === 0 ? emptyDigest : readDigest.get(sequence)?.digest;
  const missingDigests = db.prepare('SELECT seq, fingerprint FROM changes WHERE seq > ? ORDER BY seq');
  db.exec('BEGIN IMMEDIATE');
  try {
    const last = db.prepare('SELECT seq, digest FROM change_digests ORDER BY seq DESC LIMIT 1').get();
    let digest = last?.digest ?? emptyDigest;
    for (const row of missingDigests.iterate(last?.seq ?? 0)) {
      digest = nextDigest(digest, row.fingerprint);
      saveDigest.run(row.seq, digest);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }

  function verifyWritePrefix(prefix, head) {
    if (prefix) verifyPrefix(prefix.cursor, head ?? readHead.get().head, prefix.digest, digestAt(prefix.cursor));
  }

  function write(operation, prefix) {
    const payload = JSON.stringify(operation);
    const fingerprint = createHash('sha256').update(payload).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      const head = readHead.get().head;
      verifyWritePrefix(prefix, head);
      const previous = receiptQuery.get(operation.id);
      if (previous && previous.fingerprint !== fingerprint) {
        throw new RequestError(409, 'idempotency_conflict', 'This operation key was already used for different data.');
      }
      let sequence = previous?.seq;
      if (!previous) {
        const row = recordQuery.get(operation.recordId);
        if (operation.kind === 'create' && row) {
          throw new RequestError(409, 'record_exists', 'This record already exists.');
        }
        if (operation.kind === 'edit' && !row) {
          throw new RequestError(409, 'missing_record', 'Sync the record creation before sending edits.');
        }
        for (const [field, change] of Object.entries(operation.changes)) {
          if (change.observed.some((id) => !findVersion.get(operation.recordId, field, id))) {
            throw new RequestError(409, 'unknown_version', 'An edit referenced an unknown version of this field.');
          }
        }
        const current = row ? JSON.parse(row.snapshot) : null;
        const snapshot = JSON.stringify(applyOperation(current, operation));
        saveRecord.run(operation.recordId, snapshot);
        const result = saveChange.run(operation.id, fingerprint, operation.recordId, payload, snapshot);
        for (const field of Object.keys(operation.changes)) {
          saveVersion.run(operation.recordId, field, operation.id);
        }
        sequence = Number(result.lastInsertRowid);
        saveDigest.run(sequence, nextDigest(digestAt(head), fingerprint));
      }
      db.exec('COMMIT');
      return { operationId: operation.id, sequence };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  if (seed) write(seedOperation);

  return {
    attachments: installSqliteAttachments(db, verifyWritePrefix),
    write,
    pull(after, expectedDigest) {
      const highWaterMark = readHead.get().head;
      const anchor = digestAt(after);
      verifyPrefix(after, highWaterMark, expectedDigest, anchor);
      const rows = readChanges.all(after, PAGE_SIZE + 1);
      const events = rows.slice(0, PAGE_SIZE).map((row) => ({
        sequence: row.seq,
        operationId: row.operation_id,
        record: JSON.parse(row.snapshot),
        digest: row.digest,
      }));
      const last = events.at(-1);
      return { events, cursor: last?.sequence ?? after, cursorDigest: last?.digest ?? anchor, more: rows.length > PAGE_SIZE };
    },
    history(recordId) {
      return readHistory.all(recordId).map((row) => ({
        sequence: row.seq,
        operation: JSON.parse(row.operation),
        record: JSON.parse(row.snapshot),
      }));
    },
    ready() {
      readHead.get();
    },
    close() {
      db.close();
    },
  };
}
