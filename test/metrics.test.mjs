import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVaultServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

test('metrics report bounded operation labels and exclude request content', async (t) => {
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (let index = 0; index < 2; index += 1) {
    const response = await fetch(origin + '/api/sync?after=0');
    assert.equal(response.status, 200);
    await response.json();
  }
  const response = await fetch(origin + '/api/sync?after=discard-this-value');
  assert.equal(response.status, 400);
  const scrape = await fetch(origin + '/metrics');
  assert.equal(scrape.status, 200);
  assert.match(scrape.headers.get('content-type'), /^text\/plain/);
  const data = await scrape.text();
  assert.match(data, /_count\{operation="sync_read",status_class="2xx"\} 2/);
  assert.match(data, /_bucket\{operation="sync_read",status_class="4xx",le="\+Inf"\} 1/);
  assert.doesNotMatch(data, /discard-this-value|Device warranty|Sample record|\/api\/sync/);
});
