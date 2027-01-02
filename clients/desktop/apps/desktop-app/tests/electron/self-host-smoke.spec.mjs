import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  closeCanopy,
  launchCanopy,
  removeTestDataDir,
} from './launchCanopy.mjs';
import { connectMockCloudAccount } from './seeders/connectMockCloudAccount.mjs';
import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
} from './seeders/registerScenario.mjs';

const EGRESS_LOG = 'local-only-egress.jsonl';
const BLOCKED_CODE = 'CANOPY_LOCAL_ONLY_EGRESS_BLOCKED';
const MAIN_CANARY_HOST = 'canary-main.self-host-smoke.invalid';
const RENDERER_CANARY_HOST = 'canary-renderer.self-host-smoke.invalid';
const RELAY_HOST = 'relay.self-host-smoke.invalid';
const RELAY_URL = `wss://${RELAY_HOST}:9443`;
const PLAIN_RELAY_HOST = 'relay-plain.self-host-smoke.invalid';
const PLAIN_RELAY_URL = `ws://${PLAIN_RELAY_HOST}`;
const GATEWAY_HOST = 'gateway.self-host-smoke.invalid';
const GATEWAY_URL = `https://${GATEWAY_HOST}:8443/base`;
const GATEWAY_ORGANIZATION_ID = '8e0b6c1e-4f43-4c5f-9f1b-5c2d7d0a8053';
const SERVER_HOST = 'server.self-host-smoke.invalid';
const SERVER_ORIGIN = `https://${SERVER_HOST}:8443`;
const API_KEY = 'csk_self_host_smoke';
const PROBE_TIMEOUT_MS = 5_000;
const STARTUP_TASK_SETTLE_MS = 2_000;

test.describe.configure({ retries: 0 });

function selfHostEnv(extra = {}) {
  return { CANOPY_E2E_SELF_HOST: '1', ...extra };
}

function readEgressLog(dataDir) {
  const file = path.join(dataDir, EGRESS_LOG);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function egressLines(dataDir) {
  return readEgressLog(dataDir)
    .map(({ host, source }) => `${source} ${host}`)
    .sort();
}

function probeMain(electronApp, url) {
  return electronApp.evaluate(
    async (_electron, { target, timeoutMs, blockedCode }) => {
      try {
        await fetch(target, { signal: AbortSignal.timeout(timeoutMs) });
        return 'reached';
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        const code =
          cause && typeof cause === 'object' && 'code' in cause
            ? String(cause.code)
            : null;
        return code === blockedCode ? 'blocked' : 'not-blocked';
      }
    },
    { target: url, timeoutMs: PROBE_TIMEOUT_MS, blockedCode: BLOCKED_CODE },
  );
}

function probeRenderer(window, url) {
  return window.evaluate(
    async ({ target, timeoutMs }) => {
      try {
        await fetch(target, {
          cache: 'no-store',
          signal: AbortSignal.timeout(timeoutMs),
        });
        return 'reached';
      } catch {
        return 'failed';
      }
    },
    { target: url, timeoutMs: PROBE_TIMEOUT_MS },
  );
}

function selfHostScenario(relayUrl) {
  return {
    cloud: {
      deviceRelay: {
        url: relayUrl,
        secret: 'self-host-smoke-relay-secret-not-a-real-one',
        userId: 'self-host-smoke-user',
      },
      organizations: [
        {
          id: GATEWAY_ORGANIZATION_ID,
          name: 'Self-host smoke',
          role: 'MEMBER',
        },
      ],
      enforcedSettings: [
        {
          organizationId: GATEWAY_ORGANIZATION_ID,
          organizationName: 'Self-host smoke',
          policies: [
            {
              kind: 'model-gateway',
              baseUrl: GATEWAY_URL,
              enforced: false,
              promptCachePassthrough: true,
              models: [
                {
                  id: 'self-host-smoke-model',
                  gatewayId: 'smoke/model',
                  label: 'Self-host smoke model',
                  harness: 'claude',
                  contextWindow: 200000,
                  supportedThinkingLevels: [],
                  toolSchemaProfile: 'standard',
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

async function attachEgressLog(testInfo, dataDir) {
  const log = dataDir ? path.join(dataDir, EGRESS_LOG) : null;
  await testInfo.attach(EGRESS_LOG, {
    body:
      log && existsSync(log)
        ? readFileSync(log, 'utf8')
        : '(no egress log was written)\n',
    contentType: 'application/jsonl',
  });
}

test('a self-host build signs in to its server and reaches only the server, the relay and the gateway it names', async ({}, testInfo) => {
  test.setTimeout(180_000);
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'self-host-smoke-'));
  let electronApp;
  try {
    await registerScenario(
      DEFAULT_MOCK_BASE_URL,
      API_KEY,
      selfHostScenario(RELAY_URL),
    );
    ({ electronApp } = await launchCanopy({
      userDataDir,
      env: selfHostEnv({ CANOPY_E2E_CLOUD_BASE_URL: DEFAULT_MOCK_BASE_URL }),
    }));
    const window = await electronApp.firstWindow();
    const driver = new CanopyAppDriver(window);
    await driver.waitForShell({ timeout: 30_000 });

    expect(
      await window.evaluate(() => ({
        selfHostBuild: window.api.selfHostBuild,
        localOnlyBuild: window.api.localOnlyBuild,
      })),
      'The build under test is not in the self-host profile. Use an E2E build (pnpm run build:e2e); the spec sets CANOPY_E2E_SELF_HOST=1.',
    ).toEqual({ selfHostBuild: true, localOnlyBuild: false });

    expect(await probeMain(electronApp, `https://${MAIN_CANARY_HOST}/`)).toBe(
      'blocked',
    );
    expect(
      await probeRenderer(window, `https://${RENDERER_CANARY_HOST}/`),
    ).toBe('failed');
    await expect
      .poll(() => egressLines(userDataDir))
      .toEqual(
        expect.arrayContaining([
          `node ${MAIN_CANARY_HOST}`,
          `renderer ${RENDERER_CANARY_HOST}`,
        ]),
      );

    expect(
      await window.evaluate(() =>
        window.api.observability.getPostHogAnonymousId(),
      ),
    ).toBeNull();

    const updateCheck = await window.evaluate(async () => {
      let rejection = null;
      try {
        await window.api.update.checkForUpdates();
      } catch (error) {
        rejection = error instanceof Error ? error.message : String(error);
      }
      const state = await window.api.update.getState();
      return { rejection, message: state.message ?? null };
    });
    expect(
      `${updateCheck.rejection ?? ''} ${updateCheck.message ?? ''}`,
    ).toMatch(/App updates are disabled in source-built/);

    expect(await probeMain(electronApp, `https://${RELAY_HOST}:9443/`)).toBe(
      'blocked',
    );
    expect(await probeMain(electronApp, `https://${GATEWAY_HOST}:8443/`)).toBe(
      'blocked',
    );

    await window.getByTestId('sidebar-account-row').click();
    await expect(
      window.getByTestId('sidebar-account-menu-item-sign-in-out'),
    ).toBeVisible();
    await window.keyboard.press('Escape');
    await connectMockCloudAccount(window, API_KEY);

    await expect
      .poll(() => probeMain(electronApp, `https://${GATEWAY_HOST}:8443/`), {
        timeout: 30_000,
      })
      .toBe('not-blocked');
    expect(await probeMain(electronApp, `https://${GATEWAY_HOST}:8444/`)).toBe(
      'blocked',
    );
    expect(await probeRenderer(window, `http://${GATEWAY_HOST}:8443/`)).toBe(
      'failed',
    );

    await window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(true),
    );
    await expect
      .poll(() => probeMain(electronApp, `https://${RELAY_HOST}:9443/`), {
        timeout: 30_000,
      })
      .toBe('not-blocked');
    expect(await probeMain(electronApp, `https://${RELAY_HOST}:9444/`)).toBe(
      'blocked',
    );

    await registerScenario(
      DEFAULT_MOCK_BASE_URL,
      API_KEY,
      selfHostScenario(PLAIN_RELAY_URL),
    );
    await window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(false),
    );
    await window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(true),
    );
    await expect
      .poll(
        async () =>
          (await window.evaluate(() => window.api.remoteControl.getState()))
            .relayDetail,
        { timeout: 30_000 },
      )
      .toMatch(/The server returned a relay address this build can't use/);
    expect(await probeMain(electronApp, `https://${RELAY_HOST}:9443/`)).toBe(
      'not-blocked',
    );

    await window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(false),
    );

    await window.evaluate(() => window.api.disconnectCanopyCloudAccount());
    await expect
      .poll(() => probeMain(electronApp, `https://${GATEWAY_HOST}:8443/`), {
        timeout: 30_000,
      })
      .toBe('blocked');
    await window.waitForTimeout(STARTUP_TASK_SETTLE_MS);
    await closeCanopy(electronApp, userDataDir, { keepUserData: true });
    electronApp = undefined;

    expect(
      egressLines(userDataDir),
      'Electron tried to reach a host other than the canaries and the relay and gateway probes; see the attached egress log.',
    ).toEqual(
      [
        `node ${GATEWAY_HOST}`,
        `node ${MAIN_CANARY_HOST}`,
        `node ${RELAY_HOST}`,
        `renderer ${GATEWAY_HOST}`,
        `renderer ${RENDERER_CANARY_HOST}`,
      ].sort(),
    );
  } finally {
    if (electronApp) {
      await closeCanopy(electronApp, userDataDir, { keepUserData: true }).catch(
        () => undefined,
      );
    }
    await attachEgressLog(testInfo, userDataDir);
    await removeTestDataDir(userDataDir);
  }
});

test('a self-host build allows its non-loopback server origin and nothing else on that host', async ({}, testInfo) => {
  test.setTimeout(120_000);
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'self-host-smoke-origin-'),
  );
  let electronApp;
  try {
    ({ electronApp } = await launchCanopy({
      userDataDir,
      env: selfHostEnv({ CANOPY_E2E_CLOUD_BASE_URL: SERVER_ORIGIN }),
    }));
    const window = await electronApp.firstWindow();
    const driver = new CanopyAppDriver(window);
    await driver.waitForShell({ timeout: 30_000 });
    expect(await window.evaluate(() => window.api.selfHostBuild)).toBe(true);

    expect(await probeMain(electronApp, `${SERVER_ORIGIN}/`)).toBe(
      'not-blocked',
    );
    expect(await probeMain(electronApp, `https://${MAIN_CANARY_HOST}/`)).toBe(
      'blocked',
    );
    await expect
      .poll(() => egressLines(userDataDir))
      .toEqual(expect.arrayContaining([`node ${MAIN_CANARY_HOST}`]));
    expect(egressLines(userDataDir)).not.toContain(`node ${SERVER_HOST}`);

    expect(await probeMain(electronApp, `https://${SERVER_HOST}:8444/`)).toBe(
      'blocked',
    );
    expect(await probeRenderer(window, `http://${SERVER_HOST}:8443/`)).toBe(
      'failed',
    );
    await expect
      .poll(() => egressLines(userDataDir))
      .toEqual(
        [
          `node ${MAIN_CANARY_HOST}`,
          `node ${SERVER_HOST}`,
          `renderer ${SERVER_HOST}`,
        ].sort(),
      );
  } finally {
    if (electronApp) {
      await closeCanopy(electronApp, userDataDir, { keepUserData: true }).catch(
        () => undefined,
      );
    }
    await attachEgressLog(testInfo, userDataDir);
    await removeTestDataDir(userDataDir);
  }
});
