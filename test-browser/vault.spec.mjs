import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { translate } from '../public/language.mjs';
import { credentialDigest } from '../src/authorization.mjs';
import { createPostgresStore, issueDevice, migrate, openPostgresPool } from '../src/postgres-store.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore, seedRecordId } from '../src/store.mjs';
import { privateFixture } from '../test-support/private-fixture.mjs';

async function serve(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function stop(server) {
  if (server.listening) {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const status = (page) => page.locator('#status');
const note = (page) => page.getByRole('textbox', { name: 'Notes' });
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('two offline devices preserve edits, resume an attachment after reload, and recover a prior value', async ({ context, page }) => {
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store);
  try {
    const origin = await serve(server);
    const second = await context.newPage();
    await Promise.all([page.goto(origin + '/?device=a'), second.goto(origin + '/?device=b')]);
    await Promise.all([page, second].map(async (device) => {
      await expect(status(device)).toContainText('Up to date');
      await device.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    }));
    const initialNote = await note(page).inputValue();

    await context.setOffline(true);
    for (const [device, value] of [[page, 'Keep the paper copy'], [second, 'Use the scanned copy']]) {
      await expect(status(device)).toContainText('Offline');
      await note(device).fill(value);
      await device.getByRole('button', { name: 'Save record' }).click();
      await expect(status(device)).toContainText('1 waiting to sync');
    }
    const contents = Buffer.alloc(320 * 1024 + 17, 'v');
    await page.getByLabel(/Choose a file/).setInputFiles({ name: 'Warranty proof.txt', mimeType: 'text/plain', buffer: contents });
    await page.getByRole('button', { name: 'Add attachment' }).click();
    await expect(page.getByText(/Waiting to upload/)).toBeVisible();
    await page.reload();
    await expect(note(page)).toHaveValue('Keep the paper copy');
    await expect(page.getByText(/Waiting to upload/)).toBeVisible();
    await page.getByText('Recover local changes', { exact: true }).click();
    const exportButton = page.getByRole('button', { name: 'Export pending edits' });
    await expect(exportButton).toHaveAccessibleDescription(/Keep it somewhere private/);
    const [editExport] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
    expect(editExport.suggestedFilename()).toMatch(/^vault-pending-edits-\d{4}-\d{2}-\d{2}\.json$/);
    const exported = JSON.parse(await readFile(await editExport.path(), 'utf8'));
    expect(exported.format).toBe('records-vault-pending-edits');
    expect(exported.version).toBe(1);
    expect(exported.operations).toHaveLength(1);
    expect(exported.operations[0].changes.notes.value).toBe('Keep the paper copy');
    expect(exported.records).toHaveLength(1);
    expect(exported.records[0].fields.notes.map(({ value }) => value)).toEqual(['Keep the paper copy']);
    await expect(exportButton).toBeFocused();
    await expect(page.getByRole('status').and(page.locator('#export-status'))).toHaveText('Download requested.');
    const [localCopy] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Save local copy Warranty proof.txt' }).click(),
    ]);
    expect(localCopy.suggestedFilename()).toBe('Warranty proof.txt');
    expect(hash(await readFile(await localCopy.path()))).toBe(hash(contents));

    await context.setOffline(false);
    await expect(status(second)).toContainText('Up to date');
    await expect(status(page)).toContainText('Up to date');
    await page.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('heading', { name: 'Resolve conflicting notes' })).toBeVisible();
    await page.getByRole('listitem').filter({ hasText: 'Keep the paper copy' })
      .getByRole('button', { name: /Keep notes version/ }).click();
    await expect(note(page)).toHaveValue('Keep the paper copy');
    await expect(status(page)).toContainText('Up to date');
    await expect(page.getByRole('button', { name: 'Download Warranty proof.txt' })).toBeVisible();
    await second.getByRole('button', { name: 'Sync now' }).click();
    await expect(note(second)).toHaveValue('Keep the paper copy');
    const [download] = await Promise.all([
      second.waitForEvent('download'),
      second.getByRole('button', { name: 'Download Warranty proof.txt' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('Warranty proof.txt');
    expect(hash(await readFile(await download.path()))).toBe(hash(contents));

    await page.getByRole('button', { name: 'Load recent versions' }).click();
    await page.getByText('Version 1', { exact: true }).click();
    await page.getByRole('button', { name: 'Restore notes from version 1' }).click();
    await expect(note(page)).toHaveValue(initialNote);
    await expect(status(page)).toContainText('Up to date');
    await second.getByRole('button', { name: 'Sync now' }).click();
    await expect(note(second)).toHaveValue(initialNote);

    await page.setViewportSize({ width: 320, height: 780 });
    await page.getByLabel('Language').selectOption('hi');
    await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
    await expect(page.getByRole('region', { name: translate('Device and sync', {}, 'hi') })).toBeVisible();
    await expect(page.getByRole('textbox', { name: translate('Notes', {}, 'hi') })).toBeVisible();
    await expect(page.getByRole('button', { name: translate('Sync now', {}, 'hi') })).toBeVisible();
    await expect(page.locator('#vault-title')).toHaveText('आपके रिकॉर्ड');
    await expect(page.getByRole('button', { name: 'Device warranty' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await stop(server);
    store.close();
  }
});

async function tabTo(page, target) {
  for (let step = 0; step < 25; step += 1) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error('Could not reach ' + target + ' by keyboard.');
}

test('keyboard navigation keeps focus through saving, syncing, and opening version history', async ({ page }) => {
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store);
  try {
    const origin = await serve(server);
    await page.goto(origin);
    await expect(status(page)).toContainText('Up to date');
    const skipLink = page.getByRole('link', { name: 'Skip to records' });
    await page.keyboard.press('Tab');
    await expect(skipLink).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('main')).toBeFocused();

    const add = page.getByRole('button', { name: 'Add record' });
    await tabTo(page, add);
    await page.keyboard.press('Enter');
    const title = page.getByRole('textbox', { name: 'Title' });
    await expect(title).toBeFocused();
    await page.keyboard.insertText('Keyboard record');
    await page.keyboard.press('Tab');
    await expect(note(page)).toBeFocused();
    await page.keyboard.insertText('Saved by keyboard');
    const save = page.getByRole('button', { name: 'Save record' });
    await tabTo(page, save);
    await page.keyboard.press('Enter');
    await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
    await expect(save).toBeFocused();
    await expect(status(page)).toContainText('Up to date');

    const history = page.getByRole('button', { name: 'Load recent versions' });
    await tabTo(page, history);
    await page.keyboard.press('Enter');
    await expect(page.getByText('Version 2', { exact: true })).toBeVisible();
    await expect(history).toBeFocused();
    await page.keyboard.press('Tab');
    const version = page.locator('#history-list summary').first();
    await expect(version).toBeFocused();
    expect(await version.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe('solid');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Notes: Saved by keyboard', { exact: true })).toBeVisible();

    const sync = page.getByRole('button', { name: 'Sync now' });
    await tabTo(page, sync);
    await page.keyboard.press('Enter');
    await expect(status(page)).toContainText('Up to date');
    await expect(sync).toBeFocused();
  } finally {
    await stop(server);
    store.close();
  }
});

test('attachment upload and download complete at 256 Kibit/s up and 512 Kibit/s down', async ({ context, page }) => {
  test.setTimeout(90_000);
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store);
  try {
    const origin = await serve(server);
    await page.goto(origin);
    await expect(status(page)).toContainText('Up to date');

    const network = await context.newCDPSession(page);
    await network.send('Network.emulateNetworkConditionsByRule', {
      offline: false,
      matchedNetworkConditions: [{
        urlPattern: '', latency: 300, uploadThroughput: 32 * 1024, downloadThroughput: 64 * 1024,
      }],
    });

    const contents = Buffer.alloc(640 * 1024, 's');
    await page.getByLabel(/Choose a file/).setInputFiles({ name: 'Slow link.txt', mimeType: 'text/plain', buffer: contents });
    const firstChunk = page.waitForResponse((response) =>
      response.request().method() === 'PUT' && response.url().endsWith('/chunks/0') && response.ok(), { timeout: 30_000 });
    const started = Date.now();
    await page.getByRole('button', { name: 'Add attachment' }).click();
    await firstChunk;
    expect(Date.now() - started).toBeGreaterThan(8_000);
    const downloadButton = page.getByRole('button', { name: 'Download Slow link.txt' });
    await expect(downloadButton).toBeVisible({ timeout: 50_000 });
    const receivedAt = Date.now();
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 35_000 }),
      downloadButton.click(),
    ]);
    expect(Date.now() - receivedAt).toBeGreaterThan(8_000);
    expect(hash(await readFile(await download.path()))).toBe(hash(contents));
  } finally {
    await stop(server);
    store.close();
  }
});

test('a stalled attachment leaves record sync available and can retry without losing its bytes', async ({ page }) => {
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store);
  const firstChunk = Promise.withResolvers();
  const interruptChunk = Promise.withResolvers();
  try {
    const origin = await serve(server);
    await page.goto(origin);
    await expect(status(page)).toContainText('Up to date');
    await page.route('**/api/attachments/*/chunks/0', async (route) => {
      firstChunk.resolve();
      await interruptChunk.promise;
      await route.abort('failed');
    }, { times: 1 });

    const contents = Buffer.from('A queued file that survives an interrupted request.');
    await page.getByLabel(/Choose a file/).setInputFiles({ name: 'Pending.txt', mimeType: 'text/plain', buffer: contents });
    await page.getByRole('button', { name: 'Add attachment' }).click();
    await firstChunk.promise;
    const edited = 'This edit syncs while the first upload attempt is stalled.';
    await note(page).fill(edited);
    await page.getByRole('button', { name: 'Save record' }).click();
    await expect.poll(() => store.pull(0).events.some(({ record }) =>
      record.fields.notes.some(({ value }) => value === edited)), { timeout: 5_000 }).toBe(true);

    const uploadStatus = page.locator('#attachment-status');
    await expect(uploadStatus).toHaveText('Uploading attachments.');
    interruptChunk.resolve();
    await expect(uploadStatus).toHaveText('Upload interrupted. The file stays on this device and will retry.');
    await expect(status(page)).toContainText('Up to date');
    await page.getByRole('button', { name: 'Sync now' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download Pending.txt' }).click(),
    ]);
    expect(hash(await readFile(await download.path()))).toBe(hash(contents));
  } finally {
    interruptChunk.resolve();
    await stop(server);
    store.close();
  }
});

test('an edit saved during the final sync read is pushed before the next poll', async ({ page }) => {
  const store = openStore(':memory:', { seed: true });
  const server = createVaultServer(store);
  const finalRead = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  try {
    await page.goto(await serve(server));
    await expect(status(page)).toContainText('Up to date');
    let reads = 0;
    await page.route('**/api/sync?*', async (route) => {
      if (++reads === 2) {
        finalRead.resolve();
        await releaseRead.promise;
      }
      await route.continue();
    });
    await page.getByRole('button', { name: 'Sync now' }).click();
    await finalRead.promise;
    const edited = 'Saved during the final read';
    await note(page).fill(edited);
    await page.getByRole('button', { name: 'Save record' }).click();
    await expect(page.locator('#saved')).toHaveText('Saved on this device.');
    expect(store.pull(0).cursor).toBe(1);

    releaseRead.resolve();
    await expect.poll(() => store.pull(1).events.map(({ record }) => record.fields.notes[0].value),
      { timeout: 5_000 }).toEqual([edited]);
    await expect(status(page)).toContainText('Up to date');
  } finally {
    releaseRead.resolve();
    await stop(server);
    store.close();
  }
});

test('a queued file survives a server rollback between upload requests', async ({ page }) => {
  const original = openStore(':memory:', { seed: true });
  const restored = openStore(':memory:', { seed: true });
  let current = original;
  const server = createVaultServer({
    pull: (after, digest) => current.pull(after, digest),
    get attachments() { return current.attachments; },
  });
  try {
    const noteVersion = original.pull(0).events[0].record.fields.notes[0].id;
    original.write({
      id: randomUUID(), recordId: seedRecordId, kind: 'edit',
      changes: { notes: { observed: [noteVersion], value: 'Save after the backup' } },
    });
    const origin = await serve(server);
    await page.goto(origin);
    await expect(note(page)).toHaveValue('Save after the backup');
    await expect(status(page)).toContainText('Up to date');

    const name = 'Keep through rollback.txt';
    const contents = Buffer.from('A queued file must stay with the expected record history.');
    let declaration;
    await page.route('**/api/attachments/*/chunks/0', async (route) => {
      const id = new URL(route.request().url()).pathname.split('/')[3];
      declaration = { id, name, size: contents.length, sha256: hash(contents) };
      restored.attachments.start(seedRecordId, declaration);
      current = restored;
      await route.continue();
    }, { times: 1 });
    const rejectedChunk = page.waitForResponse((response) =>
      response.request().method() === 'PUT' && response.url().endsWith('/chunks/0'));
    await page.getByLabel(/Choose a file/).setInputFiles({ name, mimeType: 'text/plain', buffer: contents });
    await page.getByRole('button', { name: 'Add attachment' }).click();
    const response = await rejectedChunk;
    expect(response.status()).toBe(409);
    expect((await response.json()).code).toBe('cursor_ahead');
    await expect(page.locator('#notification')).toContainText('This server has fewer changes than this device has seen.');
    await expect(status(page)).toContainText('Sync paused');
    await expect(page.getByText(/Waiting to upload/)).toBeVisible();
    expect(restored.attachments.start(seedRecordId, declaration).received).toBe(0);

    current = original;
    await page.getByRole('button', { name: 'Sync now' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download ' + name }).click(),
    ]);
    expect(hash(await readFile(await download.path()))).toBe(hash(contents));
    expect(restored.attachments.list(seedRecordId)).toEqual([]);
  } finally {
    await stop(server);
    original.close();
    restored.close();
  }
});

async function privateBackend() {
  const url = process.env.VAULT_BROWSER_DATABASE_URL;
  if (!url) return privateFixture();
  const pool = await openPostgresPool(url);
  let migrated = false;
  try {
    const { rows: [{ existing }] } = await pool.query("SELECT to_regnamespace('vault') AS existing");
    if (existing) throw new Error('The browser test needs a disposable database without a vault schema.');
    await migrate(pool, 'up');
    migrated = true;
    const store = createPostgresStore(pool);
    const server = createVaultServer(store, { findDevice: store.findDevice });
    return {
      server,
      async newDevice() {
        const credential = 'rv1_' + randomBytes(32).toString('base64url');
        const deviceId = randomUUID();
        const accountId = randomUUID();
        await issueDevice(pool, { accountId, deviceId, newAccount: true, label: 'Browser test', digest: credentialDigest(credential) });
        return { credential };
      },
      async close() {
        try {
          await migrate(pool, 'down');
        } finally {
          await pool.end();
        }
      },
    };
  } catch (error) {
    try {
      if (migrated) await migrate(pool, 'down');
    } finally {
      await pool.end();
    }
    throw error;
  }
}

test('signing into another account leaves offline edits and attachments with the original device', async ({ context, page }) => {
  const backend = await privateBackend();
  try {
    const [a, b] = [await backend.newDevice(), await backend.newDevice()];
    const origin = await serve(backend.server);
    const title = 'Private offline record';
    async function login(tab, device) {
      await tab.getByLabel('Device credential').fill(device.credential);
      await tab.getByRole('button', { name: 'Sign in' }).click();
      await expect(tab.getByRole('heading', { name: 'Your records' })).toBeVisible();
    }

    await page.goto(origin + '/private/');
    await login(page, a);
    const second = await context.newPage();
    await second.goto(origin + '/private/');
    await expect(second.getByRole('heading', { name: 'Your records' })).toBeVisible();
    await page.getByRole('button', { name: 'Simulate offline' }).click();
    await page.getByRole('button', { name: 'Add record' }).click();
    await page.getByRole('textbox', { name: 'Title' }).fill(title);
    await page.getByRole('button', { name: 'Save record' }).click();
    await expect(status(page)).toContainText('1 waiting to sync');
    await page.getByLabel(/Choose a file/).setInputFiles({
      name: 'Private proof.txt', mimeType: 'text/plain', buffer: Buffer.from('Sample private record'),
    });
    await page.getByRole('button', { name: 'Add attachment' }).click();
    await expect(page.getByText(/Waiting to upload/)).toBeVisible();

    await second.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Open your vault' })).toBeVisible();
    await login(second, b);
    await expect(second.getByText('Add a record to get started.', { exact: true })).toBeVisible();
    await expect(second.getByText(title)).toHaveCount(0);
    await expect(second.getByText('Private proof.txt')).toHaveCount(0);
    await expect(second.getByRole('button', { name: /Save local copy/ })).toHaveCount(0);
    await second.getByText('Recover local changes', { exact: true }).click();
    await second.getByRole('button', { name: 'Export pending edits' }).click();
    await expect(second.getByRole('status').filter({ hasText: 'No pending edits to export.' })).toBeVisible();

    await login(page, a);
    await expect(second.getByRole('heading', { name: 'Open your vault' })).toBeVisible();
    await expect(status(page)).toContainText('Up to date');
    await expect(page.getByRole('button', { name: title })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download Private proof.txt' })).toBeVisible();
  } finally {
    await stop(backend.server);
    await backend.close();
  }
});
