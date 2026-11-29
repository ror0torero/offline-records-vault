import { createHash } from 'node:crypto';
import { RequestError } from './validation.mjs';

export const emptyDigest = '0'.repeat(64);
export const nextDigest = (prior, fingerprint) => createHash('sha256').update(prior).update(fingerprint).digest('hex');

export function validateDigest(value) {
  if (value !== null && !/^[a-f0-9]{64}$/.test(value)) {
    throw new RequestError(400, 'invalid_sync_digest', 'The history digest must contain 64 hexadecimal characters.');
  }
  return value;
}

export function verifyPrefix(after, head, expected, actual) {
  if (after > head) {
    throw new RequestError(409, 'cursor_ahead', 'This server has fewer changes than this device has seen.');
  }
  if (expected && expected !== actual) {
    throw new RequestError(409, 'history_diverged', 'The server history differs from this device.');
  }
}
