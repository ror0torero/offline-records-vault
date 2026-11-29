import { randomBytes, randomUUID } from 'node:crypto';
import { credentialDigest } from '../src/authorization.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

export function privateFixture() {
  const accounts = new Map();
  const devices = new Map();
  const sessions = new Map();

  function newDevice(credential = 'rv1_' + randomBytes(32).toString('base64url')) {
    const accountId = randomUUID();
    const deviceId = randomUUID();
    const digest = credentialDigest(credential).toString('hex');
    accounts.set(accountId, openStore(':memory:'));
    devices.set(digest, { accountId, deviceId });
    return { accountId, deviceId, credential, revoke: () => devices.delete(digest) };
  }

  function activeDevice(digest) {
    return devices.get(digest.toString('hex'));
  }

  const store = {
    ready() {},
    forAccount(accountId) { return accounts.get(accountId); },
    startBrowserSession({ id, digest, deviceDigest, previousDigest, duration }) {
      const device = activeDevice(deviceDigest);
      if (!device) return null;
      if (previousDigest) sessions.delete(previousDigest.toString('hex'));
      const session = { id, ...device, expiresAt: new Date(Date.now() + (duration * 1000)) };
      sessions.set(digest.toString('hex'), { deviceDigest, session });
      return session;
    },
    findBrowserSession(digest) {
      const entry = sessions.get(digest.toString('hex'));
      return entry && activeDevice(entry.deviceDigest) ? entry.session : null;
    },
    endBrowserSession(digest) {
      sessions.delete(digest.toString('hex'));
    },
  };

  return {
    newDevice,
    server: createVaultServer(store, { findDevice: activeDevice }),
    close: () => Promise.all([...accounts.values()].map((account) => account.close())),
  };
}
