import { fetchJson } from './sync.mjs';

export function sessionRequest(sessionId, signal) {
  return (path, options = {}) => fetchJson(path, {
    ...options,
    signal,
    headers: { ...options.headers, 'X-Vault-Session': sessionId },
  });
}

export const getSession = () => fetchJson('/api/session');

export function signIn(credential) {
  return fetchJson('/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  });
}

export function profileKey(accountId, deviceId) {
  return 'private/' + accountId + '/' + deviceId;
}
