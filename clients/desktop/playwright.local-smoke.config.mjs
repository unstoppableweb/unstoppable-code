import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './apps/desktop-app/tests/electron',
  testMatch: ['**/local-only-smoke.spec.mjs'],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  reporter: [
    ['list'],
    [
      'html',
      { open: 'never', outputFolder: 'playwright-report/local-only-smoke' },
    ],
  ],
  outputDir: 'test-results/local-only-smoke',
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
