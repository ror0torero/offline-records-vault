import { SyncError } from './sync.mjs';

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 360_000;
const collectionPath = (recordId) => '/api/records/' + recordId + '/attachments';
const filePath = (id) => '/api/attachments/' + id;

export async function describeAttachment(recordId, file) {
  if (!file.name.trim() || file.name.length > 160 || /[\\/\p{C}]/u.test(file.name) || file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('Choose a valid file name and a file up to 8 MiB.');
  }
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return {
    recordId,
    file,
    meta: {
      id: crypto.randomUUID(), name: file.name, size: file.size,
      sha256: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    },
  };
}

export const listAttachments = (request, recordId) => request(collectionPath(recordId));
export const downloadAttachment = (request, id) => request(filePath(id), {
  responseKind: 'blob', timeoutMs: DOWNLOAD_TIMEOUT_MS,
});

export async function flushAttachments(queue, request, online, { hasRecord = () => true } = {}) {
  for (const { meta, recordId, file, error } of await queue.list()) {
    if (!online()) break;
    if (error || !hasRecord(recordId)) continue;
    try {
      let status = await request(collectionPath(recordId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta),
      });
      const base = filePath(meta.id);
      while (online() && !status.completed && status.received < meta.size) {
        const offset = status.received;
        const chunk = file.slice(offset, offset + status.chunkBytes);
        status = await request(base + '/chunks/' + (offset / status.chunkBytes), {
          method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: chunk, timeoutMs: CHUNK_TIMEOUT_MS,
        });
      }
      if (!online()) break;
      if (!status.completed) status = await request(base + '/complete', { method: 'POST' });
      if (status.completed && online()) await queue.remove(meta.id);
    } catch (cause) {
      if (!(cause instanceof SyncError) || cause.retryable || cause.status === 401 || cause.historyMismatch) throw cause;
      await queue.markError(meta.id, cause.message, cause.code);
    }
  }
}

export async function retryAttachment(queue, request, entry) {
  if (entry.errorCode === 'checksum_mismatch') await request(filePath(entry.meta.id), { method: 'DELETE' });
  await queue.markError(entry.meta.id, null, null);
}
