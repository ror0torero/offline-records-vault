import { createHash } from 'node:crypto';
import { RequestError, isUuid } from './validation.mjs';

export const CHUNK_BYTES = 256 * 1024;
const MAX_BYTES = 8 * 1024 * 1024;
const ACCOUNT_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 100;
const LIFETIME_MS = 24 * 60 * 60 * 1000;

const faults = {
  missing: () => new RequestError(404, 'attachment_not_found', 'The attachment is unavailable.'),
  changed: () => new RequestError(409, 'attachment_changed', 'This upload identifier already belongs to a different file.'),
  corrupt: () => new RequestError(422, 'checksum_mismatch', 'The uploaded file failed verification. Retry to start over.'),
};

export function validateAttachment(body) {
  const keys = ['id', 'name', 'size', 'sha256'];
  if (!body || typeof body !== 'object' || !keys.every((key) => Object.hasOwn(body, key)) ||
      Object.keys(body).length !== keys.length || !isUuid(body.id) ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 160 ||
      /[\\/\p{C}]/u.test(body.name) || !Number.isSafeInteger(body.size) || body.size < 0 || body.size > MAX_BYTES ||
      typeof body.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(body.sha256)) {
    throw new RequestError(400, 'invalid_attachment', 'Choose a valid file name and a file up to 8 MiB.');
  }
  return body;
}

const selectFields = 'id, record_id, name, size, sha256, received, created_at, completed_at';
const publicState = (row) => ({
  id: row.id,
  recordId: row.record_id,
  name: row.name,
  size: Number(row.size),
  sha256: row.sha256,
  received: Number(row.received),
  completed: row.completed_at !== null,
  chunkBytes: CHUNK_BYTES,
});

export function attachmentStore({ accountId, namespace, read, write }) {
  const uploads = namespace + 'attachments';
  const chunks = namespace + 'attachment_chunks';
  const records = namespace + 'records';
  const owner = [accountId];

  function* find(id) {
    const [row] = yield [`SELECT ${selectFields} FROM ${uploads} WHERE account_id = ? AND id = ?`, [...owner, id]];
    if (!row) throw faults.missing();
    return row;
  }

  return {
    list: (recordId) => read(function* () {
      const rows = yield [`SELECT ${selectFields} FROM ${uploads}
        WHERE account_id = ? AND record_id = ? AND completed_at IS NOT NULL ORDER BY created_at, id`, [...owner, recordId]];
      return rows.map(publicState);
    }),
    start: (recordId, file, prefix) => write(function* () {
      const now = Date.now();
      yield [`DELETE FROM ${uploads} WHERE account_id = ? AND completed_at IS NULL AND created_at <= ?`, [...owner, now - LIFETIME_MS]];
      const [previous] = yield [`SELECT ${selectFields} FROM ${uploads} WHERE account_id = ? AND id = ?`, [...owner, file.id]];
      if (previous) {
        if (previous.record_id !== recordId || previous.name !== file.name || Number(previous.size) !== file.size ||
            previous.sha256 !== file.sha256) throw faults.changed();
        return publicState(previous);
      }
      const [record] = namespace
        ? yield [`SELECT id FROM ${records} WHERE account_id = ? AND id = ?`, [...owner, recordId]]
        : yield [`SELECT id FROM ${records} WHERE id = ?`, [recordId]];
      if (!record) throw new RequestError(404, 'record_not_found', 'Sync the parent record before attaching files.');
      const [usage] = yield [`SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total FROM ${uploads} WHERE account_id = ?`, owner];
      if (Number(usage.count) >= MAX_FILES || Number(usage.total) + file.size > ACCOUNT_BYTES) {
        throw new RequestError(409, 'attachment_quota', 'This vault has reached its attachment capacity.');
      }
      yield [`INSERT INTO ${uploads} (account_id, id, record_id, name, size, sha256, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [...owner, file.id, recordId, file.name, file.size, file.sha256, now]];
      return publicState(yield* find(file.id));
    }, prefix),
    put: (id, index, bytes, prefix) => write(function* () {
      const upload = yield* find(id);
      if (upload.completed_at === null && Number(upload.created_at) <= Date.now() - LIFETIME_MS) throw faults.missing();
      const offset = index * CHUNK_BYTES;
      const expected = Math.min(CHUNK_BYTES, Number(upload.size) - offset);
      if (expected <= 0 || bytes.length !== expected) {
        throw new RequestError(400, 'invalid_chunk', 'The chunk offset or size is invalid.');
      }
      if (offset < Number(upload.received)) {
        const [previous] = yield [`SELECT bytes FROM ${chunks} WHERE account_id = ? AND attachment_id = ? AND chunk_number = ?`,
          [...owner, id, index]];
        if (!previous || !bytes.equals(previous.bytes)) {
          throw new RequestError(409, 'chunk_changed', 'These bytes differ from the saved chunk.');
        }
        return publicState(upload);
      }
      if (offset !== Number(upload.received) || upload.completed_at !== null) {
        throw new RequestError(409, 'chunk_out_of_order', 'Resume at the next unsent chunk.');
      }
      yield [`INSERT INTO ${chunks} (account_id, attachment_id, chunk_number, bytes) VALUES (?, ?, ?, ?)`, [...owner, id, index, bytes]];
      yield [`UPDATE ${uploads} SET received = ? WHERE account_id = ? AND id = ?`, [offset + bytes.length, ...owner, id]];
      return publicState({ ...upload, received: offset + bytes.length });
    }, prefix),
    finish: (id, prefix) => write(function* () {
      const upload = yield* find(id);
      if (upload.completed_at !== null) return publicState(upload);
      if (Number(upload.created_at) <= Date.now() - LIFETIME_MS) throw faults.missing();
      if (Number(upload.received) !== Number(upload.size)) {
        throw new RequestError(409, 'attachment_incomplete', 'Send the remaining chunks before finishing.');
      }
      const rows = yield [`SELECT bytes FROM ${chunks} WHERE account_id = ? AND attachment_id = ? ORDER BY chunk_number`, [...owner, id]];
      const hash = createHash('sha256');
      let size = 0;
      for (const { bytes } of rows) {
        hash.update(bytes);
        size += bytes.length;
      }
      if (size !== Number(upload.size) || hash.digest('hex') !== upload.sha256) throw faults.corrupt();
      const now = Date.now();
      yield [`UPDATE ${uploads} SET completed_at = ? WHERE account_id = ? AND id = ?`, [now, ...owner, id]];
      return publicState({ ...upload, completed_at: now });
    }, prefix),
    download: (id) => read(function* () {
      const upload = yield* find(id);
      if (upload.completed_at === null) throw faults.missing();
      const rows = yield [`SELECT bytes FROM ${chunks} WHERE account_id = ? AND attachment_id = ? ORDER BY chunk_number`, [...owner, id]];
      return { name: upload.name, bytes: Buffer.concat(rows.map((row) => row.bytes)) };
    }),
    discard: (id, prefix) => write(function* () {
      yield [`DELETE FROM ${uploads} WHERE account_id = ? AND id = ? AND completed_at IS NULL`, [...owner, id]];
    }, prefix),
  };
}
