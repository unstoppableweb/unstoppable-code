import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { startExternalOpenCapture } from './fixtures/external-open-capture.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { connectMockCloudAccount } from './seeders/connectMockCloudAccount.mjs';
import {
  clearScenario,
  DEFAULT_MOCK_BASE_URL,
  getScenarioActivity,
  registerScenario,
  seedWorktreeChat,
} from './seeders/index.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const SITE = new URL(DEFAULT_MOCK_BASE_URL);
const ARTIFACT_ID = '3f0d6c1e-52a7-4b0e-9d3b-7a1c5e8f2b46';
const SHARE_PATH = `/share/artifacts/${ARTIFACT_ID}`;
const PAGE_PATH = `${SHARE_PATH}/guide/set%20up.html?view=full#step-2`;
const ONE_TIME_URL = `${SITE.origin}/api/v1/canopy/auth-link/consume?code=e2e-auth-link`;
const PRIMARY_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

const PLAIN_LINKS = {
  'lookalike host': `http://${SITE.hostname}.evil.test:${SITE.port}${SHARE_PATH}`,
  'other local host': `http://localhost:${SITE.port}${SHARE_PATH}`,
  'host in userinfo': `http://${SITE.host.replace(':', '%3A')}@evil.test${SHARE_PATH}`,
  'our host with userinfo': `http://person:pass@${SITE.host}${SHARE_PATH}`,
  'wrong port': `http://${SITE.hostname}:${Number(SITE.port) + 1}${SHARE_PATH}`,
  'wrong scheme': `https://${SITE.host}${SHARE_PATH}`,
  'encoded slash': `${SITE.origin}${SHARE_PATH}/guide%2Fsetup.html`,
  'encoded path': `${SITE.origin}/share%2Fartifacts/${ARTIFACT_ID}`,
  'dot segments': `${SITE.origin}${SHARE_PATH}/../../live/${ARTIFACT_ID}`,
  'encoded dot segments': `${SITE.origin}${SHARE_PATH}/%2e%2e/%2e%2e/live/${ARTIFACT_ID}`,
  'not an artifact id': `${SITE.origin}/share/artifacts/latest`,
  'another page here': `${SITE.origin}/share/live/${ARTIFACT_ID}`,
};

const FALLBACK_LINKS = Object.fromEntries(
  [
    'signed out',
    'guest account',
    'sign-in fails',
    'sign-in is slow',
    'this app is the default browser',
  ].map((when) => [
    when,
    `${SITE.origin}${SHARE_PATH}?when=${encodeURIComponent(when)}`,
  ]),
);

const LINKS = {
  'the artifact': `${SITE.origin}${SHARE_PATH}`,
  'its second page': `${SITE.origin}${PAGE_PATH}`,
  ...FALLBACK_LINKS,
  ...PLAIN_LINKS,
};

function createDataDir() {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), 'canopy-links-')));
}

function linkMarkdown(links) {
  return Object.entries(links)
    .map(([label, url]) => `- [${label}](${url})`)
    .join('\n');
}

async function mintedSharePaths(apiKey) {
  const { activity } = await getScenarioActivity(DEFAULT_MOCK_BASE_URL, apiKey);
  return Object.entries(activity)
    .filter(([name]) => name.startsWith('authLinkMint:/share'))
    .flatMap(([name, count]) =>
      Array(count).fill(name.slice('authLinkMint:'.length)),
    );
}

async function openedByClick(externalOpen, link, options) {
  const before = externalOpen.opened.length;
  await link.click(options);
  await expect
    .poll(() => externalOpen.opened.length, { timeout: 15_000 })
    .toBe(before + 1);
  return externalOpen.opened[before];
}

test('a worktree chat opens a shared artifact signed in, and nothing else', async () => {
  test.setTimeout(180_000);
  const userDataDir = createDataDir();
  const deviceId = randomUUID();
  const guestToken = `csk_artifact_links_guest_${randomUUID()}`;
  writeFileSync(
    path.join(userDataDir, 'portal-state.json'),
    JSON.stringify({ version: 1, clientDeviceId: deviceId }),
  );
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'claude',
    tabs: [
      {
        id: 'artifact-links',
        title: 'Artifact links',
        model: 'sonnet',
        blocks: [{ type: 'text', text: linkMarkdown(LINKS) }],
      },
    ],
  });
  const apiKey = `csk_artifact_links_${randomUUID()}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, apiKey, {});
  const externalOpen = await startExternalOpenCapture();
  const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
    launchCanopy({
      userDataDir,
      env: {
        ...externalOpen.env,
        CANOPY_E2E_CLOUD_BASE_URL: DEFAULT_MOCK_BASE_URL,
      },
    }),
  );
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    const setPreferences = (preferences) =>
      window.evaluate((next) => window.api.savePreferences(next), preferences);
    const setCloud = (cloud) =>
      registerScenario(DEFAULT_MOCK_BASE_URL, apiKey, { cloud });
    await setPreferences({ openAppLinksInBuiltInBrowser: true });
    await app.openMainPage();
    await app.selectWorktree(WORKTREE_ID);
    const panel = window.getByTestId('panel-content-chat');
    const link = (name) => panel.getByRole('link', { name, exact: true });
    const click = (name, options) =>
      openedByClick(externalOpen, link(name), options);
    const expectPlainInBuiltInBrowser = async (name) => {
      const openedBefore = [...externalOpen.opened];
      await link(name).click();
      await expect
        .poll(
          () =>
            electronApp.evaluate(({ webContents }) =>
              webContents.getAllWebContents().map((page) => page.getURL()),
            ),
          { message: name, timeout: 20_000 },
        )
        .toContain(LINKS[name]);
      expect(externalOpen.opened, name).toEqual(openedBefore);
      await window.getByRole('tab', { name: 'Artifact links' }).click();
    };

    await expect(link('the artifact')).toBeVisible({ timeout: 30_000 });
    await expectPlainInBuiltInBrowser('signed out');

    await connectMockCloudAccount(window, apiKey);
    await link('the artifact').hover();
    expect(await mintedSharePaths(apiKey)).toEqual([]);

    expect(await click('the artifact')).toBe(ONE_TIME_URL);
    expect(await click('its second page')).toBe(ONE_TIME_URL);
    expect(await click('the artifact', { modifiers: [PRIMARY_KEY] })).toBe(
      ONE_TIME_URL,
    );
    expect((await mintedSharePaths(apiKey)).sort()).toEqual([
      SHARE_PATH,
      SHARE_PATH,
      PAGE_PATH,
    ]);
    await setCloud({ authLinkDelayMs: 1_000 });
    expect(await click('the artifact', { clickCount: 3 })).toBe(ONE_TIME_URL);
    expect(await mintedSharePaths(apiKey)).toEqual([SHARE_PATH]);
    await setCloud({});
    expect(await click('the artifact')).toBe(ONE_TIME_URL);
    expect(await mintedSharePaths(apiKey)).toEqual([SHARE_PATH]);
    await expect(link('the artifact')).toHaveAttribute(
      'href',
      LINKS['the artifact'],
    );
    expect(await window.content()).not.toContain('auth-link');

    await setPreferences({ openAppLinksInBuiltInBrowser: false });
    for (const [name, url] of Object.entries(PLAIN_LINKS))
      expect(await click(name), name).toBe(new URL(url).href);
    expect(await mintedSharePaths(apiKey)).toEqual([SHARE_PATH]);
    await setCloud({ authLinkHttpStatus: 500 });
    expect(await click('sign-in fails')).toBe(LINKS['sign-in fails']);
    await setPreferences({ openAppLinksInBuiltInBrowser: true });
    expect(await click('sign-in fails', { modifiers: [PRIMARY_KEY] })).toBe(
      LINKS['sign-in fails'],
    );
    await expectPlainInBuiltInBrowser('sign-in fails');
    await setCloud({});
    await setPreferences({ useAsSystemDefaultBrowser: true });
    await expectPlainInBuiltInBrowser('this app is the default browser');
    await setPreferences({ useAsSystemDefaultBrowser: false });
    await expectPlainInBuiltInBrowser('another page here');
    expect(await mintedSharePaths(apiKey)).toEqual([]);

    await setCloud({ authLinkDelayMs: 6_000 });
    await expectPlainInBuiltInBrowser('sign-in is slow');
    await setCloud({});

    await window.evaluate(() => window.api.clearCanopyCloudApiKey());
    await registerScenario(DEFAULT_MOCK_BASE_URL, `guest-device:${deviceId}`, {
      guestToken,
    });
    const guest = await window.evaluate(() =>
      window.api.startCanopyGuestSession({
        acceptedAt: new Date().toISOString(),
        tosVersion: 'e2e',
      }),
    );
    expect(guest.credentialSource).toBe('guest');
    await expectPlainInBuiltInBrowser('guest account');
    expect(await mintedSharePaths(guestToken)).toEqual([]);
    expect(
      await electronApp.evaluate(({ webContents }) =>
        webContents.getAllWebContents().map((page) => page.getURL()),
      ),
    ).not.toContainEqual(expect.stringContaining('auth-link'));
  } finally {
    await closeCanopy(electronApp, userDataDir);
    await clearScenario(DEFAULT_MOCK_BASE_URL, apiKey);
    await clearScenario(DEFAULT_MOCK_BASE_URL, guestToken);
    await clearScenario(DEFAULT_MOCK_BASE_URL, `guest-device:${deviceId}`);
    await externalOpen.close();
  }
});

test('an Orchestrator chat opens a shared artifact signed in', async () => {
  test.setTimeout(180_000);
  const marker = `Canopy-Cartifact-${randomUUID()}`;
  const apiKey = `csk_artifact_links_${randomUUID()}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, apiKey, {});
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: {
      steps: [
        {
          text: linkMarkdown({
            'the artifact': LINKS['the artifact'],
            'another page here': LINKS['another page here'],
          }),
          stopReason: 'end_turn',
        },
      ],
    },
  });
  const externalOpen = await startExternalOpenCapture();
  const { electronApp, userDataDir } = await withBundledBinaryOverridesScrubbed(
    () =>
      launchCanopy({
        env: {
          ...externalOpen.env,
          CANOPY_E2E_CLOUD_BASE_URL: DEFAULT_MOCK_BASE_URL,
          CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
            'canopy-desktop-labs-bots': 'on',
          }),
        },
      }),
  );
  try {
    const page = await electronApp.firstWindow();
    await expect(page.getByTestId('app-sidebar')).toBeVisible();
    await page.evaluate(
      (text) =>
        window.api.appAdvisor.openWindow({
          botId: 'app_advisor',
          layout: 'docked',
          focus: true,
          quickPrompt: text,
          quickPromptChatId: crypto.randomUUID(),
          quickPromptUserMessageId: crypto.randomUUID(),
        }),
      `Share the report [${marker}]`,
    );
    let advisor;
    await expect
      .poll(
        () => {
          advisor = electronApp
            .windows()
            .find((window) => window.url().includes('app-advisor'));
          return advisor !== undefined;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    const artifact = advisor.getByRole('link', {
      name: 'the artifact',
      exact: true,
    });
    await expect(artifact).toBeVisible({ timeout: 90_000 });
    expect(await openedByClick(externalOpen, artifact)).toBe(
      LINKS['the artifact'],
    );
    await connectMockCloudAccount(page, apiKey);
    expect(await openedByClick(externalOpen, artifact)).toBe(ONE_TIME_URL);
    expect(
      await openedByClick(
        externalOpen,
        advisor.getByRole('link', { name: 'another page here', exact: true }),
      ),
    ).toBe(LINKS['another page here']);
    expect(await mintedSharePaths(apiKey)).toEqual([SHARE_PATH]);
  } finally {
    await closeCanopy(electronApp, userDataDir);
    await clearScenario(DEFAULT_MOCK_BASE_URL, marker);
    await clearScenario(DEFAULT_MOCK_BASE_URL, apiKey);
    await externalOpen.close();
  }
});
