import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { credentialDigest } from '../src/authorization.mjs';
import { createPostgresStore, issueDevice, migrate, openPostgresPool } from '../src/postgres-store.mjs';
import { createVaultServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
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

    await context.setOffline(false);
    await expect(status(second)).toContainText('Up to date');
    await expect(status(page)).toContainText('Up to date');
    await page.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('heading', { name: 'Resolve conflicting notes' })).toBeVisible();
    await page.getByRole('listitem').filter({ hasText: 'Keep the paper copy' })
      .getByRole('button', { name: /Keep notes version/ }).click();
    await expect(status(page)).toContainText('Up to date');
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

    await page.setViewportSize({ width: 360, height: 780 });
    await page.getByLabel('Language').selectOption('hi');
    await expect(page.locator('html')).toHaveAttribute('lang', 'hi');
    await expect(page.locator('#vault-title')).toHaveText('आपके रिकॉर्ड');
    await expect(page.getByRole('button', { name: 'Device warranty' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await stop(server);
    store.close();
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
