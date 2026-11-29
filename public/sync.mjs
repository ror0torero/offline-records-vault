export class SyncError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }

  get retryable() {
    return this.status === 429 || this.status >= 500;
  }

  get historyMismatch() {
    return this.code === 'cursor_ahead' || this.code === 'history_diverged';
  }
}

export const historyHeaders = ({ cursor, cursorDigest }) => cursorDigest
  ? { 'X-Vault-Cursor': String(cursor), 'X-Vault-Digest': cursorDigest }
  : {};

export async function fetchJson(path, { responseKind, timeoutMs = 8_000, ...options } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetch(path, { ...options, signal, cache: 'no-store' });
  if (response.ok && responseKind === 'blob') return response.blob();
  const payload = await response.json();
  if (!response.ok) throw new SyncError(response.status, payload.code, payload.message);
  return payload;
}

export function applyPage(state, page) {
  const received = new Set();
  for (const event of page.events) {
    received.add(event.operationId);
    if (event.sequence <= state.cursor) continue;
    state.records[event.record.id] = event.record;
    state.cursor = event.sequence;
  }
  state.pending = state.pending.filter(
    ({ operation, acknowledgement }) => !received.has(operation.id) &&
      (acknowledgement === undefined || acknowledgement > state.cursor),
  );
  if (page.cursor === state.cursor && page.cursorDigest) state.cursorDigest = page.cursorDigest;
  return state;
}

export async function synchronize(device, { isOnline = () => true, request = fetchJson } = {}) {
  async function pull() {
    let more = true;
    while (more && isOnline()) {
      const state = await device.read();
      const query = new URLSearchParams({ after: String(state.cursor) });
      if (state.cursorDigest) query.set('digest', state.cursorDigest);
      const page = await request('/api/sync?' + query);
      await device.update((current) => applyPage(current, page));
      more = page.more;
    }
  }
  // Read first so a device that detects a server rollback keeps its pending edits intact.
  await pull();
  while (isOnline()) {
    const state = await device.read();
    const entry = state.pending.find(({ acknowledgement }) => acknowledgement === undefined);
    if (!entry) break;
    const { operation } = entry;
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': operation.id, ...historyHeaders(state) };
    const receipt = await request('/api/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify(operation),
    });
    await device.update((current) => {
      const pending = current.pending.find((item) => item.operation.id === receipt.operationId);
      if (pending) pending.acknowledgement = receipt.sequence;
      return current;
    });
  }
  await pull();
}
