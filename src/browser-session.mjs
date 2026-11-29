import { randomBytes, randomUUID } from 'node:crypto';
import { credentialDigest, deviceCredentialPattern } from './authorization.mjs';
import { RequestError } from './validation.mjs';

const NAME = 'vault_session';
const DURATION_SECONDS = 8 * 60 * 60;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

function sessionCookie(request) {
  const matches = (request.headers.cookie ?? '').split(';')
    .map((part) => part.trim()).filter((part) => part.startsWith(NAME + '='));
  const token = matches.length === 1 ? matches[0].slice(NAME.length + 1) : '';
  return tokenPattern.test(token) ? credentialDigest(token) : null;
}

function setCookie(response, token, age) {
  // The server binds to loopback HTTP. A public HTTPS deployment must also set Secure.
  response.setHeader('Set-Cookie', NAME + '=' + token + '; Max-Age=' + age + '; Path=/api; HttpOnly; SameSite=Strict');
}

function deny() {
  throw new RequestError(401, 'session_required', 'Sign in with a valid device credential.');
}

function requireOrigin(request, origin) {
  if (request.headers.origin !== origin) {
    throw new RequestError(403, 'invalid_origin', 'Use the vault’s own origin.');
  }
}

function publicSession(session) {
  const { id, accountId, deviceId, expiresAt } = session;
  return { id, accountId, deviceId, expiresAt };
}

export async function startBrowserSession(store, request, response, origin, readJson) {
  requireOrigin(request, origin);
  const body = await readJson(request);
  if (body === null || typeof body !== 'object' || Object.keys(body).length !== 1 ||
      typeof body.credential !== 'string' || !deviceCredentialPattern.test(body.credential)) deny();

  const token = randomBytes(32).toString('base64url');
  const session = await store.startBrowserSession({
    id: randomUUID(),
    digest: credentialDigest(token),
    deviceDigest: credentialDigest(body.credential),
    previousDigest: sessionCookie(request),
    duration: DURATION_SECONDS,
  });
  if (!session) deny();
  const age = Math.floor((new Date(session.expiresAt).getTime() - Date.now()) / 1000);
  if (age <= 0) deny();
  setCookie(response, token, age);
  return publicSession(session);
}

export async function getBrowserSession(store, request, { bound = false } = {}) {
  const digest = sessionCookie(request);
  const session = digest ? await store.findBrowserSession(digest) : null;
  if (!session) deny();
  if (bound && request.headers['x-vault-session'] !== session.id) {
    throw new RequestError(401, 'session_changed', 'This tab’s session has changed. Sign in again.');
  }
  return publicSession(session);
}

export async function endBrowserSession(store, request, response, origin) {
  requireOrigin(request, origin);
  await getBrowserSession(store, request, { bound: true });
  await store.endBrowserSession(sessionCookie(request));
  setCookie(response, '', 0);
}
