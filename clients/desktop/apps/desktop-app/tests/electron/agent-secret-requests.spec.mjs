import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import {
  registerScenario,
  createApprovalTestDataDir,
  seedWorkspaceApprovals,
  seedWorktreeChat,
  DEFAULT_MOCK_BASE_URL,
} from './seeders/index.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const WORKTREE_BRANCH = 'demo-main';
const MARKER = 'Canopy-CSECRETREQ';
const REQUEST_TOOL = 'mcp__canopy__RequestSecrets';
const FOLLOW_UP = 'Both secrets are available by name now';
const CANARY = `canary-${process.pid}-7f3e1b29-long-value`;
const SHORT_CANARY = 'cnr5x';
const CANARY_FORMS = (value) => [
  value,
  Buffer.from(value).toString('base64'),
  Buffer.from(value).toString('base64url'),
  Buffer.from(value).toString('hex'),
  encodeURIComponent(value),
];

function* filesUnder(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) yield* filesUnder(full);
    else if (entry.isFile()) yield full;
  }
}

const probeCommand = (label, name) =>
  `echo "${label}_$( [ -n "$${name}" ] && echo SET || echo NONE )_\${#${name}}"`;

const slowProbeCommand = (label, name) =>
  `${probeCommand(label, name)}; sleep 5`;

const codexCommand = (cmd, yieldMs = 10_000) => ({
  toolCalls: [{ name: 'exec_command', input: { cmd, yield_time_ms: yieldMs } }],
  stopReason: 'tool_use',
});

const codexRequest = (name) => ({
  toolCalls: [
    {
      name: 'canopy_request_secrets',
      input: {
        reason: 'Run the checkout integration tests.',
        secrets: [{ name, label: name }],
      },
    },
  ],
  stopReason: 'tool_use',
});

const codexChat = (id, title) => ({
  id,
  title,
  providerType: 'codex',
  model: 'gpt-5.5',
  messages: [],
});

async function startCodexSecretChat({ marker, steps, observers }) {
  const userDataDir = createApprovalTestDataDir('canopy-codex-secret-');
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorkspaceApprovals({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    defaultMode: 'full-access',
  });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'codex',
    activeTabId: 't1',
    tabs: [codexChat('t1', 'Chat'), codexChat('t2', 'Another chat')],
  });
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: {
      requestTextObservers: observers,
      steps,
    },
  });
  const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
    launchCanopy({ userDataDir }),
  );
  const app = await electronApp.firstWindow();
  const driver = new CanopyAppDriver(app);
  await driver.waitForShell({ timeout: 30_000 });
  await driver.openMainPage();
  await driver.selectWorktree(WORKTREE_BRANCH);
  const panel = app.getByTestId('panel-content-chat');
  return {
    app,
    electronApp,
    panel,
    chip: app.getByTestId('chat-secrets'),
    say: async (tag, text) => {
      const composer = app.getByRole('textbox').first();
      await composer.click();
      await composer.fill(`[${marker}] ${text} [Canopy-Mock-Request:${tag}]`);
      await app.getByRole('button', { name: 'Send message' }).click();
    },
    reply: (text) =>
      expect(panel.getByText(text).first()).toBeVisible({ timeout: 120_000 }),
    counters: () => mockCounters(marker),
    closed: async () => {
      await closeCanopy(electronApp, userDataDir);
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

async function provideSecret(app, name, value) {
  await expect(app.getByTestId('chat-secret-request-prompt')).toBeVisible({
    timeout: 120_000,
  });
  await app.getByTestId(`chat-secret-request-input-${name}`).fill(value);
  await app.getByTestId('chat-secret-request-provide').click();
}

async function revokeSecret(app, name) {
  await app.getByTestId('chat-secrets-chip').click();
  const popover = app.getByTestId('chat-secrets-popover');
  await popover.getByRole('button', { name: `Revoke ${name}` }).click();
  await expect(popover).toContainText('No secrets.');
  await app.keyboard.press('Escape');
}

test.describe('agent secret requests', () => {
  test('a person provides secrets to a live Claude turn without any value reaching the model, the transcript or disk', async () => {
    test.setTimeout(240_000);
    const userDataDir = createApprovalTestDataDir(
      'canopy-agent-secret-requests-',
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    seedWorkspaceApprovals({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      defaultMode: 'ask',
    });
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat' }],
    });

    const observers = [
      ...CANARY_FORMS(CANARY).map((text, index) => ({
        key: `canary-long-${index}`,
        text,
      })),
      ...CANARY_FORMS(SHORT_CANARY).map((text, index) => ({
        key: `canary-short-${index}`,
        text,
      })),
      { key: 'tool-advertised', scope: 'tools', text: REQUEST_TOOL },
      { key: 'result-provided', text: 'STRIPE_SECRET_KEY' },
      { key: 'result-usage', text: 'Values are hidden from you' },
    ];
    await registerScenario(DEFAULT_MOCK_BASE_URL, MARKER, {
      llm: {
        requestTextObservers: observers,
        steps: [
          {
            toolCalls: [
              {
                name: REQUEST_TOOL,
                input: {
                  reason: 'Run the checkout integration tests.',
                  secrets: [
                    { name: 'STRIPE_SECRET_KEY', label: 'Stripe secret key' },
                    { name: 'SHORT_PIN', label: 'PIN' },
                  ],
                },
              },
            ],
            stopReason: 'tool_use',
          },
          { text: FOLLOW_UP, stopReason: 'end_turn' },
        ],
      },
    });

    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({
        userDataDir,
      }),
    );
    let closed = false;
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);

      const panel = window.getByTestId('panel-content-chat');
      await expect(panel).toBeVisible();
      const composer = window.getByRole('textbox').first();
      await composer.click();
      await composer.fill(`[${MARKER}] Run the checkout tests.`);
      await window.getByRole('button', { name: 'Send message' }).click();

      const form = window.getByTestId('chat-secret-request-prompt');
      await expect(form).toBeVisible({ timeout: 90_000 });
      await expect(form).toContainText('Claude needs 2 secrets');
      await expect(form).toContainText('Run the checkout integration tests.');
      const longField = window.getByTestId(
        'chat-secret-request-input-STRIPE_SECRET_KEY',
      );
      await expect(longField).toHaveAttribute('type', 'password');
      await longField.fill(CANARY);
      await window
        .getByTestId('chat-secret-request-input-SHORT_PIN')
        .fill(SHORT_CANARY);
      await expect(form).toContainText('Short values may not be redacted');
      await window.getByTestId('chat-secret-request-provide').click();

      await expect(panel.getByText(FOLLOW_UP).first()).toBeVisible({
        timeout: 90_000,
      });
      await expect(form).toBeHidden();
      await openCompactRun(panel, /^Requested secrets$/);
      await expect(
        panel.getByTestId('request-secrets-status').first(),
      ).toHaveText('Provided 2 of 2');
      await expect(panel).not.toContainText(CANARY);
      await expect(panel).not.toContainText(SHORT_CANARY);

      const chip = window.getByTestId('chat-secrets-chip');
      await expect(chip).toContainText('2 secrets');
      await chip.click();
      const popover = window.getByTestId('chat-secrets-popover');
      await expect(popover).toContainText('STRIPE_SECRET_KEY');
      await expect(popover).toContainText('SHORT_PIN');
      await expect(popover).not.toContainText(CANARY);
      await popover.getByRole('button', { name: 'Revoke SHORT_PIN' }).click();
      await expect(popover).not.toContainText('SHORT_PIN');
      await window.keyboard.press('Escape');
      await expect(chip).toContainText('1 secret');

      const activity = await fetch(
        `${DEFAULT_MOCK_BASE_URL}/__mock/activity/${encodeURIComponent(MARKER)}`,
      ).then((response) => response.json());
      const counters = activity.activity ?? {};
      expect(counters['llmObserved:tool-advertised']).toBeGreaterThan(0);
      expect(counters['llmObserved:result-provided']).toBeGreaterThan(0);
      expect(counters['llmObserved:result-usage']).toBeGreaterThan(0);
      for (const observer of observers.filter((entry) =>
        entry.key.startsWith('canary-'),
      ))
        expect(counters[`llmObserved:${observer.key}`] ?? 0).toBe(0);

      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      closed = true;

      const forms = [...CANARY_FORMS(CANARY), ...CANARY_FORMS(SHORT_CANARY)];
      let scanned = 0;
      for (const file of filesUnder(userDataDir)) {
        if (statSync(file).size > 64 * 1024 * 1024) continue;
        const text = readFileSync(file).toString('latin1');
        scanned += 1;
        for (const form of forms)
          expect(text.includes(form), `${form} in ${file}`).toBe(false);
      }
      expect(scanned).toBeGreaterThan(0);
    } finally {
      if (!closed) await closeCanopy(electronApp, userDataDir);
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('Stop cancels a waiting request so no late answer can store a value', async () => {
    test.setTimeout(240_000);
    const marker = 'Canopy-CSECRETSTOP';
    const userDataDir = createApprovalTestDataDir('canopy-agent-secret-stop-');
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    seedWorkspaceApprovals({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      defaultMode: 'ask',
    });
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat' }],
    });
    await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
      llm: {
        steps: [
          {
            toolCalls: [
              {
                name: REQUEST_TOOL,
                input: {
                  reason: 'Run the checkout integration tests.',
                  secrets: [
                    { name: 'STRIPE_SECRET_KEY', label: 'Stripe secret key' },
                  ],
                },
              },
            ],
            stopReason: 'tool_use',
          },
          { text: 'unused', stopReason: 'end_turn' },
        ],
      },
    });
    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({
        userDataDir,
      }),
    );
    let closed = false;
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      const composer = window.getByRole('textbox').first();
      await composer.click();
      await composer.fill(`[${marker}] Run the checkout tests.`);
      await window.getByRole('button', { name: 'Send message' }).click();

      const form = window.getByTestId('chat-secret-request-prompt');
      await expect(form).toBeVisible({ timeout: 90_000 });
      await window
        .getByTestId('chat-secret-request-input-STRIPE_SECRET_KEY')
        .fill(CANARY);
      await window.getByTestId('chat-secret-request-close').click();
      await expect(form).toBeHidden();
      const pending = window.getByRole('button', { name: /^Question/ });
      await expect(pending).toHaveCount(1);
      await window
        .locator(
          'button[aria-label^="Stop"]:not([aria-label="Stop recording"])',
        )
        .first()
        .click();

      await expect(pending).toHaveCount(0, { timeout: 30_000 });
      await expect(form).toBeHidden();
      await expect(window.getByTestId('chat-secrets-chip')).toHaveCount(0);

      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      closed = true;
      for (const file of filesUnder(userDataDir)) {
        if (statSync(file).size > 64 * 1024 * 1024) continue;
        const text = readFileSync(file).toString('latin1');
        for (const form of CANARY_FORMS(CANARY))
          expect(text.includes(form), `${form} in ${file}`).toBe(false);
      }
    } finally {
      if (!closed) await closeCanopy(electronApp, userDataDir);
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("in Full access a Claude chat's own commands read a provided secret until it is revoked", async () => {
    test.setTimeout(300_000);
    const marker = 'Canopy-CSECRETAMBIENT';
    const userDataDir = createApprovalTestDataDir(
      'canopy-agent-secret-ambient-',
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    seedWorkspaceApprovals({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      defaultMode: 'full-access',
    });
    seedWorktreeChat({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [{ id: 't1', title: 'Chat' }],
    });
    const probe =
      'echo "AMBIENT_$( [ -n "$STRIPE_SECRET_KEY" ] && echo SET || echo NONE )_${#STRIPE_SECRET_KEY}"';
    const observers = [
      ...CANARY_FORMS(CANARY).map((text, index) => ({
        key: `canary-long-${index}`,
        text,
      })),
      { key: 'ambient-set', text: `AMBIENT_SET_${CANARY.length}` },
      { key: 'ambient-none', text: 'AMBIENT_NONE_0' },
    ];
    await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
      llm: {
        requestTextObservers: observers,
        steps: [
          {
            toolCalls: [
              {
                name: REQUEST_TOOL,
                input: {
                  reason: 'Run the checkout integration tests.',
                  secrets: [
                    { name: 'STRIPE_SECRET_KEY', label: 'Stripe secret key' },
                  ],
                },
              },
            ],
            stopReason: 'tool_use',
          },
          {
            toolCalls: [{ name: 'Bash', input: { command: probe } }],
            stopReason: 'tool_use',
          },
          { text: 'The key is in my commands', stopReason: 'end_turn' },
          {
            toolCalls: [{ name: 'Bash', input: { command: probe } }],
            stopReason: 'tool_use',
          },
          { text: 'The key is gone', stopReason: 'end_turn' },
        ],
      },
    });
    const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
      launchCanopy({
        userDataDir,
      }),
    );
    let closed = false;
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await app.selectWorktree(WORKTREE_BRANCH);
      const panel = window.getByTestId('panel-content-chat');
      const composer = window.getByRole('textbox').first();
      await composer.click();
      await composer.fill(`[${marker}] Run the checkout tests.`);
      await window.getByRole('button', { name: 'Send message' }).click();

      const form = window.getByTestId('chat-secret-request-prompt');
      await expect(form).toBeVisible({ timeout: 90_000 });
      await expect(form).toContainText(
        "In Full access, the agent's commands can print this value.",
      );
      await window
        .getByTestId('chat-secret-request-input-STRIPE_SECRET_KEY')
        .fill(CANARY);
      await window.getByTestId('chat-secret-request-provide').click();
      await expect(
        panel.getByText('The key is in my commands').first(),
      ).toBeVisible({
        timeout: 120_000,
      });

      const chip = window.getByTestId('chat-secrets-chip');
      await expect(chip).toContainText('1 secret');
      await chip.click();
      const popover = window.getByTestId('chat-secrets-popover');
      await expect(popover).toContainText('STRIPE_SECRET_KEY');
      await expect(window.getByTestId('chat-secrets-ambient')).toContainText(
        "In Full access, the agent's commands can print these.",
      );
      await popover
        .getByRole('button', { name: 'Revoke STRIPE_SECRET_KEY' })
        .click();
      await expect(popover).toContainText('No secrets.');
      await window.keyboard.press('Escape');
      await expect(chip).toBeHidden();

      await composer.click();
      await composer.fill('Check the key again.');
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(panel.getByText('The key is gone').first()).toBeVisible({
        timeout: 120_000,
      });

      const activity = await fetch(
        `${DEFAULT_MOCK_BASE_URL}/__mock/activity/${encodeURIComponent(marker)}`,
      ).then((response) => response.json());
      const counters = activity.activity ?? {};
      expect(counters['llmObserved:ambient-set']).toBeGreaterThan(0);
      expect(counters['llmObserved:ambient-none']).toBeGreaterThan(0);
      for (const observer of observers.filter((entry) =>
        entry.key.startsWith('canary-'),
      ))
        expect(counters[`llmObserved:${observer.key}`] ?? 0).toBe(0);

      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      closed = true;
      for (const file of filesUnder(userDataDir)) {
        if (statSync(file).size > 64 * 1024 * 1024) continue;
        const text = readFileSync(file).toString('latin1');
        for (const form of CANARY_FORMS(CANARY))
          expect(text.includes(form), `${form} in ${file}`).toBe(false);
      }
    } finally {
      if (!closed) await closeCanopy(electronApp, userDataDir);
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("a Codex chat's commands read a secret provided mid-reply from the next message, and stop once it is revoked", async () => {
    test.setTimeout(420_000);
    const { app, chip, closed, counters, panel, reply, say } =
      await startCodexSecretChat({
        marker: 'Canopy-CSECRETNEXT',
        steps: [
          codexCommand(probeCommand('FIRST', 'STRIPE_SECRET_KEY')),
          codexRequest('STRIPE_SECRET_KEY'),
          codexCommand(probeCommand('SAME_REPLY', 'STRIPE_SECRET_KEY')),
          { text: 'Got the key name', stopReason: 'end_turn' },
          codexCommand(slowProbeCommand('SECOND', 'STRIPE_SECRET_KEY')),
          { text: 'Running with the new key', stopReason: 'end_turn' },
          codexCommand(probeCommand('THIRD', 'STRIPE_SECRET_KEY')),
          { text: 'The key is gone', stopReason: 'end_turn' },
        ],
        observers: [
          { key: 'first', text: 'FIRST_NONE_0' },
          { key: 'same-reply', text: 'SAME_REPLY_NONE_0' },
          { key: 'second', text: `SECOND_SET_${CANARY.length}` },
          { key: 'third', text: 'THIRD_NONE_0' },
          { key: 'history', requestTag: 'second', text: 'Got the key name' },
          { key: 'value', text: CANARY },
        ],
      });
    try {
      const notice = app.getByTestId('chat-secrets-restart-notice');
      await say('first', 'Run the checkout tests.');
      await provideSecret(app, 'STRIPE_SECRET_KEY', CANARY);
      await expect(chip).toHaveAttribute('data-ambient', 'next-message', {
        timeout: 30_000,
      });
      await expect(chip).toContainText('from your next message');
      await reply('Got the key name');
      await expect(chip).toHaveAttribute('data-ambient', 'next-message');
      await expect(notice).toHaveCount(0);

      await say('second', 'Carry on.');
      await expect(chip).toHaveAttribute('data-ambient', 'live', {
        timeout: 60_000,
      });
      await expect(panel.getByText('Running with the new key')).toHaveCount(0);
      await reply('Running with the new key');
      await expect(panel.getByText('Got the key name').first()).toBeVisible();
      await expect(chip).toHaveAttribute('data-ambient', 'next-message');
      await expect(chip).toContainText('from your next message');
      await expect(notice).toHaveCount(0);

      await revokeSecret(app, 'STRIPE_SECRET_KEY');
      await expect(chip).toHaveCount(0);
      await say('third', 'Once more.');
      await reply('The key is gone');
      await expect(chip).toHaveCount(0);

      const seen = await counters();
      for (const key of ['first', 'same-reply', 'second', 'third', 'history'])
        expect(seen[`llmObserved:${key}`] ?? 0, key).toBeGreaterThan(0);
      expect(seen['llmObserved:value'] ?? 0).toBe(0);
    } finally {
      await closed();
    }
  });

  test('a secret provided while a command of an earlier reply still runs reaches the next message', async () => {
    test.setTimeout(420_000);
    const { app, chip, closed, counters, panel, reply, say } =
      await startCodexSecretChat({
        marker: 'Canopy-CSECRETLEFT',
        steps: [
          codexCommand('echo LEFT_RUNNING; sleep 240', 500),
          codexRequest('STRIPE_SECRET_KEY'),
          { text: 'Got the key name', stopReason: 'end_turn' },
          codexCommand(slowProbeCommand('SECOND', 'STRIPE_SECRET_KEY')),
          { text: 'Running with the new key', stopReason: 'end_turn' },
        ],
        observers: [
          { key: 'second', text: `SECOND_SET_${CANARY.length}` },
          { key: 'history', requestTag: 'second', text: 'Got the key name' },
        ],
      });
    try {
      await say('first', 'Start the server.');
      await provideSecret(app, 'STRIPE_SECRET_KEY', CANARY);
      await reply('Got the key name');
      await expect(chip).toHaveAttribute('data-ambient', 'next-message');
      await say('second', 'Carry on.');
      await expect(chip).toHaveAttribute('data-ambient', 'live', {
        timeout: 60_000,
      });
      await expect(panel.getByText('Running with the new key')).toHaveCount(0);
      await reply('Running with the new key');
      await expect(panel.getByText('Got the key name').first()).toBeVisible();
      await expect(chip).toHaveAttribute('data-ambient', 'next-message');
      const seen = await counters();
      for (const key of ['second', 'history'])
        expect(seen[`llmObserved:${key}`] ?? 0, key).toBeGreaterThan(0);
    } finally {
      await closed();
    }
  });

  test('another Codex chat still answers while a secret is kept only for this session', async () => {
    test.setTimeout(420_000);
    const { app, closed, electronApp, reply, say } = await startCodexSecretChat(
      {
        marker: 'Canopy-CSECRETSESSION',
        steps: [
          codexRequest('STRIPE_SECRET_KEY'),
          { text: 'Got the key name', stopReason: 'end_turn' },
        ],
        observers: [],
      },
    );
    const otherMarker = 'Canopy-CSECRETOTHER';
    await registerScenario(DEFAULT_MOCK_BASE_URL, otherMarker, {
      llm: {
        requestTextObservers: [
          { key: 'no-value', text: 'OTHER_NONE_0' },
          { key: 'value', text: CANARY },
        ],
        steps: [
          codexCommand(probeCommand('OTHER', 'STRIPE_SECRET_KEY')),
          { text: 'The other chat answered', stopReason: 'end_turn' },
        ],
      },
    });
    try {
      await electronApp.evaluate(({ safeStorage }) => {
        safeStorage.isEncryptionAvailable = () => false;
        if (safeStorage.getSelectedStorageBackend)
          safeStorage.getSelectedStorageBackend = () => 'basic_text';
      });
      await say('first', 'Run the checkout tests.');
      await expect(app.getByTestId('chat-secret-request-prompt')).toContainText(
        'Only available in this session.',
        { timeout: 120_000 },
      );
      await provideSecret(app, 'STRIPE_SECRET_KEY', CANARY);
      await reply('Got the key name');

      await app.getByTestId('panel-tab-panel-chat-t2').click();
      const other = app
        .locator('[data-testid="panel-content-chat"]:visible')
        .first();
      await expect(other.getByText('Got the key name')).toHaveCount(0);
      const composer = other.getByRole('textbox').first();
      await composer.click();
      await composer.fill(`[${otherMarker}] Say hello.`);
      await other.getByRole('button', { name: 'Send message' }).click();
      await expect(
        other.getByText('The other chat answered').first(),
      ).toBeVisible({ timeout: 120_000 });
      const seen = await mockCounters(otherMarker);
      expect(seen['llmObserved:no-value'] ?? 0).toBeGreaterThan(0);
      expect(seen['llmObserved:value'] ?? 0).toBe(0);
    } finally {
      await closed();
    }
  });

  test('a second secret in a Codex chat reaches the next message alongside the first without a restart', async () => {
    test.setTimeout(420_000);
    const secondValue = `second-key-${process.pid}-44bc`;
    const { app, chip, closed, counters, panel, reply, say } =
      await startCodexSecretChat({
        marker: 'Canopy-CSECRETADDED',
        steps: [
          codexRequest('STRIPE_SECRET_KEY'),
          { text: 'Got the first name', stopReason: 'end_turn' },
          codexRequest('SENTRY_DSN'),
          codexCommand(
            [
              probeCommand('FIRST_KEY', 'STRIPE_SECRET_KEY'),
              probeCommand('SECOND', 'SENTRY_DSN'),
            ].join('; '),
          ),
          { text: 'Got the second name', stopReason: 'end_turn' },
          codexCommand(
            [
              probeCommand('BOTH', 'STRIPE_SECRET_KEY'),
              slowProbeCommand('THIRD', 'SENTRY_DSN'),
            ].join('; '),
          ),
          { text: 'Running with the new environment', stopReason: 'end_turn' },
        ],
        observers: [
          { key: 'first-key', text: `FIRST_KEY_SET_${CANARY.length}` },
          { key: 'second', text: 'SECOND_NONE_0' },
          { key: 'both', text: `BOTH_SET_${CANARY.length}` },
          { key: 'value', text: CANARY },
          { key: 'second-value', text: secondValue },
          { key: 'history', requestTag: 'third', text: 'Got the first name' },
          { key: 'third', text: `THIRD_SET_${secondValue.length}` },
        ],
      });
    try {
      const notice = app.getByTestId('chat-secrets-restart-notice');
      await say('first', 'Run the checkout tests.');
      await provideSecret(app, 'STRIPE_SECRET_KEY', CANARY);
      await reply('Got the first name');
      await say('second', 'Report errors too.');
      await expect(
        app.getByTestId('chat-secret-request-input-SENTRY_DSN'),
      ).toBeVisible({ timeout: 120_000 });
      await expect(chip).toHaveAttribute('data-ambient', 'live');
      await provideSecret(app, 'SENTRY_DSN', secondValue);
      await reply('Got the second name');

      await expect(notice).toHaveCount(0);
      await expect(chip).toHaveAttribute('data-ambient', 'next-message');

      await say('third', 'Carry on.');
      await expect(chip).toHaveAttribute('data-ambient', 'live', {
        timeout: 60_000,
      });
      await expect(
        panel.getByText('Running with the new environment'),
      ).toHaveCount(0);
      await reply('Running with the new environment');
      await expect(panel.getByText('Got the first name').first()).toBeVisible();
      await expect(chip).toHaveAttribute('data-ambient', 'next-message');
      await expect(notice).toBeHidden();
      const seen = await counters();
      for (const key of ['first-key', 'second', 'both', 'third', 'history'])
        expect(seen[`llmObserved:${key}`] ?? 0, key).toBeGreaterThan(0);
      expect(seen['llmObserved:value'] ?? 0).toBe(0);
      expect(seen['llmObserved:second-value'] ?? 0).toBe(0);
    } finally {
      await closed();
    }
  });
});

const RUN_COMMAND =
  'printf "%s\\n" "$STRIPE"; printf %s "$STRIPE" | base64; printf "pin:%s\\n" "$PIN"';
const USE_DONE = 'The secrets were used by name';

function requestStep() {
  return {
    toolCalls: [
      {
        name: REQUEST_TOOL,
        input: {
          reason: 'Run the checkout integration tests.',
          secrets: [
            { name: 'STRIPE_SECRET_KEY', label: 'Stripe secret key' },
            { name: 'SHORT_PIN', label: 'PIN' },
          ],
        },
      },
    ],
    stopReason: 'tool_use',
  };
}

function writeStep() {
  return {
    toolCalls: [
      {
        name: 'mcp__canopy__WriteSecretsFile',
        input: {
          path: '.env.local',
          format: 'dotenv',
          entries: { STRIPE_SECRET_KEY: 'STRIPE_SECRET_KEY' },
        },
      },
    ],
    stopReason: 'tool_use',
  };
}

function runStep() {
  return {
    toolCalls: [
      {
        name: 'mcp__canopy__RunWithSecrets',
        input: {
          command: RUN_COMMAND,
          env: { STRIPE: 'STRIPE_SECRET_KEY', PIN: 'SHORT_PIN' },
        },
      },
    ],
    stopReason: 'tool_use',
  };
}

async function startSecretChat({ marker, mode, steps, observers }) {
  const userDataDir = createApprovalTestDataDir('canopy-agent-secret-use-');
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  seedWorkspaceApprovals({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    defaultMode: mode,
  });
  seedWorktreeChat({
    userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'claude',
    tabs: [{ id: 't1', title: 'Chat' }],
  });
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: { requestTextObservers: observers, steps },
  });
  const { electronApp } = await withBundledBinaryOverridesScrubbed(() =>
    launchCanopy({
      userDataDir,
    }),
  );
  const window = await electronApp.firstWindow();
  const app = new CanopyAppDriver(window);
  await app.waitForShell({ timeout: 30_000 });
  await app.openMainPage();
  await app.selectWorktree(WORKTREE_BRANCH);
  const composer = window.getByRole('textbox').first();
  await composer.click();
  await composer.fill(`[${marker}] Run the checkout tests.`);
  await window.getByRole('button', { name: 'Send message' }).click();
  const form = window.getByTestId('chat-secret-request-prompt');
  await expect(form).toBeVisible({ timeout: 90_000 });
  await window
    .getByTestId('chat-secret-request-input-STRIPE_SECRET_KEY')
    .fill(CANARY);
  await window
    .getByTestId('chat-secret-request-input-SHORT_PIN')
    .fill(SHORT_CANARY);
  await window.getByTestId('chat-secret-request-provide').click();
  return { userDataDir, electronApp, window };
}

async function turnOfHeader(scope, header) {
  const turnId = await header.evaluate((button) => {
    const sticky = button.closest('[data-sticky-user-message-id]');
    if (sticky) return sticky.getAttribute('data-sticky-user-message-id');
    const group = button.closest('[data-chat-turn-group]');
    return group ? group.getAttribute('data-chat-turn-group') : null;
  });
  if (!turnId) throw new Error('Opened turn header is not tied to a turn.');
  return scope.locator(
    `[data-chat-turn-group="${turnId.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"]`,
  );
}

async function openCompactRun(scope, lineName) {
  const turn = scope
    .getByTestId('turn-work-header')
    .getByRole('button', { name: /^Agent steps/ })
    .last();
  await expect(turn).toBeVisible();
  if ((await turn.getAttribute('aria-expanded')) === 'false') {
    await turn.click();
  }
  await expect(turn).toHaveAttribute('aria-expanded', 'true');
  const line = (await turnOfHeader(scope, turn))
    .getByTestId('chat-tool-step-group')
    .getByRole('button', { name: lineName });
  await expect(line).toBeVisible();
  if ((await line.getAttribute('aria-expanded')) === 'false') {
    await line.click();
  }
  await expect(line).toHaveAttribute('aria-expanded', 'true');
}

async function expandSteps(panel) {
  await openCompactRun(panel, /ran \d+ commands?/);
}

async function mockCounters(marker) {
  const activity = await fetch(
    `${DEFAULT_MOCK_BASE_URL}/__mock/activity/${encodeURIComponent(marker)}`,
  ).then((response) => response.json());
  return activity.activity ?? {};
}

function expectNoCanaryOnDisk(userDataDir) {
  const forms = [...CANARY_FORMS(CANARY), ...CANARY_FORMS(SHORT_CANARY)];
  let scanned = 0;
  let secretsFile = null;
  for (const file of filesUnder(userDataDir)) {
    if (path.basename(file) === '.env.local') {
      secretsFile = file;
      continue;
    }
    if (statSync(file).size > 64 * 1024 * 1024) continue;
    const text = readFileSync(file).toString('latin1');
    scanned += 1;
    for (const form of forms)
      expect(text.includes(form), `${form} in ${file}`).toBe(false);
  }
  expect(scanned).toBeGreaterThan(0);
  expect(secretsFile).not.toBeNull();
  expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
  expect(readFileSync(secretsFile, 'utf8')).toBe(
    `STRIPE_SECRET_KEY='${CANARY}'\n`,
  );
}

test.describe('agent secret use', () => {
  test('Ask mode approves each use, and the command output and file reach the model only as names', async () => {
    test.setTimeout(300_000);
    const marker = 'Canopy-CSECRETUSE-ASK';
    const observers = [
      ...CANARY_FORMS(CANARY).map((text, index) => ({
        key: `canary-long-${index}`,
        text,
      })),
      ...CANARY_FORMS(SHORT_CANARY).map((text, index) => ({
        key: `canary-short-${index}`,
        text,
      })),
      { key: 'run-advertised', scope: 'tools', text: 'RunWithSecrets' },
      {
        key: 'write-advertised',
        scope: 'tools',
        text: 'mcp__canopy__WriteSecretsFile',
      },
      { key: 'run-redacted', text: '[secret:STRIPE_SECRET_KEY]' },
      { key: 'pin-redacted', text: 'pin:[secret:SHORT_PIN]' },
      { key: 'write-result', text: 'gitExcluded' },
    ];
    const { userDataDir, electronApp, window } = await startSecretChat({
      marker,
      mode: 'ask',
      observers,
      steps: [
        requestStep(),
        runStep(),
        writeStep(),
        { text: USE_DONE, stopReason: 'end_turn' },
      ],
    });
    let closed = false;
    try {
      const card = window.getByTestId('tool-approval-card');
      await expect(card).toBeVisible({ timeout: 90_000 });
      await expect(card).toContainText('Run a command with secrets?');
      const details = window.getByTestId('tool-approval-secret-use-details');
      await expect(details).toContainText('STRIPE_SECRET_KEY');
      await expect(details).toContainText('SHORT_PIN');
      await expect(card).not.toContainText(CANARY);
      await expect(
        window.getByRole('button', { name: 'More allow options' }),
      ).toHaveCount(0);
      await window.getByTestId('tool-approval-allow').click();
      await expect(card).toContainText('Write a secrets file?', {
        timeout: 90_000,
      });
      await expect(details).toContainText('.env.local');
      await window.getByTestId('tool-approval-allow').click();

      const panel = window.getByTestId('panel-content-chat');
      await expect(panel.getByText(USE_DONE).first()).toBeVisible({
        timeout: 90_000,
      });
      await expandSteps(panel);
      await expect(
        panel.getByTestId('run-with-secrets-status').first(),
      ).toHaveText('exit 0 · 3 values redacted');
      await expect(
        panel.getByTestId('write-secrets-file-row').first(),
      ).toContainText('0600 · kept out of git');
      await expect(panel).not.toContainText(CANARY);
      await expect(panel).not.toContainText(SHORT_CANARY);

      const counters = await mockCounters(marker);
      for (const key of [
        'run-advertised',
        'write-advertised',
        'run-redacted',
        'pin-redacted',
        'write-result',
      ])
        expect(counters[`llmObserved:${key}`] ?? 0).toBeGreaterThan(0);
      for (const observer of observers.filter((entry) =>
        entry.key.startsWith('canary-'),
      ))
        expect(counters[`llmObserved:${observer.key}`] ?? 0).toBe(0);

      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      closed = true;
      expectNoCanaryOnDisk(userDataDir);
    } finally {
      if (!closed) await closeCanopy(electronApp, userDataDir);
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('Full access runs the command and writes the file without a card, with nothing exposed', async () => {
    test.setTimeout(300_000);
    const marker = 'Canopy-CSECRETUSE-FULL';
    const observers = [
      { key: 'canary-long-raw', text: CANARY },
      { key: 'run-redacted', text: '[secret:STRIPE_SECRET_KEY]' },
    ];
    const { userDataDir, electronApp, window } = await startSecretChat({
      marker,
      mode: 'full-access',
      observers,
      steps: [
        requestStep(),
        runStep(),
        writeStep(),
        { text: USE_DONE, stopReason: 'end_turn' },
      ],
    });
    let closed = false;
    try {
      const panel = window.getByTestId('panel-content-chat');
      await expect(panel.getByText(USE_DONE).first()).toBeVisible({
        timeout: 120_000,
      });
      await expect(window.getByTestId('tool-approval-card')).toHaveCount(0);
      await expandSteps(panel);
      await expect(
        panel.getByTestId('run-with-secrets-status').first(),
      ).toHaveText('exit 0 · 3 values redacted');
      await expect(panel).not.toContainText(CANARY);

      const counters = await mockCounters(marker);
      expect(counters['llmObserved:run-redacted'] ?? 0).toBeGreaterThan(0);
      expect(counters['llmObserved:canary-long-raw'] ?? 0).toBe(0);

      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      closed = true;
      expectNoCanaryOnDisk(userDataDir);
    } finally {
      if (!closed) await closeCanopy(electronApp, userDataDir);
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
