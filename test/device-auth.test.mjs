import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { credentialDigest } from '../src/authorization.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

test('authenticated API binds reads, writes and history to the device account', async (t) => {
  const accounts = new Map([['a', openStore(':memory:')], ['b', openStore(':memory:')]]);
  const keyA = 'rv1_' + randomBytes(32).toString('base64url');
  const keyB = 'rv1_' + randomBytes(32).toString('base64url');
  const devices = new Map([[credentialDigest(keyA).toString('hex'), { accountId: 'a' }],
    [credentialDigest(keyB).toString('hex'), { accountId: 'b' }]]);
  const store = { forAccount: (id) => accounts.get(id), ready: () => {} };
  const server = createVaultServer(store, { findDevice: (digest) => devices.get(digest.toString('hex')) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const account of accounts.values()) account.close();
  });

  const base = 'http://127.0.0.1:' + server.address().port;
  const operation = {
    id: randomUUID(), recordId: randomUUID(), kind: 'create',
    changes: {
      title: { observed: [], value: 'Private to account A' },
      notes: { observed: [], value: '' },
      renewalDate: { observed: [], value: null },
    },
  };
  function submit(credential, body) {
    return fetch(base + '/api/sync', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + credential,
        'Content-Type': 'application/json',
        'Idempotency-Key': body.id,
      },
      body: JSON.stringify(body),
    });
  }
  const headersA = { Authorization: 'Bearer ' + keyA };
  const headersB = { Authorization: 'Bearer ' + keyB, 'X-Vault-Account': 'a' };
  const unauthorized = await fetch(base + '/api/sync');
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('www-authenticate'), /^Bearer/);
  assert.equal((await submit('rv1_bad', operation)).status, 401);
  assert.equal((await submit(keyB, { ...operation, accountId: 'a' })).status, 400);
  assert.equal((await submit(keyA, operation)).status, 200);
  const history = base + '/api/records/' + operation.recordId + '/history';
  assert.equal((await (await fetch(history, { headers: headersA })).json()).length, 1);
  assert.deepEqual(await (await fetch(history, { headers: headersB })).json(), []);
  assert.deepEqual((await (await fetch(base + '/api/sync', { headers: headersB })).json()).events, []);

  const operationB = structuredClone(operation);
  operationB.changes.title.value = 'Private to account B';
  assert.equal((await submit(keyB, operationB)).status, 200);
  const feedA = await (await fetch(base + '/api/sync', { headers: headersA })).json();
  assert.equal(feedA.events[0].record.fields.title[0].value, 'Private to account A');

  devices.delete(credentialDigest(keyA).toString('hex'));
  assert.equal((await fetch(history, { headers: headersA })).status, 401);
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/app.mjs')).status, 404);
  assert.equal((await fetch(base + '/ready')).status, 200);
});
