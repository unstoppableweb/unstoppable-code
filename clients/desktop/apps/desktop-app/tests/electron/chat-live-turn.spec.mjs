import { selectModelOption } from './model-selection-fixture.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';
import {
  registerScenario,
  seedWorktreeChat,
  DEFAULT_MOCK_BASE_URL,
} from './seeders/index.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import {
  FAKE_PROXY_MANAGEMENT_KEY,
  startFakeAccountProxy,
} from './fixtures/fake-account-proxy.mjs';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const WORKTREE_BRANCH = 'demo-main';

const CONVERSATION_MARKER = 'Canopy-CPILOT';
const ASSISTANT_REPLY = 'Greetings from the deterministic Canopy mock provider';

test.describe('chat live turn (pilot)', () => {
  test('a live Claude turn is redirected to the mock and renders the scripted reply', async () => {
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-chat-live-turn-'),
    );

    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });

    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat', model: 'sonnet' }],
    });

    await registerScenario(DEFAULT_MOCK_BASE_URL, CONVERSATION_MARKER, {
      llm: {
        steps: [{ text: ASSISTANT_REPLY, stopReason: 'end_turn' }],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({ userDataDir }),
    );

    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);

      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();

      await app.selectWorktree(WORKTREE_BRANCH);

      const panel = window.getByTestId('panel-content-chat');
      await expect(panel).toBeVisible();

      const userMessage = `[${CONVERSATION_MARKER}] Say hello.`;
      const composer = window.getByRole('textbox').first();
      await expect(composer).toBeVisible();
      await composer.click();
      await composer.fill(userMessage);

      await window.getByRole('button', { name: 'Send message' }).click();

      await expect(panel.getByText(userMessage).first()).toBeVisible({
        timeout: 30_000,
      });

      await expect(panel.getByText(ASSISTANT_REPLY).first()).toBeVisible({
        timeout: 90_000,
      });
      await expect(
        window.getByRole('button', { name: 'Stop generation', exact: true }),
      ).toHaveCount(0);
      await panel.getByTestId('chat-model-picker').click();
      await expect(
        window.getByTestId('chat-model-option-sonnet'),
      ).toHaveAttribute('aria-checked', 'true');
      await expect(
        window.locator('[data-testid="chat-model-row-credits-sonnet"]:visible'),
      ).toHaveCount(0);
      await expect(panel.getByText(/Claude model changed from/)).toHaveCount(0);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });
});

test('switches a Persistent Codex chat to Claude with the destination effort', async () => {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-chat-switch-'),
  );
  const chatId = 'switch-chat';
  const claude = { model: 'sonnet', thinkingLevel: 'medium' };
  writeFileSync(
    path.join(userDataDir, 'preferences.json'),
    JSON.stringify({
      version: 1,
      preferences: {
        onboardingCompleted: ['v1'],
        defaultChatInterfaceMode: 'canopy',
        defaultWorktreeModelByProvider: {
          claude,
          codex: { model: 'gpt-6.3-astra', thinkingLevel: 'high' },
        },
      },
    }),
  );
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'codex',
    tabs: [
      {
        id: chatId,
        title: 'Model change',
        model: 'gpt-6.3-astra',
        executionHarness: 'codex',
        thinkingLevel: 'persistent',
        modelConfig: {
          thinkingLevel: 'persistent',
          speed: 'fast',
          fastMode: true,
        },
        messages: [
          {
            id: 'question',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'Check the release branch.' }],
          },
          {
            id: 'reply',
            role: 'assistant',
            timestamp: 2,
            blocks: [{ type: 'text', text: 'Checks passed.' }],
          },
        ],
      },
    ],
  });
  const { electronApp } = await launchCanopy({ userDataDir });
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30000 });
    await app.openMainPage();
    await app.selectWorktree(WORKTREE_BRANCH);
    const read = () =>
      window.evaluate(
        async ({ scope, id }) => {
          const state = await window.api.chat.getState(scope);
          return state.tabsFile.tabs.find((tab) => tab.id === id);
        },
        {
          scope: { projectId: WORKSPACE_ID, worktreeId: WORKTREE_ID },
          id: chatId,
        },
      );
    expect((await read()).modelConfig.thinkingLevel).toBe('persistent');
    const picker = window.getByTestId('chat-model-picker');
    await picker.click();
    await selectModelOption(window, 'sonnet');
    await window.getByTestId('switch-chat-provider-confirm').click();
    await expect(
      window.getByTestId('switch-chat-provider-dialog'),
    ).toBeHidden();
    await expect(picker).toContainText('Sonnet');
    await expect.poll(read).toMatchObject({
      providerType: 'claude',
      thinkingLevel: 'medium',
      modelConfig: { thinkingLevel: 'medium', speed: 'standard' },
      retainedCodexSpeed: 'fast',
    });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('restores a resolved Sonnet chat as native Sonnet with subscription billing', async () => {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-sonnet-alias-'),
  );
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'claude',
    tabs: [
      {
        id: 'sonnet-chat',
        title: 'Sonnet alias',
        model: 'claude-sonnet-5-6',
        blocks: [{ type: 'text', text: 'A previous Sonnet reply' }],
      },
    ],
  });
  const { electronApp } = await launchCanopy({ userDataDir });
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openMainPage();
    await app.selectWorktree(WORKTREE_BRANCH);
    const picker = window.getByTestId('chat-model-picker');
    await picker.click();
    await expect(
      window.getByTestId('chat-model-option-sonnet'),
    ).toHaveAttribute('aria-checked', 'true');
    await expect(
      window.locator('[data-testid="chat-model-row-credits-sonnet"]:visible'),
    ).toHaveCount(0);
    await expect(picker).toContainText('Sonnet 5.6');
    await selectModelOption(window, 'opus[1m]');
    await expect(picker).toContainText('Opus 5.6');
    await picker.click();
    await selectModelOption(window, 'sonnet');
    await expect(picker).toContainText('Sonnet 5.6');

    await picker.click();
    await expect(
      window.getByTestId('chat-model-option-claude-sonnet-5-5'),
    ).toHaveCount(0);
    await window.getByTestId('chat-model-more-anthropic').click();
    const legacySonnet = window
      .getByTestId('chat-model-more-group-anthropic')
      .getByTestId('chat-model-option-claude-sonnet-5-5');
    await expect(legacySonnet).toBeVisible();
    await legacySonnet.click();
    await expect(picker).toContainText('Sonnet 5.5');
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

const PROXY_MARKER = 'Canopy-CPROXYROUTE';
const PROXY_FIRST_REPLY = 'Served through the account proxy';
const PROXY_SECOND_REPLY = 'Still on the same proxy account';
const PROXY_PINNED_REPLY = 'Served by the pinned account';
const PROXY_DIRECT_REPLY = 'Served by the Claude login';

async function sendTurn(window, panel, text, reply) {
  const composer = window.getByRole('textbox').first();
  await composer.click();
  await composer.fill(text);
  await window.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByText(reply).first()).toBeVisible({
    timeout: 90_000,
  });
  await expect(
    window.getByRole('button', { name: 'Stop generation', exact: true }),
  ).toHaveCount(0, { timeout: 30_000 });
}

test('a Claude chat uses the account proxy over its default proxy and records the serving account', async () => {
  test.setTimeout(300_000);
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-account-proxy-routing-'),
  );
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'claude',
    tabs: [{ id: 'proxy-chat', title: 'Proxy chat', model: 'sonnet' }],
  });
  await registerScenario(DEFAULT_MOCK_BASE_URL, PROXY_MARKER, {
    llm: {
      steps: [
        { text: PROXY_FIRST_REPLY, stopReason: 'end_turn' },
        { text: PROXY_SECOND_REPLY, stopReason: 'end_turn' },
        { text: PROXY_PINNED_REPLY, stopReason: 'end_turn' },
        { text: PROXY_DIRECT_REPLY, stopReason: 'end_turn' },
      ],
    },
  });
  const authKey = `account-proxy-routing-${randomUUID()}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, authKey, {
    authUsage: { scenario: 'authed-low-usage' },
  });
  const proxy = await startFakeAccountProxy({
    upstreamUrl: DEFAULT_MOCK_BASE_URL,
  });
  const claudeConfigDir = path.join(userDataDir, 'provider-state', 'claude');
  mkdirSync(claudeConfigDir, { recursive: true });
  writeFileSync(
    path.join(claudeConfigDir, 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: DEFAULT_MOCK_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: 'default-proxy-token',
        ANTHROPIC_API_KEY: '',
      },
    }),
  );
  const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
    launchCanopy({ userDataDir, env: { CANOPY_MOCK_API_KEY: authKey } }),
  );
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });

    const connected = await window.evaluate(
      ({ url, key }) =>
        window.api.accountProxy.connect({ url, managementKey: key }),
      { url: proxy.url, key: FAKE_PROXY_MANAGEMENT_KEY },
    );
    expect(connected.ok).toBe(true);
    await test.step('account-proxy:status preserves renewal state across the IPC boundary', async () => {
      const account = proxy.state.files[0];
      account.requires_sign_in = true;
      account.next_action = 'sign_in';
      const status = await window.evaluate(() =>
        window.api.accountProxy.status({ refresh: true }),
      );
      expect(
        status.accounts.find((entry) => entry.authIndex === account.auth_index)
          ?.status,
      ).toBe('sign-in-required');
      delete account.requires_sign_in;
      delete account.next_action;
      await window.evaluate(() =>
        window.api.accountProxy.status({ refresh: true }),
      );
    });
    await test.step('account-proxy:sign-in refuses an invalid credential identity before OAuth', async () => {
      const result = await window.evaluate(async () => {
        try {
          await window.api.accountProxy.signIn({
            action: 'start',
            provider: 'claude',
            authIndex: '../another-account',
          });
          return null;
        } catch (error) {
          return String(error);
        }
      });
      expect(result).toContain('Invalid account proxy account');
      expect(
        proxy.requests.some((entry) => entry.path.includes('/oauth/')),
      ).toBe(false);
    });
    const clientKeys = proxy.state.config.access['api-keys'];
    expect(clientKeys).toHaveLength(2);
    expect(clientKeys[0]).toBe('ck-e2e-client');
    const deviceKey = clientKeys[1];
    expect(deviceKey).toMatch(/^canopy-[a-f0-9]{48}$/);

    await app.selectWorktree(WORKTREE_BRANCH);
    const panel = window.getByTestId('panel-content-chat');
    await expect(panel).toBeVisible();

    await sendTurn(
      window,
      panel,
      `[${PROXY_MARKER}] First turn.`,
      PROXY_FIRST_REPLY,
    );
    await sendTurn(
      window,
      panel,
      `[${PROXY_MARKER}] Second turn.`,
      PROXY_SECOND_REPLY,
    );

    const messages = proxy.modelRequests.filter(
      (entry) => entry.path.split('?')[0] === '/v1/messages',
    );
    expect(messages.length).toBeGreaterThanOrEqual(2);
    for (const entry of messages) {
      expect(entry.authorization).toBe(`Bearer ${deviceKey}`);
      expect(entry.sessionId).toMatch(/^canopy-[a-f0-9]{32}$/);
      expect(entry.sessionId).toBe(messages[0].sessionId);
      expect(entry.sessionId).not.toContain(WORKTREE_ID);
      expect(entry.canopyHeaders).toEqual([]);
    }
    const served = new Set(messages.map((entry) => entry.authIndex));
    expect(served.size).toBe(1);
    const [authIndex] = [...served];

    const sessionAccounts = await window.evaluate(
      (chat) => window.api.accountProxy.sessionAccounts(chat),
      {
        projectId: WORKSPACE_ID,
        worktreeId: seededWorktreeIdentity(
          userDataDir,
          WORKSPACE_ID,
          WORKTREE_ID,
        ).id,
        chatId: 'proxy-chat',
      },
    );
    expect(sessionAccounts).toEqual([
      expect.objectContaining({
        authIndex,
        label: 'sam@example.com',
        provider: 'claude',
        current: true,
      }),
    ]);
    expect(sessionAccounts[0].requests).toBeGreaterThanOrEqual(2);

    await panel.getByTestId('usage-indicator').click();
    const accounts = window
      .getByTestId('usage-indicator-popover')
      .getByTestId('usage-indicator-proxy-accounts');
    await expect(accounts).toContainText('sam@example.com', {
      timeout: 30_000,
    });
    await expect(accounts).toContainText('100% of turns');
    await window.keyboard.press('Escape');

    await window.evaluate(() => window.api.accountProxy.disconnect());
    await panel.getByTestId('usage-indicator').click();
    await expect(window.getByTestId('usage-indicator-popover')).toBeVisible();
    await expect(accounts).toContainText('100% of turns');
    await window.keyboard.press('Escape');

    await test.step('pinning a never-used proxy account routes the chat to it', async () => {
      const teamKey = proxy.state.config['api-keys'].claude[0];
      teamKey.prefix = 'team-key';
      const reconnected = await window.evaluate(
        ({ url, key }) =>
          window.api.accountProxy.connect({ url, managementKey: key }),
        { url: proxy.url, key: FAKE_PROXY_MANAGEMENT_KEY },
      );
      expect(reconnected.ok).toBe(true);
      const keyIndex = teamKey.keys[0].auth_index;
      await panel.getByTestId('usage-indicator').click();
      const card = accounts
        .getByTestId('usage-indicator-account')
        .filter({ hasText: 'team-key' });
      const pin = card.getByTestId('usage-indicator-account-pin');
      await expect(pin).toHaveAttribute('aria-pressed', 'false', {
        timeout: 30_000,
      });
      await pin.click();
      await expect(pin).toHaveAttribute('aria-pressed', 'true', {
        timeout: 30_000,
      });
      await expect(
        accounts.getByTestId('usage-indicator-account-routing'),
      ).toContainText('Pinned to team-key');
      await window.keyboard.press('Escape');
      const before = proxy.modelRequests.length;
      await sendTurn(
        window,
        panel,
        `[${PROXY_MARKER}] Third turn.`,
        PROXY_PINNED_REPLY,
      );
      const pinned = proxy.modelRequests
        .slice(before)
        .filter((entry) => entry.path.split('?')[0] === '/v1/messages');
      expect(pinned.length).toBeGreaterThanOrEqual(1);
      for (const entry of pinned) {
        expect(entry.authIndex).toBe(keyIndex);
        expect(entry.requestedModel).toMatch(/^team-key\//);
      }
    });

    await test.step('choosing the Claude login takes the chat off the proxy', async () => {
      await panel.getByTestId('usage-indicator').click();
      const direct = accounts.getByTestId('usage-indicator-account-direct');
      await expect(direct).toBeEnabled({ timeout: 30_000 });
      await direct.click();
      await expect(direct).toBeChecked({ timeout: 30_000 });
      await expect(
        accounts.getByTestId('usage-indicator-account-routing'),
      ).toContainText('Using Claude login');
      await window.keyboard.press('Escape');
      const before = proxy.modelRequests.length;
      await sendTurn(
        window,
        panel,
        `[${PROXY_MARKER}] Fourth turn.`,
        PROXY_DIRECT_REPLY,
      );
      expect(
        proxy.modelRequests
          .slice(before)
          .filter((entry) => entry.path.split('?')[0] === '/v1/messages'),
      ).toHaveLength(0);
    });
  } finally {
    await closeCanopy(electronApp, userDataDir);
    await proxy.close();
  }
});
