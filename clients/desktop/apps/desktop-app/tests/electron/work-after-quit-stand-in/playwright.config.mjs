import path from 'node:path';
import { defineConfig } from '@playwright/test';

const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
const mockServerBaseUrl = (
  process.env.CANOPY_E2E_MOCK_BASE_URL ?? 'http://127.0.0.1:4011'
).replace(/\/+$/, '');

export default defineConfig({
  testDir: '.',
  testMatch: ['work-after-quit-stand-in.check.mjs'],
  globalSetup: './setup.mjs',
  webServer: {
    command:
      'node apps/desktop-app/tests/performance/process-tree-supervisor.mjs apps/desktop-app/tests/electron/mock-server/start.mjs',
    cwd: repoRoot,
    url: `${mockServerBaseUrl}/healthz`,
    env: { ...process.env, CANOPY_E2E_OWNER_PID: String(process.pid) },
    reuseExistingServer: false,
    timeout: 30_000,
  },
  timeout: 420_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  outputDir: path.join(
    repoRoot,
    '.playwright/work-after-quit-stand-in/test-results',
  ),
  use: { trace: 'off', screenshot: 'off', video: 'off' },
});
