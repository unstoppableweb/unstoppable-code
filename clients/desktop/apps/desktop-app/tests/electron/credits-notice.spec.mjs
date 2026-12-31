import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import {
  clearScenario,
  DEFAULT_MOCK_BASE_URL,
  getScenarioActivity,
  registerScenario,
  seedWorktreeChat,
} from './seeders/index.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const WORKTREE_BRANCH = 'demo-main';
const CLOUD_ACCOUNT_CHANGED_EVENT = 'canopy:cloud-account-changed';
const CONTACT_ADMIN_KEY = 'csk_model_recovery_contact_admin_e2e';
const CONTACT_ADMIN_ORG_ID = '77777777-7777-4777-8777-777777777777';

async function startExternalOpenCapture() {
  const opened = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        opened.push(JSON.parse(body).url);
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/__capture/external-open`,
    opened,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function markWorkspaceOrganizationOwned(userDataDir, organizationId) {
  const filePath = path.join(
    userDataDir,
    'workspaces',
    WORKSPACE_ID,
    'workspace.json',
  );
  const config = JSON.parse(readFileSync(filePath, 'utf8'));
  writeFileSync(
    filePath,
    JSON.stringify({
      ...config,
      owner: {
        type: 'organization',
        organizationId,
        projectId: '99999999-9999-4999-8999-999999999991',
        instanceId: '99999999-9999-4999-8999-999999999992',
        bindingGeneration: 0,
      },
    }),
  );
}

async function openChat({
  prefix,
  providerType,
  model,
  flags,
  env,
  prepare,
  blocks,
  tab,
}) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), `canopy-${prefix}-`));
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType,
    tabs: [
      {
        id: `${prefix}-chat`,
        title: 'Credits notice',
        model,
        ...(blocks ? { blocks } : {}),
        ...tab,
      },
    ],
  });
  prepare?.(userDataDir);
  const authKey = `${prefix}-unauthenticated-${randomUUID()}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, authKey, {
    authUsage: { scenario: 'unauthenticated' },
  });
  const externalOpen = await startExternalOpenCapture();
  const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
    launchCanopy({
      userDataDir,
      env: {
        CANOPY_MOCK_API_KEY: authKey,
        CANOPY_E2E_CLOUD_BASE_URL: DEFAULT_MOCK_BASE_URL,
        CANOPY_E2E_EXTERNAL_OPEN_CAPTURE_URL: externalOpen.url,
        CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
          'canopy-desktop-hosted-settings': false,
          ...flags,
        }),
        ...env,
      },
    }),
  );
  const window = await electronApp.firstWindow();
  const app = new CanopyAppDriver(window);
  await app.waitForShell({ timeout: 30_000 });
  const close = async () => {
    await closeCanopy(electronApp, userDataDir);
    await clearScenario(DEFAULT_MOCK_BASE_URL, authKey);
    await externalOpen.close();
  };
  return { window, app, externalOpen, authKey, close };
}

async function signIn(window, apiKey) {
  const saved = await window.evaluate(
    async (key) => window.api.saveCanopyCloudApiKey({ apiKey: key }),
    apiKey,
  );
  expect(saved.status.authenticated).toBe(true);
  await window.evaluate((eventName) => {
    window.dispatchEvent(new Event(eventName));
  }, CLOUD_ACCOUNT_CHANGED_EVENT);
}

async function showWorktree(window, app) {
  await app.openMainPage();
  await app.selectWorktree(WORKTREE_BRANCH);
  const panel = window.getByTestId('panel-content-chat');
  await expect(panel).toBeVisible();
  return panel;
}

async function openGatewayChat({ prefix, model }) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), `canopy-${prefix}-`));
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'claude',
    tabs: [
      {
        id: `${prefix}-chat`,
        title: 'Credits notice',
        model,
        llmProviderUsageLimitBanner: {
          provider: 'claude',
          message: "You've hit your usage limit.",
          detectedAt: Date.now() - 60_000,
          dismissKey: `${prefix}-${randomUUID()}`,
          resetsAt: Date.now() + 2 * 60 * 60 * 1000,
        },
      },
    ],
  });
  const authKey = `csk_${prefix.replaceAll('-', '_')}_${randomUUID()}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, authKey, {
    authUsage: { scenario: 'authed-low-usage' },
  });
  const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
    launchCanopy({
      userDataDir,
      env: {
        CANOPY_MOCK_API_KEY: authKey,
        CANOPY_E2E_CLOUD_BASE_URL: DEFAULT_MOCK_BASE_URL,
        CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
          'canopy-desktop-hosted-settings': false,
        }),
      },
    }),
  );
  const close = async () => {
    await closeCanopy(electronApp, userDataDir);
    await clearScenario(DEFAULT_MOCK_BASE_URL, authKey);
  };
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    const saved = await window.evaluate(async () => {
      const { organizationId } = await window.api.localModelGateway.read();
      const update = await window.api.localModelGateway.update({
        expectedOrganizationId: organizationId,
        expectedRevision: 'absent',
        baseUrl: 'https://openrouter.ai/api',
        enabled: true,
        models: [
          {
            id: 'gateway-sonnet-5-6',
            gatewayId: 'anthropic/claude-sonnet-5.6',
            label: 'Gateway Sonnet 5.6',
            harness: 'claude',
            contextWindow: 200_000,
            supportedThinkingLevels: [],
            toolSchemaProfile: 'standard',
          },
        ],
      });
      const connect = await window.api.localModelGateway.connect({
        expectedOrganizationId: organizationId,
        baseUrl: 'https://openrouter.ai/api',
        apiKey: 'sk-or-e2e-credits-notice',
      });
      return { update, connect };
    });
    expect(saved.update.ok).toBe(true);
    expect(saved.connect.value?.status).toBe('connected');
    const panel = await showWorktree(window, app);
    return { window, panel, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function llmActivity(marker, prefix) {
  const { activity } = await getScenarioActivity(DEFAULT_MOCK_BASE_URL, marker);
  return Object.entries(activity ?? {})
    .filter(([key]) => key.startsWith(prefix))
    .reduce((sum, [, count]) => sum + count, 0);
}

async function expectTurnOnGateway({ window, panel, gatewayId, reply }) {
  const marker = `Canopy-Ccredits-gateway-${randomUUID()}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: { steps: [{ text: reply, stopReason: 'end_turn' }] },
  });
  const composer = panel.getByRole('textbox').first();
  await composer.click();
  await composer.fill(`[${marker}] Keep going.`);
  await window.getByRole('button', { name: 'Send message' }).click();
  await expect
    .poll(
      async () =>
        (await getScenarioActivity(DEFAULT_MOCK_BASE_URL, marker)).activity[
          `llmModel:${gatewayId}`
        ] ?? 0,
      { timeout: 60_000 },
    )
    .toBeGreaterThan(0);
  await expect(panel.getByText(reply).first()).toBeVisible({
    timeout: 30_000,
  });
  await clearScenario(DEFAULT_MOCK_BASE_URL, marker);
}

test.describe('Credits notice', () => {
  test('a buyer buys, waits on the hand-off, checks again and sees the credits arrive', async () => {
    test.setTimeout(180_000);
    const cloudKey = `csk_credits_notice_buyer_${randomUUID()}`;
    await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKey, {
      cloud: { aiCreditsBalance: { credits: 0, eligible: false } },
    });
    const fixture = await openChat({
      prefix: 'credits-notice-buyer',
      providerType: 'claude',
      model: 'opus[1m]',
    });
    try {
      const { window, app, externalOpen } = fixture;
      await signIn(window, cloudKey);
      const panel = await showWorktree(window, app);
      const notice = panel.getByTestId('chat-input-no-billing-source-banner');
      const choose = notice.getByTestId(
        'chat-input-no-billing-source-provider-choice',
      );
      const dialog = window.getByTestId('switch-provider-dialog');
      const buy = dialog.getByTestId('provider-choice-action-credits');
      const checkAgain = notice.getByTestId(
        'chat-input-no-billing-source-get-credits-check-again',
      );
      const reopen = notice.getByTestId(
        'chat-input-no-billing-source-reopen-billing',
      );
      const connect = notice.getByTestId(
        'chat-input-no-billing-source-sign-in',
      );

      await expect(notice).toBeVisible({ timeout: 30_000 });
      await expect(notice).toHaveAttribute('data-notice-intent', 'attention');
      await expect(choose).toHaveText('Choose provider');
      await expect(connect).toHaveCount(0);
      await expect(notice.getByRole('button')).toHaveCount(1);
      await expect(notice).not.toContainText('Buy credits');
      await expect(notice).not.toContainText('Finish checkout in your browser');

      await choose.click();
      await expect(dialog).toBeVisible();
      await expect(buy).toHaveText('Buy credits');
      await expect(buy).toBeEnabled({ timeout: 15_000 });
      await expect(
        dialog.getByTestId('provider-choice-row-claude-badge'),
      ).toHaveCount(0);
      await expect(dialog.locator('[data-recommended="true"]')).toHaveCount(0);
      await expect(
        dialog.getByTestId('provider-choice-detail-credits'),
      ).toHaveText(/^Stays on \S.* after you buy credits$/);

      await buy.click();
      await expect.poll(() => externalOpen.opened.length).toBe(1);
      await expect(dialog).toHaveCount(0, { timeout: 15_000 });
      await expect(notice).toContainText('Finish checkout in your browser', {
        timeout: 15_000,
      });
      await expect(notice).toHaveAttribute('data-notice-intent', 'neutral');
      await expect(checkAgain).toBeVisible();
      await expect(
        notice.locator('[data-notice-actions="below"]'),
      ).toBeVisible();
      await expect(notice.getByRole('button')).toHaveCount(2);
      await expect(reopen).toHaveCount(0);
      await choose.click();
      await expect(dialog).toBeVisible();
      await expect(buy).toHaveText('Reopen billing');
      await window.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);

      await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKey, {
        cloud: { aiCreditsBalance: { credits: 16, eligible: true } },
      });
      await checkAgain.click();

      const card = panel.getByTestId('chat-input-ai-credits-active');
      await expect(
        card.getByTestId('chat-input-ai-credits-arrival'),
      ).toHaveText('16 AI Credits added.', { timeout: 15_000 });
      await expect(notice).toHaveCount(0);
      expect(externalOpen.opened.length).toBe(1);
    } finally {
      await fixture.close();
      await clearScenario(DEFAULT_MOCK_BASE_URL, cloudKey);
    }
  });

  test('a guest signs in before buying, and nothing opens billing', async () => {
    test.setTimeout(150_000);
    const deviceId = randomUUID();
    const guestToken = `csk_credits_notice_guest_${randomUUID()}`;
    await registerScenario(DEFAULT_MOCK_BASE_URL, `guest-device:${deviceId}`, {
      guestToken,
    });
    await registerScenario(DEFAULT_MOCK_BASE_URL, guestToken, {
      cloud: { aiCreditsBalance: { credits: 0, eligible: false } },
    });
    const fixture = await openChat({
      prefix: 'credits-notice-guest',
      providerType: 'claude',
      model: 'opus[1m]',
      env: { CANOPY_E2E_GUEST_MODE: 'on' },
      prepare: (userDataDir) => {
        writeFileSync(
          path.join(userDataDir, 'portal-state.json'),
          JSON.stringify({ version: 1, clientDeviceId: deviceId }),
        );
      },
    });
    try {
      const { window, app, externalOpen } = fixture;
      await expect
        .poll(
          async () =>
            (await window.evaluate(() => window.api.loadCanopyCloudAccount()))
              ?.credentialSource,
          { timeout: 30_000 },
        )
        .toBe('guest');
      const panel = await showWorktree(window, app);
      const notice = panel.getByTestId('chat-input-no-billing-source-banner');
      await expect(notice).toBeVisible({ timeout: 30_000 });
      await notice
        .getByTestId('chat-input-no-billing-source-provider-choice')
        .click();
      const buy = window
        .getByTestId('switch-provider-dialog')
        .getByTestId('provider-choice-action-credits');
      await expect(buy).toBeEnabled({ timeout: 15_000 });
      await expect(buy).toHaveText('Log in to buy credits');

      await buy.click();
      await expect(window.getByTestId('cloud-sync-modal')).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        notice.getByTestId(
          'chat-input-no-billing-source-get-credits-check-again',
        ),
      ).toHaveCount(0);
      expect(externalOpen.opened).toEqual([]);
    } finally {
      await fixture.close();
      await clearScenario(DEFAULT_MOCK_BASE_URL, guestToken);
      await clearScenario(DEFAULT_MOCK_BASE_URL, `guest-device:${deviceId}`);
    }
  });

  test("an organization member who can't fund the pool gets no purchase action", async () => {
    test.setTimeout(150_000);
    const fixture = await openChat({
      prefix: 'credits-notice-org-member',
      providerType: 'claude',
      model: 'opus[1m]',
      prepare: (userDataDir) =>
        markWorkspaceOrganizationOwned(userDataDir, CONTACT_ADMIN_ORG_ID),
    });
    try {
      const { window, app, externalOpen } = fixture;
      await signIn(window, CONTACT_ADMIN_KEY);
      await window.getByTestId('sidebar-context-row').click();
      await window
        .getByTestId(`sidebar-context-option-${CONTACT_ADMIN_ORG_ID}`)
        .click();
      const panel = await showWorktree(window, app);
      const availability = await window.evaluate(
        (scope) => window.api.loadNativeAiCreditsAvailability(scope),
        {
          kind: 'work',
          projectId: WORKSPACE_ID,
          worktreeId: WORKTREE_ID,
          chatId: 'credits-notice-org-member-chat',
        },
      );
      expect(availability.workOwner).toEqual({
        kind: 'organization',
        organizationId: CONTACT_ADMIN_ORG_ID,
      });
      const notice = panel.getByTestId('chat-input-no-billing-source-banner');
      await expect(notice).toBeVisible({ timeout: 30_000 });
      await expect(notice).not.toContainText('Buy credits');
      await notice
        .getByTestId('chat-input-no-billing-source-provider-choice')
        .click();
      const dialog = window.getByTestId('switch-provider-dialog');
      await expect(
        dialog.getByTestId('provider-choice-detail-credits'),
      ).toHaveText('Ask an org admin to raise your spending limit.', {
        timeout: 15_000,
      });
      await expect(
        dialog.getByTestId('provider-choice-action-credits'),
      ).toHaveCount(0);
      await expect(dialog).not.toContainText('Buy credits');
      expect(externalOpen.opened).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
  test('an AI gateway with a key is a Continue row that continues the chat on its model', async () => {
    test.setTimeout(180_000);
    const fixture = await openGatewayChat({
      prefix: 'credits-notice-gateway',
      model: 'opus[1m]',
    });
    try {
      const { window, panel } = fixture;
      const notice = panel.getByTestId('chat-input-usage-limit-banner');
      const choose = notice.getByTestId(
        'chat-input-usage-limit-provider-choice',
      );
      await expect(choose).toHaveText('Switch provider', { timeout: 30_000 });
      await choose.click();
      const dialog = window.getByTestId('switch-provider-dialog');
      const use = dialog.getByTestId('provider-choice-action-gateway');
      await expect(use).toHaveText('Continue', { timeout: 15_000 });
      await expect(
        dialog.getByTestId('provider-choice-detail-gateway'),
      ).toHaveText('Switches to Gateway Sonnet 5.6');
      const ready = dialog.getByTestId('provider-choice-group-ready');
      await expect(
        ready.getByTestId('provider-choice-row-gateway'),
      ).toBeVisible();
      await expect(
        ready.getByTestId('provider-choice-row-credits'),
      ).toHaveCount(0);
      const recommended = dialog.locator('[data-recommended="true"]');
      await expect(recommended).toHaveCount(1);
      await expect(recommended).toHaveAttribute(
        'data-testid',
        'provider-choice-action-codex',
      );

      await use.click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.getByTestId('chat-model-picker')).toContainText(
        'Gateway Sonnet 5.6',
        { timeout: 30_000 },
      );
      await expectTurnOnGateway({
        window,
        panel,
        gatewayId: 'anthropic/claude-sonnet-5.6',
        reply: 'Continued on the gateway.',
      });
    } finally {
      await fixture.close();
    }
  });

  test("a gateway route for the chat's own model stays on it and holds the only primary", async () => {
    test.setTimeout(180_000);
    const fixture = await openGatewayChat({
      prefix: 'credits-notice-gateway-same-model',
      model: 'sonnet',
    });
    try {
      const { window, panel } = fixture;
      const notice = panel.getByTestId('chat-input-usage-limit-banner');
      await notice
        .getByTestId('chat-input-usage-limit-provider-choice')
        .click({ timeout: 30_000 });
      const dialog = window.getByTestId('switch-provider-dialog');
      const use = dialog.getByTestId('provider-choice-action-gateway');
      await expect(use).toHaveText('Continue', { timeout: 15_000 });
      await expect(
        dialog.getByTestId('provider-choice-detail-gateway'),
      ).toHaveText('Stays on Sonnet 5.6');
      const recommended = dialog.locator('[data-recommended="true"]');
      await expect(recommended).toHaveCount(1);
      await expect(recommended).toHaveAttribute(
        'data-testid',
        'provider-choice-action-gateway',
      );

      await use.click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.getByTestId('chat-model-picker')).toContainText(
        'Gateway Sonnet 5.6',
        { timeout: 30_000 },
      );
      await expectTurnOnGateway({
        window,
        panel,
        gatewayId: 'anthropic/claude-sonnet-5.6',
        reply: 'Stayed on Sonnet through the gateway.',
      });
    } finally {
      await fixture.close();
    }
  });

  test('a signed-out chat with credits nobody chose shows No billing source and refuses the send', async () => {
    test.setTimeout(180_000);
    const cloudKey = `csk_credits_notice_signed_out_${randomUUID()}`;
    await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKey, {
      cloud: { aiCreditsBalance: { credits: 1234, eligible: true } },
    });
    const fixture = await openChat({
      prefix: 'credits-notice-signed-out',
      providerType: 'claude',
      model: 'opus[1m]',
      blocks: [{ type: 'text', text: 'Earlier reply on the subscription.' }],
    });
    const refusedMarker = `Canopy-Ccredits-signed-out-${randomUUID()}`;
    const creditsMarker = `Canopy-Ccredits-signed-out-ok-${randomUUID()}`;
    const reply = 'Running on AI Credits now.';
    try {
      const { window, app } = fixture;
      await window.evaluate(async () =>
        window.api.savePreferences({ aiCreditsRoutingMode: 'off' }),
      );
      await signIn(window, cloudKey);
      const panel = await showWorktree(window, app);
      const notice = panel.getByTestId('chat-input-no-billing-source-banner');
      const card = panel.getByTestId('chat-input-ai-credits-active');

      await expect(notice).toBeVisible({ timeout: 30_000 });
      await expect(notice).toContainText('This chat needs a provider');
      await expect(card).toHaveCount(0);

      await registerScenario(DEFAULT_MOCK_BASE_URL, refusedMarker, {
        llm: { steps: [{ text: 'Should never run.', stopReason: 'end_turn' }] },
      });
      const composer = panel.getByRole('textbox').first();
      await composer.click();
      await composer.fill(`[${refusedMarker}] Keep going.`);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(
        panel.getByText("You're signed out of Claude.").first(),
      ).toBeVisible({ timeout: 30_000 });
      await expect(composer).toContainText(refusedMarker, {
        timeout: 15_000,
      });
      expect(await llmActivity(refusedMarker, 'llmModel:')).toBe(0);
      expect(await llmActivity(refusedMarker, 'llmProxy:')).toBe(0);
      await expect(card).toHaveCount(0);
      await expect(notice).toBeVisible();

      const choose = notice.getByTestId(
        'chat-input-no-billing-source-provider-choice',
      );
      await choose.click();
      const continueWithCredits = window.getByTestId(
        'chat-input-no-billing-source-provider-choice-continue',
      );
      await expect(continueWithCredits).toHaveText('Continue with credits');
      await continueWithCredits.click();
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(notice).toHaveCount(0);
      await expect(panel.getByText("You're signed out of Claude.")).toHaveCount(
        0,
      );

      await registerScenario(DEFAULT_MOCK_BASE_URL, creditsMarker, {
        llm: { steps: [{ text: reply, stopReason: 'end_turn' }] },
      });
      await composer.click();
      await composer.fill(`[${creditsMarker}] Keep going.`);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect
        .poll(() => llmActivity(creditsMarker, 'llmProxy:'), {
          timeout: 60_000,
        })
        .toBeGreaterThan(0);
      await expect(panel.getByText(reply).first()).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await fixture.close();
      await clearScenario(DEFAULT_MOCK_BASE_URL, cloudKey);
      await clearScenario(DEFAULT_MOCK_BASE_URL, refusedMarker);
      await clearScenario(DEFAULT_MOCK_BASE_URL, creditsMarker);
    }
  });

  test('a signed-out chat at zero credits keeps its draft through Claude sign-in and sends once after switching to the subscription', async () => {
    test.setTimeout(180_000);
    const cloudKey = `csk_credits_notice_zero_${randomUUID()}`;
    await registerScenario(DEFAULT_MOCK_BASE_URL, cloudKey, {
      cloud: { aiCreditsBalance: { credits: 0, eligible: false } },
    });
    const fixture = await openChat({
      prefix: 'credits-notice-zero',
      providerType: 'claude',
      model: 'opus[1m]',
      blocks: [{ type: 'text', text: 'Earlier reply on AI Credits.' }],
      tab: {
        aiCreditsRouting: {
          active: true,
          scope: 'persistent',
          activatedAt: Date.now(),
        },
      },
      prepare: (userDataDir) =>
        writeFileSync(
          path.join(userDataDir, 'preferences.json'),
          JSON.stringify({
            version: 1,
            preferences: {
              lastChatBillingFramework: 'ai-credits',
              aiCreditsRoutingMode: 'off',
            },
          }),
        ),
    });
    const blockedMarker = `Canopy-Ccredits-zero-${randomUUID()}`;
    try {
      const { window, app } = fixture;
      await signIn(window, cloudKey);
      const panel = await showWorktree(window, app);
      const notice = panel.getByTestId('chat-input-no-billing-source-banner');
      const card = panel.getByTestId('chat-input-ai-credits-active');
      const modelChip = panel.getByTestId('chat-model-picker');

      await expect(notice).toBeVisible({ timeout: 30_000 });
      await expect(card).toHaveCount(0);
      await expect(modelChip).toHaveAttribute('data-unavailable', 'true');

      await registerScenario(DEFAULT_MOCK_BASE_URL, blockedMarker, {
        llm: {
          steps: [
            { text: 'Sent on the subscription.', stopReason: 'end_turn' },
          ],
        },
      });
      const composer = panel.getByRole('textbox').first();
      const draft = `[${blockedMarker}] Keep going.`;
      await composer.click();
      await composer.fill(draft);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(window.getByRole('dialog')).toBeVisible({
        timeout: 15_000,
      });
      await expect(composer).toHaveText(draft);
      expect(await llmActivity(blockedMarker, 'llmModel:')).toBe(0);
      expect(await llmActivity(blockedMarker, 'llmProxy:')).toBe(0);
      await expect(card).toHaveCount(0);

      const list = window.getByRole('dialog');
      await list.getByTestId('provider-choice-action-claude').click();
      const signInModal = window.getByTestId('auth-login-modal');
      await expect(signInModal).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId('switch-provider-dialog')).toHaveCount(0);
      await expect
        .poll(() =>
          window
            .getByRole('dialog', { name: 'Connect Claude' })
            .evaluate((dialog) => dialog.contains(document.activeElement)),
        )
        .toBe(true);
      await expect(
        signInModal.getByTestId('auth-login-status'),
      ).not.toContainText('Checking your', { timeout: 15_000 });
      await expect(notice).toBeVisible({ timeout: 15_000 });
      await expect(signInModal).toHaveCount(1);

      await registerScenario(DEFAULT_MOCK_BASE_URL, fixture.authKey, {
        authUsage: { scenario: 'authed-low-usage' },
      });
      await window.keyboard.press('Escape');
      await expect(signInModal).toHaveCount(0);
      await expect(window.getByTestId('switch-provider-dialog')).toHaveCount(0);
      await expect(notice).toHaveCount(0, { timeout: 30_000 });
      await expect(modelChip).not.toHaveAttribute('data-unavailable', 'true');
      await expect(composer).toHaveText(draft);
      const nativeBeforeSend = await llmActivity(blockedMarker, 'llmModel:');
      const proxyBeforeSend = await llmActivity(blockedMarker, 'llmProxy:');
      expect(nativeBeforeSend).toBe(0);
      expect(proxyBeforeSend).toBe(0);

      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(
        panel.getByText("AI Credits can't pay for this message").first(),
      ).toBeVisible();
      await expect(composer).toHaveText(draft);
      expect(await llmActivity(blockedMarker, 'llmModel:')).toBe(0);
      expect(await llmActivity(blockedMarker, 'llmProxy:')).toBe(0);

      await modelChip.click();
      const credits = window.getByTestId('chat-billing-framework');
      await expect(credits).toHaveAttribute('aria-checked', 'true');
      await credits.click();
      await expect(credits).toBeHidden();
      await expect(composer).toHaveText(draft);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect
        .poll(async () => llmActivity(blockedMarker, 'llmModel:'), {
          timeout: 60_000,
        })
        .toBe(nativeBeforeSend + 1);
      expect(await llmActivity(blockedMarker, 'llmProxy:')).toBe(
        proxyBeforeSend,
      );
    } finally {
      await fixture.close();
      await clearScenario(DEFAULT_MOCK_BASE_URL, cloudKey);
      await clearScenario(DEFAULT_MOCK_BASE_URL, blockedMarker);
    }
  });
});
