import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test-browser',
  workers: 1,
  reporter: 'list',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  use: {
    browserName: 'chromium',
    trace: 'retain-on-failure',
    channel: process.env.VAULT_BROWSER_CHANNEL || undefined,
    launchOptions: process.env.VAULT_BROWSER_EXECUTABLE ? { executablePath: process.env.VAULT_BROWSER_EXECUTABLE } : {},
  },
});
