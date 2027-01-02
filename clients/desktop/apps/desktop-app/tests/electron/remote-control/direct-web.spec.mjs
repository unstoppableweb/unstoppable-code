import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { expect, test } from './harness/fixtures.mjs';
import {
  REMOTE_CONTROL_BETTER_AUTH_SECRET,
  REMOTE_CONTROL_WEB_ORIGIN,
  REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK,
} from './harness/config.mjs';
import {
  ensureRemoteControlSchema,
  seededSessionCookie,
} from './harness/remoteControlHarness.mjs';
import { seedRemoteControlWebUser } from './harness/seedWebUser.mjs';
import {
  truncateWebTestState,
  withRemoteControlDbClient,
} from './harness/db.mjs';
import { warmRemoteControlRoutes } from './harness/web-server.mjs';
import {
  buildTrackedPlan,
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
  seedStoredPipeline,
  seedTrackedPlans,
} from '../seeders/index.mjs';
import {
  readChatStorageMessages,
  readChatStorageTabs,
} from '../readChatStorage.mjs';
import { windowSendStamp } from '../canopyApp.mjs';
import { startDeviceRelay } from './relay.mjs';
import {
  answerDesktopPairingPrompt,
  directWebServerOptions,
  launchRemoteControlDesktop,
  readRemoteControlState,
} from './directWebHarness.mjs';
import {
  connectTestRelayDevice,
  pairTestBrowserController,
  settle,
} from './hostedController.mjs';
import { seededWorktreeIdentity } from '../seededWorktreeIdentity.mjs';

test.describe.configure({ mode: 'serial' });

const PROJECT_NAME = 'TypeScript pnpm Vite';
const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_NAME = 'demo-main';
const HOST_PROFILE_REFUSAL =
  /is not available while controlling another computer/;
const RELAY_DEVICE_CAP = 8;
const OWNER_SHARED_WORKER = 'canopy-remote-control';
const HIDDEN_DISCONNECT_MS = 5 * 60_000;
const NOTICE = '[data-testid="chat-direct-remote-control-notice"]';
const POLL = { timeout: 30_000, intervals: [250, 500, 1_000] };
const TURN_START_POLL = { ...POLL, timeout: 90_000 };
const SEEDED_PLAN = { id: 'direct-web-plan', title: 'Direct web seeded plan' };
const SEEDED_PIPELINE = {
  id: 'direct-web-pipeline',
  name: 'Direct web seeded pipeline',
  output: 'DIRECT_PIPELINE_RAN',
};
const SEEDED_HOOK_RUN = {
  runId: 'direct-web-hook-run',
  triggerName: 'worktree:precommit:failure',
  label: 'Pre-commit Failure',
  output: 'DIRECT_HOOK_RAN',
};

function seedHookRun(userDataDir) {
  const dir = path.join(
    userDataDir,
    'workspaces',
    WORKSPACE_ID,
    'worktree-data',
    WORKTREE_NAME,
    'hook-invocations',
    SEEDED_HOOK_RUN.runId,
  );
  mkdirSync(dir, { recursive: true });
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  const completedAt = new Date(Date.now() - 58_000).toISOString();
  writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({
      version: 1,
      runId: SEEDED_HOOK_RUN.runId,
      hook: {
        hookKey: `project:${SEEDED_HOOK_RUN.triggerName}`,
        triggerName: SEEDED_HOOK_RUN.triggerName,
        label: SEEDED_HOOK_RUN.label,
        actions: [
          { type: 'command', command: `echo ${SEEDED_HOOK_RUN.output}` },
        ],
        target: 'project',
      },
      invocation: 'manual',
      status: 'success',
      startedAt,
      updatedAt: completedAt,
      completedAt,
      exitCode: 0,
      timedOut: false,
      durationMs: 2_000,
    }),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'output.log'),
    `${SEEDED_HOOK_RUN.output}\n`,
    'utf8',
  );
}

let relay = null;
let webServer = null;
let browser = null;
let desktop = null;
let userA = null;
let userB = null;
let userC = null;
let primary = null;
let secondary = null;
let openChatReply = null;
let hostPublicKey = null;

function teeOwnerPort(sharedWorkerName) {
  const messages = [];
  Object.defineProperty(window, '__directOwner', {
    value: {
      messages,
      state: () =>
        [...messages].reverse().find((message) => message?.type === 'state')
          ?.state ?? null,
    },
  });
  const Native = window.SharedWorker;
  if (typeof Native !== 'function') return;
  window.SharedWorker = new Proxy(Native, {
    construct(target, args, newTarget) {
      const worker = Reflect.construct(target, args, newTarget);
      if (args[1]?.name === sharedWorkerName) {
        worker.port.addEventListener('message', (event) =>
          messages.push(event.data),
        );
      }
      return worker;
    },
  });
}

async function openProfile(cookie, { leaderTab = false } = {}) {
  const context = await browser.newContext({
    baseURL: REMOTE_CONTROL_WEB_ORIGIN,
  });
  if (leaderTab) {
    await context.addInitScript(() => {
      Reflect.deleteProperty(globalThis, 'SharedWorker');
    });
  }
  await context.addInitScript(teeOwnerPort, OWNER_SHARED_WORKER);
  await context.addCookies([cookie]);
  const remoteControlRequests = [];
  context.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (/\/portal\/browser\/(sessions\/|connect\b)/.test(pathname))
      remoteControlRequests.push(request.url());
  });
  return {
    context,
    remoteControlRequests,
    page: null,
    deviceId: null,
    async open(route = '/chat') {
      const page = await context.newPage();
      await page.goto(route, { timeout: 300_000 });
      return page;
    },
    close: () => context.close().catch(() => undefined),
  };
}

function ownerState(page) {
  return page.evaluate(() => window.__directOwner?.state() ?? null);
}

async function waitForOwnerState(page, predicate, label) {
  let last = null;
  try {
    await expect
      .poll(
        async () => {
          last = await ownerState(page);
          return last !== null && predicate(last);
        },
        {
          ...POLL,
          timeout: 60_000,
        },
      )
      .toBe(true);
  } catch (cause) {
    throw new Error(`${label}; last=${JSON.stringify(last)}`, { cause });
  }
  return last;
}

function projectRow(page) {
  return page.getByText(PROJECT_NAME).first();
}

function notice(page, state) {
  return page.locator(`${NOTICE}[data-state="${state}"]`);
}

async function setTabVisible(page, visible) {
  await page.evaluate((nextVisible) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (nextVisible ? 'visible' : 'hidden'),
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);
}

async function sharedWorkerTargets(cdp, page) {
  const pageSession = await page.context().newCDPSession(page);
  try {
    const { targetInfo } = await pageSession.send('Target.getTargetInfo');
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.filter(
      (target) =>
        target.type === 'shared_worker' &&
        target.browserContextId === targetInfo.browserContextId,
    );
  } finally {
    await pageSession.detach().catch(() => undefined);
  }
}

async function evaluateInTarget(cdp, targetId, expression) {
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId,
    flatten: false,
  });
  try {
    const reply = new Promise((resolve) => {
      const onMessage = (event) => {
        if (event.sessionId !== sessionId) return;
        const message = JSON.parse(event.message);
        if (message.id !== 1) return;
        cdp.off('Target.receivedMessageFromTarget', onMessage);
        resolve(message);
      };
      cdp.on('Target.receivedMessageFromTarget', onMessage);
    });
    await cdp.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true },
      }),
    });
    const message = await reply;
    if (message.error || message.result?.exceptionDetails) {
      throw new Error(`Worker evaluate failed: ${JSON.stringify(message)}`);
    }
    return message.result.result.value;
  } finally {
    await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

async function externalIdOf(userId) {
  return withRemoteControlDbClient(async (client) => {
    const result = await client.query(
      'SELECT external_id FROM users WHERE id = $1',
      [userId],
    );
    return result.rows[0].external_id;
  });
}

async function seedSessionCookie(userId) {
  const token = randomBytes(32).toString('hex');
  await withRemoteControlDbClient((client) =>
    client.query(
      `INSERT INTO "sessions" ("token", "expires_at", "user_id")
       VALUES ($1, $2, $3)`,
      [token, new Date(Date.now() + 24 * 60 * 60 * 1000), userId],
    ),
  );
  const signature = createHmac('sha256', REMOTE_CONTROL_BETTER_AUTH_SECRET)
    .update(token)
    .digest('base64');
  return seededSessionCookie(
    {
      cookie: {
        name: 'better-auth.session_token',
        value: `${token}.${signature}`,
      },
    },
    { webServer },
  );
}

async function browserControllers() {
  const state = await readRemoteControlState(desktop.window);
  return state.controllers.filter(
    (controller) => controller.kind === 'browser',
  );
}

async function recordDesktopPairingEvents() {
  await desktop.window.evaluate(() => {
    window.__directWebPairingEvents = [];
    window.__directWebStopPairingEvents?.();
    window.__directWebStopPairingEvents =
      window.api.remoteControl.onPairingEvent((event) => {
        window.__directWebPairingEvents.push(event);
      });
  });
}

function desktopPairingEvents() {
  return desktop.window.evaluate(() => window.__directWebPairingEvents ?? []);
}

function webPairingLink(link) {
  expect(
    link.startsWith(
      `${REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK}/portal/pair#device=`,
    ),
  ).toBe(true);
  return `${REMOTE_CONTROL_WEB_ORIGIN}${link.slice(REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK.length)}`;
}

async function openDesktopPairingLink() {
  const { link } = await desktop.window.evaluate(() =>
    window.api.remoteControl.openPairingWindow(),
  );
  return link;
}

async function forgetController(deviceId) {
  await desktop.window.evaluate(
    (id) =>
      window.api.remoteControl.forgetDevice({
        deviceId: id,
        role: 'controller',
      }),
    deviceId,
  );
}

function demoWorktreeId() {
  return seededWorktreeIdentity(
    desktop.userDataDir,
    WORKSPACE_ID,
    WORKTREE_NAME,
  ).id;
}

function demoStorageKey() {
  return seededWorktreeIdentity(
    desktop.userDataDir,
    WORKSPACE_ID,
    WORKTREE_NAME,
  ).storageKey;
}

function demoWorkspaceRoot() {
  return path.join(desktop.userDataDir, 'workspaces', WORKSPACE_ID);
}

function worktreeChatIdWith(text) {
  const root = demoWorkspaceRoot();
  const storageKey = demoStorageKey();
  return readChatStorageTabs(root, storageKey).tabs.find((tab) =>
    JSON.stringify(
      readChatStorageMessages(root, storageKey, tab.id) ?? [],
    ).includes(text),
  )?.id;
}

function worktreeChatText() {
  const root = demoWorkspaceRoot();
  const storageKey = demoStorageKey();
  return JSON.stringify(
    readChatStorageTabs(root, storageKey).tabs.map(
      (tab) => readChatStorageMessages(root, storageKey, tab.id) ?? [],
    ),
  );
}

async function mockBarrierWaiting(key, name) {
  const response = await fetch(
    `${DEFAULT_MOCK_BASE_URL}/__mock/barrier?key=${encodeURIComponent(key)}`,
  );
  const body = await response.json();
  return body.barriers.find((barrier) => barrier.name === name)?.waiting ?? 0;
}

async function releaseMockBarrier(key, name) {
  await fetch(`${DEFAULT_MOCK_BASE_URL}/__mock/barrier`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, name }),
  });
}

function composer(page) {
  return page
    .locator('[data-testid="remote-control-chat-composer"]:visible')
    .first();
}

async function openWorktree(page) {
  await page
    .locator(`[data-worktree-name="${WORKTREE_NAME}"]`)
    .first()
    .click({ timeout: 60_000 });
  await expect(composer(page)).toBeVisible({ timeout: 60_000 });
}

async function registerChatReplies(label, count) {
  const marker = `Canopy-CDIRECT${label}${randomBytes(4).toString('hex')}`;
  const replies = Array.from(
    { length: count },
    () =>
      `Direct ${label.toLowerCase()} reply ${randomBytes(3).toString('hex')}`,
  );
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: { steps: replies.map((text) => ({ text, stopReason: 'end_turn' })) },
  });
  return { prompt: `[${marker}] Reply over direct.`, replies };
}

async function registerChatReply(label) {
  const { prompt, replies } = await registerChatReplies(label, 1);
  return { prompt, reply: replies[0] };
}

async function openNewChat(page) {
  await page.locator('[data-testid^="panel-add-tab-"]').first().click();
  await expect(
    page.locator(':text("What should we work on?"):visible').first(),
  ).toBeVisible({ timeout: 30_000 });
}

async function createDesktopChat() {
  return desktop.window.evaluate(
    async ({ projectId, worktreeId }) => {
      const tabId = crypto.randomUUID();
      const created = await window.api.chat.command({
        schemaVersion: 1,
        commandId: crypto.randomUUID(),
        projectId,
        worktreeId,
        command: { type: 'chat.create_tab', tabId },
      });
      return created.entityId ?? tabId;
    },
    { projectId: WORKSPACE_ID, worktreeId: demoWorktreeId() },
  );
}

async function sendFromDesktop(chatId, text) {
  await desktop.window.evaluate(
    (request) => window.api.chat.sendMessage(request),
    {
      ...(await windowSendStamp(desktop.window)),
      projectId: WORKSPACE_ID,
      worktreeId: demoWorktreeId(),
      chatId,
      userMessageId: randomBytes(8).toString('hex'),
      text,
    },
  );
}

function desktopTurnStatus(chatId) {
  return desktop.window.evaluate(
    async ({ projectId, worktreeId, chatId }) => {
      const state = await window.api.chat.getState({ projectId, worktreeId });
      return state.runtimeByChatId[chatId]?.status;
    },
    { projectId: WORKSPACE_ID, worktreeId: demoWorktreeId(), chatId },
  );
}

async function sendChat(page, text, reply) {
  await composer(page).click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect(page.getByText(reply).first()).toBeVisible({ timeout: 90_000 });
  await expect.poll(() => worktreeChatText(), POLL).toContain(reply);
}

function scriptContext() {
  return { projectId: WORKSPACE_ID, worktreeId: demoWorktreeId() };
}

function desktopScriptActions() {
  return desktop.window.evaluate(
    (request) => window.api.scriptActions.list(request),
    scriptContext(),
  );
}

async function desktopScriptStatus(name) {
  const snapshot = await desktopScriptActions();
  return snapshot.actions.find((action) => action.name === name)?.status;
}

function seedScriptRepository(root, name) {
  const git = (cwd, args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd,
        encoding: 'utf8',
      },
    );
  const source = path.join(root, `${name}-source`);
  mkdirSync(source, { recursive: true });
  git(source, ['init', '-q', '-b', 'main']);
  writeFileSync(
    path.join(source, 'package.json'),
    `${JSON.stringify({ name, private: true, scripts: { check: 'echo ok' } }, null, 2)}\n`,
  );
  git(source, ['add', 'package.json']);
  git(source, ['commit', '-q', '-m', 'init']);
  const remote = path.join(root, `${name}.git`);
  git(root, ['clone', '-q', '--bare', source, remote]);
  return `file://${remote}`;
}

test.beforeAll(async ({ remoteControlServerManager }) => {
  test.setTimeout(900_000);
  await ensureRemoteControlSchema();
  await truncateWebTestState();
  relay = await startDeviceRelay({ maxDevicesPerAccount: RELAY_DEVICE_CAP });
  webServer = await remoteControlServerManager.acquire(
    directWebServerOptions({ relay }),
  );
  await warmRemoteControlRoutes([
    { path: '/api/v1/device-relay/token', method: 'POST' },
    { path: '/login', method: 'GET' },
    { path: '/api/v1/chat-visual-frame', method: 'GET' },
    { path: '/api/v1/ai-credits/balance', method: 'GET' },
    { path: '/api/v1/ai-credits/subscription', method: 'GET' },
    { path: '/api/v1/entitlements', method: 'GET' },
    { path: '/api/v1/mcp-connections', method: 'GET' },
  ]);

  userA = await seedRemoteControlWebUser({ name: 'Direct web owner' });
  userB = await seedRemoteControlWebUser({ name: 'Another account' });
  userC = await seedRemoteControlWebUser({ name: 'Device cap account' });
  desktop = await launchRemoteControlDesktop({
    relay,
    seeded: userA,
    seedBeforeLaunch: ({ userDataDir }) => {
      seedHookRun(userDataDir);
      seedTrackedPlans({
        userDataDir,
        workspaceId: WORKSPACE_ID,
        worktreeId: WORKTREE_NAME,
        plans: [
          buildTrackedPlan({
            id: SEEDED_PLAN.id,
            projectId: WORKSPACE_ID,
            worktreeId: WORKTREE_NAME,
            title: SEEDED_PLAN.title,
            content: `# ${SEEDED_PLAN.title}\n\nSeeded for direct web.`,
          }),
        ],
      });
      seedStoredPipeline({
        userDataDir,
        id: SEEDED_PIPELINE.id,
        name: SEEDED_PIPELINE.name,
        yaml: [
          `name: ${SEEDED_PIPELINE.name}`,
          'on: dispatch',
          'jobs:',
          '  hello:',
          '    name: Hello',
          '    steps:',
          '      - id: say',
          '        name: Say hello',
          `        run: echo ${SEEDED_PIPELINE.output}`,
          '',
        ].join('\n'),
      });
    },
  });
  browser = await chromium.launch();
  primary = await openProfile(seededSessionCookie(userA, { webServer }));
  secondary = await openProfile(await seedSessionCookie(userA.userId));
});

test.afterAll(async () => {
  test.setTimeout(240_000);
  await primary?.close();
  await secondary?.close();
  await browser?.close().catch(() => undefined);
  await desktop?.teardown();
  await webServer?.stop();
  await relay?.stop();
});

test('link pairing: the browser opens the desktop pairing link and pairs by proof with no desktop prompt', async () => {
  test.setTimeout(600_000);
  await recordDesktopPairingEvents();
  await desktop.app.openRemoteControlDialog();
  await expect(
    desktop.window.getByTestId('remote-control-pairing-qr-image'),
  ).toBeVisible({ timeout: 30_000 });
  await desktop.window.evaluate(() => {
    window.__directWebCopied = '';
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (text) => {
        window.__directWebCopied = text;
      },
    });
  });
  await desktop.window.getByTestId('remote-control-copy-link').click();
  let link = '';
  await expect
    .poll(async () => {
      link = await desktop.window.evaluate(() => window.__directWebCopied);
      return link.includes('#device=');
    }, POLL)
    .toBe(true);
  expect(link).toMatch(/#device=[A-Za-z0-9_-]{22}&secret=[A-Za-z0-9_-]{43}$/);
  expect(link).toContain(desktop.deviceId);

  primary.page = await primary.open(webPairingLink(link));
  await expect(
    primary.page.getByTestId('chat-connect-direct-connected'),
  ).toBeVisible({ timeout: 300_000 });
  expect(primary.page.url()).not.toContain('secret=');

  await expect
    .poll(async () => (await browserControllers()).length, POLL)
    .toBe(1);
  const [controller] = await browserControllers();
  primary.deviceId = controller.deviceId;
  const events = await desktopPairingEvents();
  expect(events.filter((event) => event.type === 'request')).toEqual([]);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'paired',
      deviceId: primary.deviceId,
      kind: 'browser',
      method: 'link',
    }),
  );
  expect(
    (await readRemoteControlState(desktop.window)).incomingPairings,
  ).toEqual([]);
  await expect(
    desktop.window.getByTestId('remote-control-paired'),
  ).toBeVisible();
  await desktop.window.getByTestId('remote-control-paired-done').click();

  await primary.page.getByTestId('chat-connect-direct-done').click();
  await expect(projectRow(primary.page)).toBeVisible({ timeout: 60_000 });
  expect(relay.connectedDeviceIds().has(primary.deviceId)).toBe(true);
  const state = await ownerState(primary.page);
  expect(state).toMatchObject({ connection: 'connected', failure: null });
  expect(state.computers).toContainEqual(
    expect.objectContaining({
      deviceId: desktop.deviceId,
      online: true,
      paired: 'paired',
      host: 'supported',
      session: 'open',
    }),
  );
  primary.remoteControlRequests.length = 0;
});

test('code pairing: the browser and the desktop show the same code and Allow on the desktop pairs it', async () => {
  test.setTimeout(240_000);
  await recordDesktopPairingEvents();
  secondary.page = await secondary.open('/chat?pair=1');
  await secondary.page
    .getByTestId(`chat-connect-direct-connect-${desktop.deviceId}`)
    .click({ timeout: 120_000 });
  const webCode = secondary.page.getByTestId('chat-connect-direct-code');
  await expect(webCode).toHaveText(/\d/, { timeout: 60_000 });
  const code = (await webCode.innerText()).replace(/\D/g, '');
  expect(code).toMatch(/^\d{6}$/);
  await answerDesktopPairingPrompt(desktop.window, { code, approve: true });

  await expect(
    secondary.page.getByTestId('chat-connect-direct-connected'),
  ).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(async () => (await browserControllers()).length, POLL)
    .toBe(2);
  const added = (await browserControllers()).find(
    (controller) => controller.deviceId !== primary.deviceId,
  );
  secondary.deviceId = added.deviceId;
  const events = await desktopPairingEvents();
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'request',
      pairing: expect.objectContaining({ kind: 'browser', code }),
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'paired',
      deviceId: secondary.deviceId,
      kind: 'browser',
      method: 'code',
    }),
  );
  await secondary.page.getByTestId('chat-connect-direct-done').click();
  await expect(projectRow(secondary.page)).toBeVisible({ timeout: 60_000 });
});

test('chat: a message sent from /chat runs on the desktop and its reply streams back over direct', async () => {
  test.setTimeout(240_000);
  const marker = `Canopy-CDIRECTWEB${randomBytes(4).toString('hex')}`;
  const reply = `Direct reply ${randomBytes(3).toString('hex')}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: {
      steps: [{ text: reply, waitFor: 'reply', barrierTimeoutMs: 120_000 }],
    },
  });
  const page = primary.page;
  await openWorktree(page);
  const prompt = `[${marker}] Say hello over direct.`;
  await composer(page).click();
  await page.keyboard.type(prompt);
  await page.keyboard.press('Enter');

  await expect
    .poll(() => mockBarrierWaiting(marker, 'reply'), TURN_START_POLL)
    .toBeGreaterThan(0);
  await expect(page.getByText(prompt).first()).toBeVisible();
  await expect(page.getByText(reply)).toHaveCount(0);

  await releaseMockBarrier(marker, 'reply');
  await expect(page.getByText(reply).first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => worktreeChatText(), POLL).toContain(reply);
  expect(worktreeChatText()).toContain(prompt);
  expect(primary.remoteControlRequests).toEqual([]);
  openChatReply = reply;
});

function composerText(page) {
  return composer(page).evaluate((element) => {
    const copy = element.cloneNode(true);
    for (const node of copy.querySelectorAll('[data-slate-placeholder]'))
      node.remove();
    return (copy.textContent ?? '').replace(/\uFEFF/g, '').trim();
  });
}

async function clearComposer(page, typed) {
  await page.keyboard.press('Escape');
  for (let index = 0; index < typed.length; index += 1)
    await page.keyboard.press('Backspace');
  await expect.poll(() => composerText(page), POLL).toBe('');
}

test('composer menus: the open chat’s / and @ menus and its Plugins picker are served by the computer over direct', async () => {
  test.setTimeout(240_000);
  const page = primary.page;
  await expect(composer(page)).toBeVisible();
  expect(await composerText(page)).toBe('');

  await composer(page).click();
  await page.keyboard.type('/');
  await expect(
    page
      .locator('[data-testid^="remote-control-chat-capability-"]:visible')
      .first(),
  ).toBeVisible({ timeout: 60_000 });
  await clearComposer(page, '/');

  await page.keyboard.type('@status');
  await expect(
    page
      .locator('[data-testid="remote-control-chat-file-result"]:visible')
      .filter({ hasText: 'status.ts' })
      .first(),
  ).toBeVisible({ timeout: 60_000 });
  await clearComposer(page, '@status');

  await page
    .locator('[data-testid="remote-control-chat-plus-button"]:visible')
    .first()
    .click();
  await page.getByTestId('remote-control-chat-plus-plugins').click();
  const picker = page.getByTestId('remote-control-plugins-modal');
  await expect(picker).toBeVisible({ timeout: 30_000 });
  await expect(picker.getByText(/pipeline[- ]writing/i).first()).toBeVisible({
    timeout: 60_000,
  });
  await expect(picker.getByText(/^No plugins are available/)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  expect(await composerText(page)).toBe('');
  expect(primary.remoteControlRequests).toEqual([]);
});

test('chat visuals: a visual shown in a live turn runs in the frame the web serves, read over direct', async () => {
  test.setTimeout(240_000);
  const marker = `Canopy-CDIRECTVISUAL${randomBytes(4).toString('hex')}`;
  const reply = `Direct visual reply ${randomBytes(3).toString('hex')}`;
  const ran = `Visual ran ${randomBytes(3).toString('hex')}`;
  await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
    llm: {
      steps: [
        {
          toolCalls: [
            {
              name: 'mcp__canopy__ShowVisual',
              input: {
                title: 'Direct visual',
                height: 120,
                html: `<p id="ran">Waiting</p><script>document.getElementById('ran').textContent = ${JSON.stringify(ran)};</script>`,
              },
            },
          ],
          stopReason: 'tool_use',
        },
        {
          text: reply,
          stopReason: 'end_turn',
          waitFor: 'reply',
          barrierTimeoutMs: 120_000,
        },
      ],
    },
  });
  const page = primary.page;
  await openWorktree(page);
  await openNewChat(page);
  await composer(page).click();
  await page.keyboard.type(`[${marker}] Show a visual over direct.`);
  await page.keyboard.press('Enter');

  await expect
    .poll(() => mockBarrierWaiting(marker, 'reply'), TURN_START_POLL)
    .toBeGreaterThan(0);
  const shell = page.locator('iframe[src="/api/v1/chat-visual-frame"]').first();
  await expect(shell).toBeAttached({ timeout: 60_000 });
  await expect(
    shell.contentFrame().locator('iframe').contentFrame().locator('#ran'),
  ).toHaveText(ran, { timeout: 60_000 });
  await expect(page.getByText(reply)).toHaveCount(0);

  await releaseMockBarrier(marker, 'reply');
  await expect(page.getByText(reply).first()).toBeVisible({ timeout: 60_000 });
  expect(primary.remoteControlRequests).toEqual([]);
  openChatReply = reply;
});

test('existing desktop chats: a chat started on the desktop lists in its worktree with its transcript over direct', async () => {
  test.setTimeout(240_000);
  const seeded = await registerChatReply('SEEDED');
  const chatId = await createDesktopChat();
  await sendFromDesktop(chatId, seeded.prompt);
  await expect.poll(() => worktreeChatText(), POLL).toContain(seeded.reply);

  const page = primary.page;
  await page.reload();
  await expect(projectRow(page)).toBeVisible({ timeout: 60_000 });
  await openWorktree(page);
  const tab = page.getByTestId(`panel-tab-panel-chat-${chatId}`);
  await expect(tab).toBeVisible({ timeout: 60_000 });
  await tab.click();
  await expect(page.getByText(seeded.reply).first()).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.getByText(seeded.prompt).first()).toBeVisible();
  expect(primary.remoteControlRequests).toEqual([]);
  openChatReply = seeded.reply;
});

test('open chats: messages sent on the desktop show with their replies in a chat the page already has open', async () => {
  test.setTimeout(240_000);
  const page = primary.page;
  await openWorktree(page);
  const shown = (text) => page.getByText(text).filter({ visible: true });
  const turnShownOnce = async (prompt, reply) => {
    const turn = page
      .getByTestId('chat-turn-group')
      .filter({ has: shown(prompt) });
    await expect(turn.getByText(reply)).toHaveCount(1, { timeout: 30_000 });
    await expect(shown(prompt)).toHaveCount(1);
    await expect(shown(reply)).toHaveCount(1);
  };

  const chatId = await createDesktopChat();
  const tab = page.getByTestId(`panel-tab-panel-chat-${chatId}`);
  await expect(tab).toBeVisible({ timeout: 60_000 });
  const heard = await page.evaluate(() => window.__directOwner.messages.length);
  await tab.click();
  await expect
    .poll(
      () =>
        page.evaluate(
          (from) =>
            window.__directOwner.messages
              .slice(from)
              .some(
                (message) =>
                  message?.type === 'result' &&
                  message.value?.messages?.length === 0,
              ),
          heard,
        ),
      POLL,
    )
    .toBe(true);
  await expect(
    page.locator(':text("What should we work on?"):visible').first(),
  ).toBeVisible({ timeout: 30_000 });
  const fromDesktop = await registerChatReplies('OPENEMPTY', 2);
  await sendFromDesktop(chatId, fromDesktop.prompt);
  await turnShownOnce(fromDesktop.prompt, fromDesktop.replies[0]);

  await expect.poll(() => desktopTurnStatus(chatId), POLL).toBe('completed');
  const again = 'Reply again over direct.';
  await sendFromDesktop(chatId, again);
  await turnShownOnce(again, fromDesktop.replies[1]);
  await turnShownOnce(fromDesktop.prompt, fromDesktop.replies[0]);

  await openNewChat(page);
  const own = await registerChatReplies('OPENOWN', 2);
  await sendChat(page, own.prompt, own.replies[0]);
  const ownChatId = worktreeChatIdWith(own.prompt);
  await expect.poll(() => desktopTurnStatus(ownChatId), POLL).toBe('completed');
  const followUp = 'Follow up over direct.';
  await sendFromDesktop(ownChatId, followUp);
  await turnShownOnce(followUp, own.replies[1]);
  await turnShownOnce(own.prompt, own.replies[0]);
  expect(primary.remoteControlRequests).toEqual([]);
  openChatReply = own.replies[1];
});

test('offline and reconnect: a quit desktop shows D1 with no stale rows, and the page resynchronizes when it returns', async () => {
  test.setTimeout(300_000);
  const page = primary.page;
  const quitPid = desktop.electronApp.process().pid;
  await desktop.quit();
  await relay.waitFor((ids) => !ids.has(desktop.deviceId), {
    label: 'the desktop to leave the relay',
  });
  const offline = notice(page, 'offline');
  await expect(offline).toBeVisible({ timeout: 60_000 });
  await expect(offline).toContainText('is offline');
  await expect(page.getByText(PROJECT_NAME)).toHaveCount(0);
  await expect(page.getByText(openChatReply)).toHaveCount(0);
  const offlineState = await ownerState(page);
  expect(offlineState.connection).toBe('connected');
  expect(offlineState.computers).toContainEqual(
    expect.objectContaining({
      deviceId: desktop.deviceId,
      online: false,
      paired: 'paired',
    }),
  );

  await desktop.relaunch();
  expect(desktop.electronApp.process().pid).not.toBe(quitPid);
  await expect(offline).toHaveCount(0, { timeout: 120_000 });
  await expect(projectRow(page)).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(openChatReply).first()).toBeVisible({
    timeout: 60_000,
  });
  await waitForOwnerState(
    page,
    (state) =>
      state.computers.some(
        (computer) =>
          computer.deviceId === desktop.deviceId && computer.session === 'open',
      ),
    'the session to reopen',
  );
});

async function openActivitySection(panel, key) {
  const header = panel.getByTestId(`activity-card-row-${key}`);
  await expect(header).toBeVisible({ timeout: 60_000 });
  if ((await header.getAttribute('aria-expanded')) !== 'true')
    await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
}

test('panels: a pipeline run, a tracked plan and a hook run the desktop finished list in their panels over direct', async () => {
  test.setTimeout(240_000);
  const started = await desktop.window.evaluate(
    async ({ id, projectId, worktreeId }) => {
      const loaded = await window.pipelines.get(id);
      if (!loaded.success || !loaded.data) throw new Error(loaded.error);
      const cwd = await window.api.getWorktreePath({ projectId, worktreeId });
      return window.pipelines.execute(loaded.data.content, {
        cwd,
        pipelineId: id,
        projectId,
        worktreeId,
        scope: 'worktree',
        target: {
          scope: 'worktree',
          workspace_id: projectId,
          worktree_id: worktreeId,
          path: cwd,
          created: false,
        },
        eventName: 'dispatch',
      });
    },
    {
      id: SEEDED_PIPELINE.id,
      projectId: WORKSPACE_ID,
      worktreeId: demoWorktreeId(),
    },
  );
  expect(started?.success, JSON.stringify(started)).toBe(true);
  const page = primary.page;
  primary.remoteControlRequests.length = 0;
  await page.reload();
  await expect(projectRow(page)).toBeVisible({ timeout: 60_000 });
  await openWorktree(page);
  const panel = page
    .locator('[data-testid="activity-card-panel"]:visible')
    .first();
  await openActivitySection(panel, 'plans');
  await expect(panel.getByText(SEEDED_PLAN.title).first()).toBeVisible({
    timeout: 60_000,
  });
  await openActivitySection(panel, 'pipeline-runs');
  await expect(panel.getByText(SEEDED_PIPELINE.name).first()).toBeVisible({
    timeout: 60_000,
  });
  await openActivitySection(panel, 'hooks');
  const completedHook = panel
    .getByTestId('activity-hooks-completed')
    .getByTestId('activity-hooks-completed-run')
    .filter({ hasText: SEEDED_HOOK_RUN.label });
  await expect(completedHook).toBeVisible({ timeout: 60_000 });
  await expect(
    completedHook.locator('[data-status-glyph="done"]'),
  ).toBeVisible();
  expect(primary.remoteControlRequests).toEqual([]);
});

async function openFileExplorer(page) {
  const panel = page.locator(
    '[data-testid="remote-control-file-explorer-panel"]:visible',
  );
  if (!(await panel.isVisible())) {
    const expand = page.getByTestId('panel-group-expand-group-activity');
    if (await expand.isVisible()) await expand.click();
    const tab = page.getByTestId('panel-tab-panel-file-explorer').first();
    if (await tab.isVisible()) {
      await tab.click();
    } else {
      await page.getByTestId('panel-add-tab-group-activity').click();
      await page.getByTestId('panel-add-menu-item-file-explorer').click();
    }
  }
  await expect(panel).toBeVisible({ timeout: 60_000 });
  return panel;
}

async function openWorktreeFolder(page, worktreeName, folder, leaving) {
  await page
    .locator(`[data-worktree-name="${worktreeName}"]`)
    .first()
    .click({ timeout: 60_000 });
  await expect(page.getByRole('heading', { name: leaving })).toHaveCount(0, {
    timeout: 60_000,
  });
  const panel = await openFileExplorer(page);
  const tree = panel.getByTestId('files-tree-tab');
  const row = tree.locator(`[data-file-tree-id="${folder}"]`);
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.click();
  await expect(panel.getByTestId('activity-files-breadcrumb')).toContainText(
    folder,
    { timeout: 60_000 },
  );
  return { panel, tree };
}

test('files: a paired desktop’s worktree roots and a folder’s listing show in Files over direct, each worktree with its own', async () => {
  test.setTimeout(300_000);
  const suffix = randomBytes(3).toString('hex');
  const folder = `direct-web-files-${suffix}`;
  const { repoPath } = JSON.parse(
    readFileSync(path.join(demoWorkspaceRoot(), 'workspace.json'), 'utf8'),
  );
  const second = await desktop.window.evaluate(
    (request) => window.api.createWorktree(request),
    {
      projectId: WORKSPACE_ID,
      repoPath,
      existingWorktreeIds: [demoWorktreeId()],
      branchName: `direct-web-second-${suffix}`,
    },
  );
  const worktrees = [
    {
      id: demoWorktreeId(),
      name: WORKTREE_NAME,
      only: 'only-first.md',
      heading: 'Direct web files',
    },
    {
      id: second.id,
      name: second.displayName,
      only: 'only-second.md',
      heading: 'Second worktree files',
    },
  ];
  const folders = [];
  let archived = null;
  try {
    await expect
      .poll(
        () =>
          JSON.parse(
            readFileSync(
              path.join(demoWorkspaceRoot(), 'worktrees.json'),
              'utf8',
            ),
          ).worktrees.find((row) => row.uuid === second.id)?.setupPhase,
        { ...POLL, timeout: 60_000 },
      )
      .toBe('git-ready');
    for (const worktree of worktrees) {
      const cwd = await desktop.window.evaluate(
        (request) => window.api.getWorktreePath(request),
        { projectId: WORKSPACE_ID, worktreeId: worktree.id },
      );
      const seeded = path.join(cwd, folder);
      expect(folders).not.toContain(seeded);
      mkdirSync(seeded);
      folders.push(seeded);
      writeFileSync(path.join(seeded, 'inside.md'), `# ${worktree.heading}\n`);
      writeFileSync(path.join(seeded, worktree.only), `# ${worktree.only}\n`);
    }
    const page = primary.page;
    primary.remoteControlRequests.length = 0;
    await page.reload();
    await expect(projectRow(page)).toBeVisible({ timeout: 60_000 });
    await openWorktree(page);
    for (const [index, worktree] of [
      ...worktrees.entries(),
      [0, worktrees[0]],
    ]) {
      const other = worktrees[1 - index];
      const { panel, tree } = await openWorktreeFolder(
        page,
        worktree.name,
        folder,
        other.heading,
      );
      await expect(
        tree.locator(`[data-file-tree-id="${folder}/${worktree.only}"]`),
      ).toBeVisible({ timeout: 60_000 });
      await expect(
        tree.locator(`[data-file-tree-id="${folder}/${other.only}"]`),
      ).toHaveCount(0);
      await expect(panel.getByRole('button', { name: 'New file' })).toHaveCount(
        0,
      );
      await tree.locator(`[data-file-tree-id="${folder}/inside.md"]`).click();
      await expect(
        page.getByRole('heading', { name: worktree.heading }),
      ).toBeVisible({ timeout: 60_000 });
      await expect(
        page.getByRole('heading', { name: other.heading }),
      ).toHaveCount(0);
    }
    expect(primary.remoteControlRequests).toEqual([]);
    await page.getByRole('button', { name: 'Close File explorer' }).click();
    await expect(page.getByRole('tab', { name: 'Activity' })).toHaveAttribute(
      'aria-selected',
      'true',
      { timeout: 60_000 },
    );
  } finally {
    for (const seeded of folders)
      rmSync(seeded, { recursive: true, force: true });
    archived = await desktop.window.evaluate(
      (request) => window.api.archiveWorktree(request),
      {
        projectId: WORKSPACE_ID,
        worktreeId: second.id,
        repoPath,
        deleteBranch: true,
      },
    );
  }
  expect(archived.success, JSON.stringify(archived)).toBe(true);
});

test('the desktop refuses a paired browser session’s forbidden invokes and never forwards forbidden pushes', async () => {
  test.setTimeout(180_000);
  const link = await openDesktopPairingLink();
  const secret = /&secret=([A-Za-z0-9_-]{43})$/.exec(link)[1];
  const controller = await pairTestBrowserController({
    relay,
    userExternalId: await externalIdOf(userA.userId),
    hostDeviceId: desktop.deviceId,
    proofSecret: new Uint8Array(Buffer.from(secret, 'base64url')),
  });
  let mainWindowClosed = false;
  try {
    const paired = (await browserControllers()).find(
      (entry) => entry.deviceId === controller.device.identity.deviceId,
    );
    expect(paired?.kind).toBe('browser');
    hostPublicKey = controller.pairing.hostPublicKey;
    const session = await controller.openSession();
    const transport = session.transport;
    const received = { stale: 0, preferences: 0, terminal: 0, found: 0 };
    transport.on('desktop:session-snapshot-stale', () => {
      received.stale += 1;
    });
    transport.on('preferences:synced', () => {
      received.preferences += 1;
    });
    transport.on('terminal:output', () => {
      received.terminal += 1;
    });
    transport.on('script-actions:found', () => {
      received.found += 1;
    });

    const snapshot = await settle(transport.invoke('desktop:session-snapshot'));
    expect(snapshot.ok, snapshot.message).toBe(true);

    const scripts = await settle(
      transport.invoke('script-actions:list', scriptContext()),
    );
    expect(scripts.ok, scripts.message).toBe(true);

    const mods = await settle(transport.invoke('claude-mods:get', {}));
    expect(mods.ok, mods.message).toBe(true);
    expect(typeof mods.value?.enabled).toBe('boolean');
    const modChat = {
      projectId: WORKSPACE_ID,
      worktreeId: demoWorktreeId(),
      chatId: 'direct-web-mods',
    };
    const resend = await settle(
      transport.invoke('claude-mods:surface-command', {
        ...modChat,
        command: { kind: 'resend' },
      }),
    );
    expect(resend.ok, resend.message).toBe(true);
    const answer = await settle(
      transport.invoke('claude-mods:surface-command', {
        ...modChat,
        command: {
          kind: 'composer-answer',
          requestId: 'direct-web-mods',
          answer: { kind: 'read', text: '', cursor: 0 },
        },
      }),
    );
    expect(answer.ok).toBe(false);
    expect(answer.message).toMatch(HOST_PROFILE_REFUSAL);

    for (const [channel, args] of [
      ['terminal:spawn', [{ id: 'direct-web-forbidden', cwd: '/' }]],
      [
        'chat:set-interest',
        [{ projectId: WORKSPACE_ID, worktreeId: demoWorktreeId() }],
      ],
      ['preferences:load', []],
    ]) {
      const refused = await settle(transport.invoke(channel, ...args));
      expect(refused.ok, channel).toBe(false);
      expect(refused.message, channel).toMatch(HOST_PROFILE_REFUSAL);
    }

    await desktop.window.evaluate(() => {
      window.__directWebPreferencePushes = 0;
      window.api.onPreferencesSynced(() => {
        window.__directWebPreferencePushes += 1;
      });
    });
    await desktop.window.evaluate(async () => {
      await window.api.savePreferences({ chatDetail: 'compact' });
      await window.api.savePreferences({ chatDetail: 'detailed' });
    });
    await expect
      .poll(
        () => desktop.window.evaluate(() => window.__directWebPreferencePushes),
        POLL,
      )
      .toBeGreaterThan(0);
    const foundRoot = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-direct-web-found-'),
    );
    try {
      const foundUrl = seedScriptRepository(foundRoot, 'direct-web-found');
      await desktop.window.evaluate(async (remoteUrl) => {
        window.__directWebFoundPushes = 0;
        window.api.scriptActions.onFound(() => {
          window.__directWebFoundPushes += 1;
        });
        const destinationDir = await window.api.getDefaultCloneDirectory();
        await window.api.addWorkspaceFromRemote({ remoteUrl, destinationDir });
      }, foundUrl);
      await expect
        .poll(
          () => desktop.window.evaluate(() => window.__directWebFoundPushes),
          POLL,
        )
        .toBeGreaterThan(0);
    } finally {
      rmSync(foundRoot, { recursive: true, force: true });
    }
    const invalidate = await settle(
      transport.invoke('desktop:session-snapshot-invalidate'),
    );
    expect(invalidate.ok, invalidate.message).toBe(true);
    await expect.poll(() => received.stale, POLL).toBeGreaterThan(0);
    expect(received.preferences).toBe(0);
    expect(received.terminal).toBe(0);
    expect(received.found).toBe(0);

    await desktop.electronApp.evaluate(() =>
      globalThis.__CANOPY_WORK_COUNTERS__?.reset(),
    );
    const after = await settle(transport.invoke('desktop:session-snapshot'));
    expect(after.ok, after.message).toBe(true);
    const w5 = await desktop.electronApp.evaluate(
      () => globalThis.__CANOPY_WORK_COUNTERS__?.snapshot().w5 ?? null,
    );
    expect(w5, 'E2E builds expose the work counters').not.toBeNull();
    expect(w5['read.backend.direct'] ?? 0).toBe(0);
    expect(
      Object.keys(w5).filter(
        (key) =>
          key.startsWith('readView.uncaptured.') &&
          key !== 'readView.uncaptured.mutation-scope',
      ),
    ).toEqual([]);
    expect(
      (w5['readView.cached'] ?? 0) + (w5['readView.captured'] ?? 0),
    ).toBeGreaterThan(0);

    if (process.platform === 'darwin') {
      const main = await desktop.electronApp.browserWindow(desktop.window);
      const mainId = await main.evaluate((window) => window.id);
      const closed = desktop.window.waitForEvent('close');
      await main.evaluate((window) => window.close());
      await closed;
      mainWindowClosed = true;
      await expect
        .poll(
          () =>
            desktop.electronApp.evaluate(
              ({ BrowserWindow }, id) => BrowserWindow.fromId(id) === null,
              mainId,
            ),
          POLL,
        )
        .toBe(true);
      for (const noticesOnly of [false, true]) {
        const read = await settle(
          transport.invoke('desktop:session-snapshot', { noticesOnly }),
        );
        expect(read.ok, read.message).toBe(true);
      }
      const before = received.stale;
      const invalidated = await settle(
        transport.invoke('desktop:session-snapshot-invalidate'),
      );
      expect(invalidated.ok, invalidated.message).toBe(true);
      await expect.poll(() => received.stale, POLL).toBeGreaterThan(before);
      const refreshed = await settle(
        transport.invoke('desktop:session-snapshot', { noticesOnly: false }),
      );
      expect(refreshed.ok, refreshed.message).toBe(true);
      expect(received.preferences).toBe(0);
      expect(received.terminal).toBe(0);
      expect(received.found).toBe(0);
    }
  } finally {
    controller.stop();
    if (mainWindowClosed) await desktop.relaunch();
    await forgetController(controller.device.identity.deviceId);
  }
});

test('tips and suggestions: a browser session reads them through the narrow channels and its writes reach only those fields', async () => {
  test.setTimeout(180_000);
  const link = await openDesktopPairingLink();
  const secret = /&secret=([A-Za-z0-9_-]{43})$/.exec(link)[1];
  const controller = await pairTestBrowserController({
    relay,
    userExternalId: await externalIdOf(userA.userId),
    hostDeviceId: desktop.deviceId,
    proofSecret: new Uint8Array(Buffer.from(secret, 'base64url')),
  });
  const storedPreferences = () =>
    desktop.window.evaluate(async () => {
      const preferences = await window.api.loadPreferences();
      return {
        tips: preferences.onboardingTipsDismissed,
        suggestions: preferences.suggestions,
        chatDetail: preferences.chatDetail,
      };
    });
  const original = await storedPreferences();
  let transport = null;
  try {
    const session = await controller.openSession();
    transport = session.transport;
    const readTips = async () => {
      const read = await settle(
        transport.invoke('preferences:load-onboarding-tips'),
      );
      expect(read.ok, read.message).toBe(true);
      return read.value;
    };
    const readSuggestions = async () => {
      const read = await settle(
        transport.invoke('preferences:load-suggestions'),
      );
      expect(read.ok, read.message).toBe(true);
      return read.value;
    };

    const tips = await readTips();
    expect(Object.keys(tips)).toEqual(['dismissed']);
    expect(tips.dismissed).toEqual(original.tips);
    const suggestions = await readSuggestions();
    expect(
      Object.keys(suggestions).every((key) =>
        ['enabled', 'dismissed', 'lastCornerShownAt'].includes(key),
      ),
    ).toBe(true);
    expect(suggestions.enabled).toBe(original.suggestions.enabled);
    expect(suggestions.dismissed).toEqual(original.suggestions.dismissed);

    for (const [channel, payload] of [
      ['preferences:update-onboarding-tips', { action: 'dismiss', tipId: 'x' }],
      ['preferences:update-onboarding-tips', { chatDetail: 'compact' }],
      ['preferences:update-suggestions', { action: 'dismiss' }],
      [
        'preferences:update-suggestions',
        { action: 'set-enabled', enabled: false, chatDetail: 'compact' },
      ],
    ]) {
      const refused = await settle(transport.invoke(channel, payload));
      expect(refused.ok, `${channel} ${JSON.stringify(payload)}`).toBe(false);
    }
    expect(await storedPreferences()).toEqual(original);

    const dismissed = await settle(
      transport.invoke('preferences:update-onboarding-tips', {
        action: 'dismiss',
        tipId: 'worktree-chat',
      }),
    );
    expect(dismissed.ok, dismissed.message).toBe(true);
    expect(typeof (await readTips()).dismissed['worktree-chat']).toBe('string');

    const toggled = await settle(
      transport.invoke('preferences:update-suggestions', {
        action: 'set-enabled',
        enabled: !original.suggestions.enabled,
      }),
    );
    expect(toggled.ok, toggled.message).toBe(true);
    expect((await readSuggestions()).enabled).toBe(
      !original.suggestions.enabled,
    );

    const after = await storedPreferences();
    expect(after.chatDetail).toBe(original.chatDetail);
    expect(after.suggestions.dismissed).toEqual(original.suggestions.dismissed);
  } finally {
    if (transport !== null)
      await settle(
        transport.invoke('preferences:update-suggestions', {
          action: 'set-enabled',
          enabled: original.suggestions.enabled,
        }),
      );
    await desktop.window.evaluate(async (dismissedTips) => {
      await window.api.savePreferences({
        onboardingTipsDismissed: dismissedTips,
      });
    }, original.tips);
    controller.stop();
    await forgetController(controller.device.identity.deviceId);
  }
  expect(await storedPreferences()).toEqual(original);
});

test('owner: two tabs of one profile share one SharedWorker owner and one relay connection', async () => {
  test.setTimeout(180_000);
  const cdp = await browser.newBrowserCDPSession();
  try {
    const opened = relay.connectionsOpenedBy(primary.deviceId);
    const second = await primary.open('/chat');
    try {
      await expect(projectRow(second)).toBeVisible({ timeout: 60_000 });
      await waitForOwnerState(
        second,
        (state) => state.connection === 'connected',
        'the second tab to share the connection',
      );
      expect(await sharedWorkerTargets(cdp, second)).toHaveLength(1);
      expect(relay.connectionsOpenedBy(primary.deviceId)).toBe(opened);
      await expect(projectRow(primary.page)).toBeVisible();
    } finally {
      await second.close();
    }
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test('owner: with no visible tab the connection suspends after the hidden timeout and resumes with fresh auth', async () => {
  test.setTimeout(180_000);
  const cdp = await browser.newBrowserCDPSession();
  const second = await primary.open('/chat');
  try {
    await expect(projectRow(second)).toBeVisible({ timeout: 60_000 });
    const [owner] = await sharedWorkerTargets(cdp, primary.page);
    await evaluateInTarget(
      cdp,
      owner.targetId,
      `(() => {
        const native = globalThis.setTimeout;
        globalThis.setTimeout = function (callback, ms, ...rest) {
          return native.call(this, callback, ms === ${HIDDEN_DISCONNECT_MS} ? 2000 : ms, ...rest);
        };
        return true;
      })()`,
    );
    const opened = relay.connectionsOpenedBy(primary.deviceId);
    await setTabVisible(primary.page, false);
    await setTabVisible(second, false);
    await relay.waitFor((ids) => !ids.has(primary.deviceId), {
      label: 'the hidden profile to leave the relay',
    });
    await waitForOwnerState(
      primary.page,
      (state) => state.connection === 'suspended',
      'the owner to suspend',
    );

    await setTabVisible(primary.page, true);
    await relay.waitFor((ids) => ids.has(primary.deviceId), {
      label: 'the profile to rejoin the relay',
    });
    expect(relay.connectionsOpenedBy(primary.deviceId)).toBeGreaterThan(opened);
    await waitForOwnerState(
      primary.page,
      (state) =>
        state.connection === 'connected' &&
        state.computers.some(
          (computer) =>
            computer.deviceId === desktop.deviceId &&
            computer.session === 'open',
        ),
      'the owner to resume and reopen the session',
    );
    await expect(projectRow(primary.page)).toBeVisible({ timeout: 60_000 });
  } finally {
    await second.close();
    await cdp.detach().catch(() => undefined);
  }
});

test('owner: without SharedWorker the leader tab owns the connection and another tab takes over when it closes', async () => {
  test.setTimeout(300_000);
  const profile = await openProfile(await seedSessionCookie(userA.userId), {
    leaderTab: true,
  });
  let deviceId = null;
  try {
    const leader = await profile.open(
      webPairingLink(await openDesktopPairingLink()),
    );
    await expect(
      leader.getByTestId('chat-connect-direct-connected'),
    ).toBeVisible({
      timeout: 120_000,
    });
    await leader.getByTestId('chat-connect-direct-done').click();
    await expect(projectRow(leader)).toBeVisible({ timeout: 60_000 });
    const known = new Set([primary.deviceId, secondary.deviceId]);
    deviceId = (await browserControllers()).find(
      (controller) => !known.has(controller.deviceId),
    )?.deviceId;
    expect(deviceId).toBeTruthy();
    expect(leader.workers()).toHaveLength(1);

    const follower = await profile.open('/chat');
    await expect(projectRow(follower)).toBeVisible({ timeout: 60_000 });
    expect(follower.workers()).toHaveLength(0);
    const opened = relay.connectionsOpenedBy(deviceId);

    await leader.close();
    await expect.poll(() => follower.workers().length, POLL).toBe(1);
    await relay.waitFor(() => relay.connectionsOpenedBy(deviceId) > opened, {
      label: 'the new leader to connect',
    });
    await expect(projectRow(follower)).toBeVisible({ timeout: 60_000 });
    const turn = await registerChatReply('LEADER');
    await openWorktree(follower);
    await openNewChat(follower);
    await sendChat(follower, turn.prompt, turn.reply);
  } finally {
    await profile.close();
    if (deviceId) await forgetController(deviceId);
  }
});

test('owner: a key store that cannot be opened fails as identity_unavailable without joining the relay', async () => {
  test.setTimeout(180_000);
  const profile = await openProfile(await seedSessionCookie(userA.userId));
  try {
    const page = await profile.context.newPage();
    await page.goto('/robots.txt');
    await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open('canopy-remote-control', 99);
          request.onsuccess = () => {
            request.result.close();
            resolve(undefined);
          };
          request.onerror = () => reject(request.error);
        }),
    );
    const before = relay.connectedDeviceIds();
    await page.goto('/chat', { timeout: 300_000 });
    const state = await waitForOwnerState(
      page,
      (current) => current.connection === 'failed',
      'the owner to fail',
    );
    expect(state).toMatchObject({
      failure: 'identity_unavailable',
      computers: [],
    });
    await expect(notice(page, 'failure')).toBeVisible({ timeout: 30_000 });
    expect(
      [...relay.connectedDeviceIds()].filter((id) => !before.has(id)),
    ).toEqual([]);
  } finally {
    await profile.close();
  }
});

test('owner: the relay’s device cap refuses another browser as too_many_devices', async () => {
  test.setTimeout(180_000);
  const externalId = await externalIdOf(userC.userId);
  const { generateDeviceIdentity } = await import('@canopy/remote-session');
  const devices = [];
  const profile = await openProfile(seededSessionCookie(userC, { webServer }));
  try {
    for (let index = 0; index < RELAY_DEVICE_CAP; index += 1) {
      devices.push(
        await connectTestRelayDevice({
          relay,
          userExternalId: externalId,
          identity: await generateDeviceIdentity(),
          kind: 'browser',
          name: `Cap filler ${String(index + 1)}`,
        }),
      );
    }
    const page = await profile.open('/chat');
    const state = await waitForOwnerState(
      page,
      (current) => current.failure === 'too_many_devices',
      'the owner to report the device cap',
    );
    expect(state.computers).toEqual([]);
    const fillers = new Set(devices.map((device) => device.identity.deviceId));
    expect([...relay.refusedOverLimit()].some((id) => !fillers.has(id))).toBe(
      true,
    );
    await expect(notice(page, 'too-many-devices')).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    for (const device of devices) device.stop();
    await profile.close();
  }
});

test('inventory: the synced desktop inventory and the Marketplace serve over direct', async () => {
  test.setTimeout(720_000);
  const profile = await openProfile(await seedSessionCookie(userA.userId));
  try {
    const page = await profile.open('/account/plugins');

    const readInventory = () =>
      page.evaluate(async () => {
        const response = await fetch('/api/account/desktop-inventory');
        return { status: response.status, body: await response.json() };
      });
    await expect
      .poll(
        async () => {
          const { status, body } = await readInventory();
          return status === 200 &&
            body.device !== null &&
            body.documents.some(
              (document) => document.kind === 'installed_items',
            )
            ? 'synced'
            : status;
        },
        { timeout: 120_000 },
      )
      .toBe('synced');
    const inventory = (await readInventory()).body;

    const decoyId = randomUUID();
    const decoyUrl = `${REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK}/api/v1/desktop-app/desktop-inventory/documents?clientDeviceId=${encodeURIComponent(decoyId)}`;
    const decoyPayload = { items: [] };
    const decoySeed = await fetch(decoyUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${userA.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        clientDeviceId: decoyId,
        clientName: 'Decoy computer',
        documents: [
          {
            kind: 'installed_items',
            scopeKey: '',
            contentHash: createHash('sha256')
              .update(JSON.stringify(decoyPayload))
              .digest('hex'),
            capturedAt: new Date().toISOString(),
            payload: decoyPayload,
          },
        ],
      }),
    });
    expect(decoySeed.status).toBe(200);
    try {
      const scoped = await page.evaluate(async (relayDeviceId) => {
        const response = await fetch(
          `/api/account/desktop-inventory?relayDeviceId=${encodeURIComponent(relayDeviceId)}`,
        );
        return { status: response.status, body: await response.json() };
      }, desktop.deviceId);
      expect(scoped.status).toBe(200);
      expect(scoped.body.device?.clientDeviceId).toBe(
        inventory.device.clientDeviceId,
      );
    } finally {
      const decoyCleanup = await fetch(decoyUrl, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${userA.apiKey}` },
      });
      expect(decoyCleanup.ok).toBe(true);
    }
    const installedItems = inventory.documents.find(
      (document) => document.kind === 'installed_items',
    );
    expect(Array.isArray(installedItems.payload.items)).toBe(true);
    for (const item of installedItems.payload.items) {
      expect(typeof item.target.kind).toBe('string');
      expect(typeof item.removable).toBe('boolean');
      expect(Array.isArray(item.notices)).toBe(true);
    }

    const catalogStatuses = await page.evaluate(async () =>
      Promise.all(
        [
          '/api/account/pipeline-catalog/pipelines?limit=25',
          '/api/account/automation-catalog/automations?limit=25',
        ].map(async (path) => (await fetch(path)).status),
      ),
    );
    expect(catalogStatuses).toEqual([200, 200]);
    const manifest = await fetch(
      `${REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK}/api/v1/desktop-app/desktop-inventory/documents?clientDeviceId=${encodeURIComponent(inventory.device.clientDeviceId)}`,
      { headers: { Authorization: `Bearer ${userA.apiKey}` } },
    );
    expect(manifest.status).toBe(200);

    await page.goto('/account/plugins');
    await expect(page).toHaveURL(/\/portal\/plugins\//);
    await expect(page.getByTestId('remote-control-plugins-page')).toBeVisible({
      timeout: 60_000,
    });
    await expect(
      page.getByTestId('plugins-installed-status-error'),
    ).toHaveCount(0);
    await page.goto('/account/mcp');
    await expect(page).toHaveURL(/\/portal\/plugins\/mcp/);

    const syncedBefore = installedItems.syncedAt;
    await desktop.relaunch();
    await expect
      .poll(
        async () => {
          const { body } = await readInventory();
          const document = body.documents?.find(
            (candidate) => candidate.kind === 'installed_items',
          );
          return document !== undefined && document.syncedAt > syncedBefore;
        },
        { timeout: 120_000 },
      )
      .toBe(true);

    const documentsUrl = `${REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK}/api/v1/desktop-app/desktop-inventory/documents?clientDeviceId=${encodeURIComponent(inventory.device.clientDeviceId)}`;
    const ownDocumentCount = async () => {
      const response = await fetch(documentsUrl, {
        headers: { Authorization: `Bearer ${userA.apiKey}` },
      });
      expect(response.status).toBe(200);
      return (await response.json()).documents.length;
    };
    expect((await fetch(documentsUrl, { method: 'DELETE' })).status).toBe(401);
    const otherAccountDelete = await fetch(documentsUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userB.apiKey}` },
    });
    expect(otherAccountDelete.status).toBe(200);
    expect(await otherAccountDelete.json()).toEqual({ deleted: 0 });
    expect(await ownDocumentCount()).toBeGreaterThan(0);

    const allowOff = await desktop.window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(false),
    );
    expect(allowOff.allowIncoming).toBe(false);
    await relay.waitFor((ids) => !ids.has(desktop.deviceId), {
      label: 'the desktop to leave the relay',
    });

    const readUploadsPaused = async () =>
      (await readInventory()).body.device?.uploadsPaused;
    await expect
      .poll(async () => (await readUploadsPaused())?.reason, {
        ...POLL,
        timeout: 60_000,
      })
      .toBe('allow_incoming_off');
    const pausedSince = (await readUploadsPaused())?.since;
    expect(typeof pausedSince).toBe('string');
    expect(new Date(pausedSince).toISOString()).toBe(pausedSince);

    const optedOut = await desktop.window.evaluate(() =>
      window.api.remoteControl.setInventorySyncEnabled(false),
    );
    expect(optedOut.inventorySyncEnabled).toBe(false);
    await expect.poll(ownDocumentCount, { ...POLL, timeout: 90_000 }).toBe(0);
    await expect
      .poll(
        async () =>
          (await readRemoteControlState(desktop.window)).inventoryDeleteStatus,
        { ...POLL, timeout: 60_000 },
      )
      .toBe('idle');
    expect(await readInventory()).toEqual({
      status: 200,
      body: { device: null, documents: [] },
    });

    await desktop.window.evaluate(() =>
      window.api.remoteControl.setInventorySyncEnabled(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect(await ownDocumentCount()).toBe(0);
    await desktop.window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(true),
    );
    await relay.waitFor((ids) => ids.has(desktop.deviceId), {
      label: 'the desktop to rejoin the relay',
    });
    await expect
      .poll(
        async () =>
          (await readInventory()).body.documents?.some(
            (candidate) => candidate.kind === 'installed_items',
          ) ?? false,
        { timeout: 120_000 },
      )
      .toBe(true);
    expect(await ownDocumentCount()).toBeGreaterThan(0);
    await expect
      .poll(readUploadsPaused, { ...POLL, timeout: 60_000 })
      .toBeUndefined();

    await desktop.window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(false),
    );
    await expect
      .poll(async () => (await readUploadsPaused())?.reason, {
        ...POLL,
        timeout: 60_000,
      })
      .toBe('allow_incoming_off');
    await desktop.window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(true),
    );
    await relay.waitFor((ids) => ids.has(desktop.deviceId), {
      label: 'the desktop to rejoin the relay after the pause',
    });
    await expect
      .poll(readUploadsPaused, { ...POLL, timeout: 60_000 })
      .toBeUndefined();
    if (primary?.page) {
      await waitForOwnerState(
        primary.page,
        (state) =>
          state.computers.some(
            (computer) =>
              computer.deviceId === desktop.deviceId &&
              computer.session === 'open',
          ),
        'the paired browser to reconnect',
      );
    }
  } finally {
    await profile.close();
  }
});

test('script review: a direct browser reviews detected scripts, and the desktop sees the decision', async () => {
  test.setTimeout(300_000);
  const page = primary.page;
  const packagePath = path.join(
    desktop.demo.workspaces[0].worktreePath,
    'package.json',
  );
  const originalPackage = readFileSync(packagePath, 'utf8');
  const repositoryRoot = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-direct-web-scripts-'),
  );
  const fromBrowser = `direct-web-browser-${randomBytes(3).toString('hex')}`;
  const fromDesktop = `direct-web-desktop-${randomBytes(3).toString('hex')}`;
  try {
    const manifest = JSON.parse(originalPackage);
    writeFileSync(
      packagePath,
      `${JSON.stringify(
        {
          ...manifest,
          scripts: {
            ...manifest.scripts,
            [fromBrowser]: 'echo browser',
            [fromDesktop]: 'echo desktop',
          },
        },
        null,
        2,
      )}\n`,
    );
    await desktop.window.evaluate(
      (request) => window.api.scriptActions.rescan(request),
      scriptContext(),
    );
    await expect
      .poll(
        async () => [
          await desktopScriptStatus(fromBrowser),
          await desktopScriptStatus(fromDesktop),
        ],
        POLL,
      )
      .toEqual(['pending', 'pending']);

    primary.remoteControlRequests.length = 0;
    await page.reload();
    await expect(projectRow(page)).toBeVisible({ timeout: 60_000 });
    await openWorktree(page);
    await page
      .locator('[data-testid="script-actions-review-entry-open"]:visible')
      .first()
      .click({ timeout: 60_000 });
    const review = page.getByTestId('script-actions-review');
    await expect(review).toBeVisible({ timeout: 30_000 });
    await review
      .locator(
        `[data-testid="script-actions-row-select"][data-script-name="${fromBrowser}"]`,
      )
      .click();
    await review.getByTestId('script-actions-approve').click();
    await expect
      .poll(() => desktopScriptStatus(fromBrowser), POLL)
      .toBe('approved');
    const approvedRow = (name) =>
      review.locator(
        `[data-testid="script-actions-approved-row"][data-script-name="${name}"]`,
      );
    await expect(approvedRow(fromBrowser)).toBeVisible();

    await desktop.window.evaluate(
      async ({ request, name }) => {
        const snapshot = await window.api.scriptActions.list(request);
        const action = snapshot.actions.find((entry) => entry.name === name);
        await window.api.scriptActions.review({
          ...request,
          entries: [{ id: action.id, revision: action.revision }],
          decision: 'approve',
        });
      },
      { request: scriptContext(), name: fromDesktop },
    );
    await expect(approvedRow(fromDesktop)).toBeVisible({ timeout: 30_000 });
    expect(primary.remoteControlRequests).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(review).toBeHidden();

    const remoteUrl = seedScriptRepository(repositoryRoot, 'direct-web-notice');
    await page.getByTestId('remote-control-workspaces-header').hover();
    await page.getByTestId('remote-control-add-workspace').click();
    const dialog = page.getByTestId('chat-add-workspace-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Git repository URL')).toBeFocused();
    await dialog.getByLabel('Git repository URL').fill(remoteUrl);
    await dialog.getByTestId('chat-add-workspace-submit').click();
    await expect(dialog).toBeHidden({ timeout: 90_000 });
    const notice = page.getByTestId('toast-stack-card').filter({
      hasText:
        'Found 1 script in direct-web-notice. Open a worktree in this project to review it.',
    });
    await expect(notice).toBeVisible({ timeout: 60_000 });
    await expect(notice.getByTestId('toast-action')).toHaveCount(0);
    expect(primary.remoteControlRequests).toEqual([]);
  } finally {
    writeFileSync(packagePath, originalPackage, 'utf8');
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
});

function seedBaseBranchRepository(root, name) {
  const git = (cwd, args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      { cwd, encoding: 'utf8' },
    ).trim();
  const source = path.join(root, `${name}-source`);
  mkdirSync(source, { recursive: true });
  git(source, ['init', '-q', '-b', 'main']);
  writeFileSync(path.join(source, 'README.md'), 'main\n');
  git(source, ['add', 'README.md']);
  git(source, ['commit', '-q', '-m', 'main']);
  const mainTip = git(source, ['rev-parse', 'HEAD']);
  git(source, ['checkout', '-q', '-b', 'feature']);
  writeFileSync(path.join(source, 'README.md'), 'feature\n');
  git(source, ['commit', '-q', '-am', 'feature']);
  const featureTip = git(source, ['rev-parse', 'HEAD']);
  git(source, ['checkout', '-q', 'main']);
  const remote = path.join(root, `${name}.git`);
  git(root, ['clone', '-q', '--bare', source, remote]);
  return { url: `file://${remote}`, mainTip, featureTip };
}

test('New Task base branches: the browser lists the computer’s branches, starts from its default and creates a task from a picked branch', async () => {
  test.setTimeout(300_000);
  const page = primary.page;
  const name = `direct-web-bases-${randomBytes(3).toString('hex')}`;
  const repositoryRoot = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-direct-web-bases-'),
  );
  let controller = null;
  try {
    const seeded = seedBaseBranchRepository(repositoryRoot, name);
    expect(seeded.featureTip).not.toBe(seeded.mainTip);

    await page.goto('/chat', { timeout: 120_000 });
    await expect(projectRow(page)).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('remote-control-workspaces-header').hover();
    await page.getByTestId('remote-control-add-workspace').click();
    const dialog = page.getByTestId('chat-add-workspace-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Git repository URL')).toBeFocused();
    await dialog.getByLabel('Git repository URL').fill(seeded.url);
    await dialog.getByTestId('chat-add-workspace-submit').click();
    await expect(dialog).toBeHidden({ timeout: 90_000 });
    const desktopWorkspace = () =>
      desktop.window.evaluate(async (workspaceName) => {
        const { items } = await window.api.loadProjects();
        const item = items.find((entry) => entry.name === workspaceName);
        return item
          ? {
              id: item.id,
              type: item.type,
              worktreeIds: (item.worktrees ?? []).map((each) => each.uuid),
            }
          : null;
      }, name);
    await expect.poll(desktopWorkspace, POLL).not.toBeNull();
    const workspace = await desktopWorkspace();
    expect(workspace.type).toBe('single-repo');

    const link = await openDesktopPairingLink();
    const secret = /&secret=([A-Za-z0-9_-]{43})$/.exec(link)[1];
    controller = await pairTestBrowserController({
      relay,
      userExternalId: await externalIdOf(userA.userId),
      hostDeviceId: desktop.deviceId,
      proofSecret: new Uint8Array(Buffer.from(secret, 'base64url')),
    });
    const session = await controller.openSession();
    const read = await settle(
      session.transport.invoke('home:list-branch-targets', {
        workspaceId: workspace.id,
      }),
    );
    expect(read.ok, read.message).toBe(true);
    expect(read.value.supported).toBe(true);
    expect(read.value.defaultBranch).toBe('main');
    const entry = (branchName) =>
      read.value.branches.find((each) => each.name === branchName);
    expect(entry('main')).toMatchObject({
      hasLocalRef: true,
      hasRemoteRef: true,
    });
    expect(entry('feature')).toMatchObject({ hasRemoteRef: true });

    await page.getByTestId('remote-control-create-task').click();
    await expect(page.getByTestId('remote-control-new-task')).toBeVisible({
      timeout: 60_000,
    });
    const workspacePicker = page.getByTestId(
      'remote-control-new-task-workspace',
    );
    await expect(workspacePicker).toBeVisible({ timeout: 60_000 });
    await workspacePicker.click();
    await page
      .getByTestId('remote-control-new-task-workspace-option')
      .filter({ hasText: name })
      .click();
    await page.keyboard.press('Escape');
    await expect(workspacePicker).toContainText(name);
    const baseTrigger = page.getByTestId(
      'remote-control-new-task-branch-button',
    );
    await expect(baseTrigger).toHaveAttribute('data-target-kind', 'branch', {
      timeout: 60_000,
    });
    await expect(baseTrigger).toContainText('main');

    await baseTrigger.click();
    await page
      .getByTestId('remote-control-new-task-branch-tab-branches')
      .click();
    await expect(
      page.getByTestId('remote-control-new-task-branch-branch-main-local'),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByTestId('remote-control-new-task-branch-branch-main-remote'),
    ).toBeVisible();
    await page
      .getByTestId('remote-control-new-task-branch-branch-feature')
      .click();
    await expect(baseTrigger).toContainText('feature');

    const { prompt } = await registerChatReply('Base');
    const newTaskComposer = composer(page);
    await expect(newTaskComposer).toHaveAttribute('contenteditable', 'true', {
      timeout: 60_000,
    });
    await newTaskComposer.fill(prompt);
    const send = page.getByTestId('remote-control-chat-send');
    await expect(send).toBeEnabled();
    await send.click();
    await expect
      .poll(async () => (await desktopWorkspace())?.worktreeIds.length, {
        ...POLL,
        timeout: 90_000,
      })
      .toBeGreaterThan(workspace.worktreeIds.length);
    const created = (await desktopWorkspace()).worktreeIds.find(
      (id) => !workspace.worktreeIds.includes(id),
    );
    const worktreePath = await desktop.window.evaluate(
      (request) => window.api.getWorktreePath(request),
      { projectId: workspace.id, worktreeId: created },
    );
    await expect
      .poll(
        () => {
          try {
            return execFileSync('git', ['rev-parse', 'HEAD'], {
              cwd: worktreePath,
              encoding: 'utf8',
            }).trim();
          } catch {
            return null;
          }
        },
        { ...POLL, timeout: 60_000 },
      )
      .toBe(seeded.featureTip);
  } finally {
    if (controller !== null) {
      controller.stop();
      await forgetController(controller.device.identity.deviceId);
    }
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
});

test('signing out detaches the owner: the profile leaves the relay and the page keeps no remote state', async () => {
  test.setTimeout(180_000);
  const page = secondary.page;
  await expect(projectRow(page)).toBeVisible({ timeout: 60_000 });
  expect(relay.connectedDeviceIds().has(secondary.deviceId)).toBe(true);
  await page.getByTestId('sidebar-account-menu-trigger').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login\?signedOut=(?:1|unconfirmed)$/, {
    timeout: 60_000,
  });
  await relay.waitFor((ids) => !ids.has(secondary.deviceId), {
    label: 'the signed-out profile to leave the relay',
  });
  await page.goto('/chat');
  await expect(page.getByText(PROJECT_NAME)).toHaveCount(0);
  expect(relay.connectedDeviceIds().has(secondary.deviceId)).toBe(false);
});

test('another account’s browser cannot see or reach this computer', async () => {
  test.setTimeout(180_000);
  const other = await openProfile(seededSessionCookie(userB, { webServer }));
  try {
    const page = await other.open('/chat?pair=1');
    const state = await waitForOwnerState(
      page,
      (current) => current.connection === 'connected',
      'the other account to connect',
    );
    expect(state.computers).toEqual([]);
    await expect(page.getByTestId('chat-connect-device-dialog')).toBeVisible();
    await expect(
      page.getByTestId(`chat-connect-direct-computer-${desktop.deviceId}`),
    ).toHaveCount(0);

    const { generateDeviceIdentity } = await import('@canopy/remote-session');
    const probe = await connectTestRelayDevice({
      relay,
      userExternalId: await externalIdOf(userB.userId),
      identity: await generateDeviceIdentity(),
      kind: 'browser',
    });
    try {
      expect(
        probe.client.peers.some((peer) => peer.deviceId === desktop.deviceId),
      ).toBe(false);
      expect(hostPublicKey).toBeTruthy();
      const reach = await settle(
        probe.sessions.connect({
          peerDeviceId: desktop.deviceId,
          purpose: 'control',
          pinnedPeerPublicKey: hostPublicKey,
          delegation: null,
        }),
      );
      expect(reach.ok).toBe(false);
    } finally {
      probe.stop();
    }
  } finally {
    await other.close();
  }
});

test('removing the browser in desktop Settings ends its control: the page asks to pair again', async () => {
  test.setTimeout(180_000);
  const page = primary.page;
  await expect(projectRow(page)).toBeVisible({ timeout: 60_000 });
  await desktop.app.openSettings();
  await desktop.window.getByTestId('settings-nav-remote-access').click();
  const row = desktop.window.getByTestId(
    `settings-remote-access-controller-${primary.deviceId}`,
  );
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText('Browser');
  await desktop.window
    .getByTestId(`settings-remote-access-controller-remove-${primary.deviceId}`)
    .click();
  await desktop.window
    .getByTestId('settings-remote-access-remove-confirm')
    .click();
  await expect(row).toHaveCount(0, { timeout: 30_000 });
  expect(
    (await browserControllers()).some(
      (controller) => controller.deviceId === primary.deviceId,
    ),
  ).toBe(false);

  await expect(notice(page, 'pair-again')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(PROJECT_NAME)).toHaveCount(0);
  await waitForOwnerState(
    page,
    (state) =>
      state.computers.some(
        (computer) =>
          computer.deviceId === desktop.deviceId &&
          computer.paired === 'unpaired',
      ),
    'the owner to drop the pairing',
  );
  await page.reload();
  await expect(notice(page, 'pair-again')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(PROJECT_NAME)).toHaveCount(0);
});
