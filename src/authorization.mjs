import { createHash } from 'node:crypto';
import { RequestError } from './validation.mjs';

export const deviceCredentialPattern = /^rv1_[A-Za-z0-9_-]{43}$/;

export function credentialDigest(credential) {
  return createHash('sha256').update(credential).digest();
}

export async function readDevice(request, response, findDevice) {
  const authorization = request.headers.authorization ?? '';
  const match = /^Bearer (\S+)$/i.exec(authorization);
  const device = match && deviceCredentialPattern.test(match[1]) ? await findDevice(credentialDigest(match[1])) : null;
  if (!device) {
    response.setHeader('WWW-Authenticate', 'Bearer realm="records-vault"');
    throw new RequestError(401, 'device_unauthorized', 'A valid device credential is required.');
  }
  return device;
}
