import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVaultServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { privateFixture } from '../test-support/private-fixture.mjs';

test('both browser shells serve their complete module graphs and the demo worker caches every module', async (t) => {
  const demoStore = openStore(':memory:', { seed: true });
  const fixture = privateFixture();
  const instances = [createVaultServer(demoStore), fixture.server];
  t.after(async () => {
    await Promise.all(instances.filter((server) => server.listening)
      .map((server) => new Promise((resolve) => server.close(resolve))));
    demoStore.close();
    await fixture.close();
  });
  for (const [index, server] of instances.entries()) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const entry = new URL(index ? '/private/' : '/', 'http://127.0.0.1:' + server.address().port);
    const shell = await fetch(entry);
    assert.equal(shell.status, 200);
    const content = await shell.text();
    const script = content.match(/<script type="module" src="([^"]+)">/)[1];
    const paths = [new URL(script, entry)];
    const visited = new Set();
    while (paths.length) {
      const codeUrl = paths.pop();
      if (visited.has(codeUrl.pathname)) continue;
      visited.add(codeUrl.pathname);
      const result = await fetch(codeUrl);
      assert.equal(result.status, 200, codeUrl.pathname);
      assert.match(result.headers.get('content-type'), /^text\/javascript/);
      const code = await result.text();
      for (const [, importPath] of code.matchAll(/from '(\.\/[^']+)'/g)) {
        paths.push(new URL(importPath, codeUrl));
      }
    }
    assert.equal(visited.size, 10);
    if (index === 0) {
      const worker = await fetch(new URL('/sw.mjs', entry)).then((response) => response.text());
      for (const path of visited) assert.ok(worker.includes("'" + path + "'"), path);
    } else {
      assert.equal((await fetch(new URL('sw.mjs', entry))).status, 404);
    }
  }
});
