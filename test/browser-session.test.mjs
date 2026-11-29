import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { profileKey } from '../public/session.mjs';
import { privateFixture } from '../test-support/private-fixture.mjs';

test('browser sessions protect account switches, logout, revocation, and pending edits', async (t) => {
  const fixture = privateFixture();
  const { server } = fixture;
  const a = fixture.newDevice();
  const b = fixture.newDevice();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fixture.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = (path, options) => fetch(origin + path, options);
  const login = (credential, cookie, requestOrigin = origin) => request('/api/session', {
    method: 'POST',
    headers: { Origin: requestOrigin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ credential }),
  });
  async function loginSuccessfully(device, oldCookie) {
    const response = await login(device.credential, oldCookie);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const setCookie = response.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Path=\/api/);
    assert.ok(!setCookie.includes(device.credential));
    const result = await response.json();
    assert.deepEqual(Object.keys(result).sort(), ['accountId', 'deviceId', 'expiresAt', 'id']);
    assert.equal(result.accountId, device.accountId);
    assert.equal(result.deviceId, device.deviceId);
    return { cookie: setCookie.split(';')[0], id: result.id };
  }
  const headers = ({ cookie, id }) => ({ Cookie: cookie, 'X-Vault-Session': id });
  const operation = {
    id: randomUUID(), recordId: randomUUID(), kind: 'create',
    changes: {
      title: { observed: [], value: 'Private sample A' },
      notes: { observed: [], value: '' },
      renewalDate: { observed: [], value: null },
    },
  };
  const push = (session) => request('/api/sync', {
    method: 'POST',
    headers: { ...headers(session), Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': operation.id },
    body: JSON.stringify(operation),
  });
  const logout = (session, requestOrigin = origin) => request('/api/session', {
    method: 'DELETE', headers: { ...headers(session), Origin: requestOrigin },
  });

  const shell = await request('/private/');
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /content="private"/);
  assert.equal((await request('/private/app.mjs')).status, 200);
  assert.equal((await request('/private/sw.mjs')).status, 404);
  assert.equal((await request('/api/session')).status, 401);
  assert.equal((await login(a.credential, null, 'http://localhost:9000')).status, 403);
  assert.equal((await login('fake')).status, 401);

  const first = await loginSuccessfully(a);
  assert.equal((await request('/api/sync', { headers: { Cookie: first.cookie } })).status, 401);
  assert.equal((await request('/api/session', { headers: { Cookie: first.cookie } })).status, 200);
  assert.equal((await push(first)).status, 200);
  assert.equal((await logout(first, 'http://localhost:9000')).status, 403);
  assert.equal((await login('fake', first.cookie)).status, 401);
  assert.equal((await request('/api/session', { headers: { Cookie: first.cookie } })).status, 200);

  const second = await loginSuccessfully(b, first.cookie);
  assert.notEqual(first.id, second.id);
  assert.notEqual(profileKey(a.accountId, a.deviceId), profileKey(b.accountId, b.deviceId));
  assert.equal((await request('/api/session', { headers: { Cookie: first.cookie } })).status, 401);
  const staleTab = { id: first.id, cookie: second.cookie };
  const staleRead = await request('/api/sync', { headers: headers(staleTab) });
  assert.equal(staleRead.status, 401);
  assert.equal((await staleRead.json()).code, 'session_changed');
  assert.equal((await push(staleTab)).status, 401);
  assert.equal((await logout(staleTab)).status, 401);
  assert.deepEqual((await (await request('/api/sync', { headers: headers(second) })).json()).events, []);

  const ended = await logout(second);
  assert.equal(ended.status, 200);
  assert.match(ended.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await request('/api/session', { headers: { Cookie: second.cookie } })).status, 401);
  const resumed = await loginSuccessfully(a);
  const restored = await request('/api/sync', { headers: headers(resumed) }).then((response) => response.json());
  assert.equal(restored.events[0].record.fields.title[0].value, 'Private sample A');
  a.revoke();
  assert.equal((await request('/api/sync', { headers: headers(resumed) })).status, 401);
});
