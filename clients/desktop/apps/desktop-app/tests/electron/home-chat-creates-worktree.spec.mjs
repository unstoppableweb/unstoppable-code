import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';
import { withBundledBinaryOverridesScrubbed } from './seeders/bundledBinaryOverrides.mjs';
import {
  DEFAULT_MOCK_BASE_URL,
  getScenarioActivity,
  registerScenario,
  seedCoworkWorkspace,
  seedWorktreeChat,
} from './seeders/index.mjs';

const DEMO_APP_ID = 'ts-pnpm-vite';

const KEPT_CHAT_ID = 'kept-message-chat';
const PRIVATE_DRAFT_PREFIX = 'canopy:private-chat-draft:v1:';

function chatComposer(window) {
  return window
    .locator('[data-testid="panel-content-chat"]:visible')
    .first()
    .locator('[data-chat-composer-root]')
    .getByRole('textbox')
    .first();
}

function lostReplyNotice(window) {
  return window
    .getByText("Couldn't confirm whether your message was sent")
    .first();
}

function privateDrafts(window) {
  return window.evaluate(
    (prefix) =>
      Object.keys(window.localStorage)
        .filter((key) => key.startsWith(prefix))
        .map((key) => {
          const raw = window.localStorage.getItem(key) ?? '{}';
          const { owner, chatId, sent } = JSON.parse(raw);
          return { owner, chatId, sent, text: raw };
        }),
    PRIVATE_DRAFT_PREFIX,
  );
}

async function overrideAccount(electronApp, account) {
  await ensureShellInvokeOverrides(electronApp);
  await electronApp.evaluate((_electron, initial) => {
    const scope = globalThis.__canopyE2eInvokeOverrides;
    const state = initial;
    globalThis.__messageAccount = state;
    scope.onCleanup(() => {
      delete globalThis.__messageAccount;
    });
    scope.override('workspace-context:get', async (forward, event, ...args) => {
      if (state.unreadable) throw new Error('The account could not be read.');
      const answer = {
        ...(await forward(event, ...args)),
        identityGeneration: state.identityGeneration,
      };
      delete answer.messageOwnerEnrichedFrom;
      delete answer.messageOwner;
      if (state.known) answer.messageOwner = `account:${state.who}`;
      return answer;
    });
    scope.override(
      'settings:load-canopy-cloud-account',
      async (forward, event, ...args) => {
        const real = await forward(event, ...args);
        if (state.who === undefined) return real;
        return {
          ...(real ?? {}),
          read: 'ok',
          account: {
            name: `Account ${state.who}`,
            email: `${state.who}@example.test`,
            role: 'DEVELOPER',
            ...(real?.account ?? {}),
            id: state.who,
          },
        };
      },
    );
  }, account);
}

async function changeAccount(electronApp, window, account) {
  await electronApp.evaluate((_electron, next) => {
    Object.assign(globalThis.__messageAccount, next);
  }, account);
  const context = await window.evaluate(() =>
    window.api.workspaceContext.get(),
  );
  await electronApp.evaluate(({ BrowserWindow }, state) => {
    for (const each of BrowserWindow.getAllWindows())
      each.webContents.send('workspace-context:changed', {
        ...state,
        reason: 'account-change',
      });
  }, context);
}

function rememberKeptCopies(window) {
  return window.evaluate((prefix) => {
    const write = Storage.prototype.setItem;
    globalThis.__keptCopies = [];
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith(prefix)) globalThis.__keptCopies.push([key, value]);
      return write.call(this, key, value);
    };
  }, PRIVATE_DRAFT_PREFIX);
}

const keptCopyCount = (window) =>
  window.evaluate(() => globalThis.__keptCopies.length);

async function closeWithKeptCopy(electronApp, userDataDir, change = {}) {
  const window = await electronApp.firstWindow();
  const key = `${PRIVATE_DRAFT_PREFIX}put-back-${randomUUID()}`;
  await window.evaluate(
    ({ putBack, changed, prefix }) => {
      const [, value] = globalThis.__keptCopies.at(-1);
      for (const each of Object.keys(window.localStorage))
        if (each.startsWith(prefix)) window.localStorage.removeItem(each);
      window.localStorage.setItem(
        putBack,
        JSON.stringify({ ...JSON.parse(value), ...changed }),
      );
    },
    { putBack: key, changed: change, prefix: PRIVATE_DRAFT_PREFIX },
  );
  await restoreShellInvokeOverrides(electronApp);
  await closeCanopy(electronApp, userDataDir, { keepUserData: true });
  const saved = ['.', 'electron-profile']
    .map((profile) =>
      path.join(userDataDir, profile, 'Local Storage', 'leveldb'),
    )
    .filter((folder) => existsSync(folder))
    .flatMap((folder) =>
      readdirSync(folder).map((name) =>
        readFileSync(path.join(folder, name), 'latin1'),
      ),
    )
    .some((content) => content.includes(key));
  expect(saved, 'the kept copy is on disk before the relaunch').toBe(true);
}

function keptChatScope(userDataDir) {
  const projectId = `demo-${DEMO_APP_ID}`;
  return {
    projectId,
    worktreeId: seededWorktreeIdentity(userDataDir, projectId, 'demo-main').id,
  };
}

function timesHeld(window, userDataDir, text) {
  return window.evaluate(
    async ({ scope, chatId, wanted }) => {
      const queues = await window.api.chat.getChatQueueSnapshot(scope);
      const page = await window.api.chat.getTranscriptPage({
        ...scope,
        chatId,
      });
      const { tabsFile } = await window.api.chat.getState(scope);
      const holds = (row) => JSON.stringify(row).includes(wanted);
      const inputs = tabsFile.tabs
        .filter((tab) => tab.id === chatId)
        .flatMap((tab) => tab.inputDelivery?.rows ?? []);
      return {
        steered: inputs.filter(holds).length,
        queued: queues.flatMap(({ queue }) => queue).filter(holds).length,
        saved: page.messages.filter((row) => row.role === 'user' && holds(row))
          .length,
      };
    },
    {
      scope: keptChatScope(userDataDir),
      chatId: KEPT_CHAT_ID,
      wanted: text,
    },
  );
}

const EARLIER_TURNS = 310;

const longHistory = () =>
  Array.from({ length: EARLIER_TURNS }, (_, turn) => {
    const timestamp = Date.parse('2026-04-10T12:00:00.000Z') + turn * 2_000;
    const last = turn === EARLIER_TURNS - 1;
    return [
      {
        id: `earlier-user-${turn}`,
        role: 'user',
        timestamp,
        blocks: [{ type: 'text', text: `Earlier question ${turn}.` }],
      },
      {
        id: `earlier-assistant-${turn}`,
        role: 'assistant',
        timestamp: timestamp + 1_000,
        blocks: [
          {
            type: 'text',
            text: last ? 'Earlier reply in this chat.' : `Answer ${turn}.`,
          },
        ],
      },
    ];
  }).flat();

function seedKeptMessageChat(prefix, messages) {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  seedDemoWorkspaces({ userDataDir, apps: [DEMO_APP_ID] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: `demo-${DEMO_APP_ID}`,
    worktreeId: 'demo-main',
    providerType: 'claude',
    tabs: [
      {
        id: KEPT_CHAT_ID,
        title: 'Kept message',
        providerType: 'claude',
        model: 'sonnet',
        blocks: [{ type: 'text', text: 'Earlier reply in this chat.' }],
        ...(messages && { messages }),
      },
    ],
  });
  return userDataDir;
}

async function openKeptMessageChat(app) {
  await app.openMainPage();
  await app.selectWorktree('demo-main');
  await expect(
    app.window.getByText('Earlier reply in this chat.').first(),
  ).toBeVisible({ timeout: 30_000 });
}

async function loseSendReplies(electronApp, takeLater = false) {
  await ensureShellInvokeOverrides(electronApp);
  await electronApp.evaluate((_electron, later) => {
    const scope = globalThis.__canopyE2eInvokeOverrides;
    scope.override('chat:send-message', async (forward, event, ...args) => {
      if (later)
        setTimeout(() => {
          forward(event, ...args).catch((error) => console.error(error));
        }, 2_000);
      throw new Error('The reply to this send was lost.');
    });
  }, takeLater);
}

async function waitForHomeWorkspaceSelection(homePage) {
  await expect(homePage.getByTestId('home-surface')).toHaveAttribute(
    'data-workspace-selected',
    'true',
  );
}

async function pastePicture(composer) {
  await composer.evaluate((element) => {
    const bytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      ),
      (char) => char.charCodeAt(0),
    );
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'design.png', { type: 'image/png' }));
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

async function ensureShellInvokeOverrides(electronApp) {
  await electronApp.evaluate(({ ipcMain }) => {
    if (globalThis.__canopyE2eInvokeOverrides) return;
    const cleanups = [];
    globalThis.__canopyE2eInvokeOverrides = {
      onCleanup(fn) {
        cleanups.push(fn);
      },
      override(channel, handler) {
        const original = ipcMain._invokeHandlers.get(channel);
        if (typeof original !== 'function') {
          throw new Error(`Expected ${channel} handler to be registered`);
        }
        const forward = async (event, ...args) => original(event, ...args);
        const wrapped = (event, ...args) => handler(forward, event, ...args);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, wrapped);
        const installed = ipcMain._invokeHandlers.get(channel);
        let restored = false;
        const restore = () => {
          if (restored) return;
          restored = true;
          if (ipcMain._invokeHandlers.get(channel) === installed) {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, original);
          }
        };
        cleanups.push(restore);
        return restore;
      },
      restoreAll() {
        const errors = [];
        for (let i = cleanups.length - 1; i >= 0; i -= 1) {
          try {
            cleanups[i]();
          } catch (error) {
            errors.push(error);
          }
        }
        cleanups.length = 0;
        if (errors.length > 0) {
          throw errors[0];
        }
      },
    };
  });
}

async function restoreShellInvokeOverrides(electronApp) {
  try {
    await electronApp.evaluate(() => {
      const scope = globalThis.__canopyE2eInvokeOverrides;
      if (!scope) return;
      delete globalThis.__canopyE2eInvokeOverrides;
      scope.restoreAll();
    });
  } catch (error) {
    const proc = electronApp.process?.();
    if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
      return;
    }
    throw error;
  }
}

test.describe('Home chat send', () => {
  test('workspace startup admits Home only after the local boot barrier settles, including reloads', async () => {
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-startup-'),
    );
    seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await window.evaluate(() => window.api.waitForWorkspaceStartup());
      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const ready = new Promise((resolve) => {
          globalThis.__releaseHomeStartup = resolve;
        });
        scope.onCleanup(() => {
          globalThis.__releaseHomeStartup?.();
          delete globalThis.__releaseHomeStartup;
        });
        scope.override('app:workspace-startup-wait', () => ready);
      });
      await window.reload();
      const loading = window.getByTestId('workspace-startup-loading');
      await expect(loading).toBeVisible();
      await expect(window.getByTestId('sidebar-create-task')).toHaveCount(0);
      await expect(window.getByTestId('home-composer-editor')).toHaveCount(0);
      await window.reload();
      await expect(loading).toBeVisible();
      await expect(loading.getByText(/^Still starting \S.*…$/)).toBeVisible({
        timeout: 15_000,
      });
      await expect(window.getByTestId('sidebar-create-task')).toHaveCount(0);
      await electronApp.evaluate(() => {
        globalThis.__releaseHomeStartup();
        delete globalThis.__releaseHomeStartup;
      });
      const firstFrame = await window.waitForFunction(() => {
        const sidebar = document.querySelector('[data-testid="app-sidebar"]');
        if (!sidebar) return null;
        const cover = document.querySelector(
          '[data-testid="app-loading-screen"]',
        );
        if (cover && getComputedStyle(cover).opacity === '1') {
          if (!sidebar.closest('[inert]')) return { exposedWhileCovered: true };
          return null;
        }
        const home = document.querySelector(
          '[data-testid="page-home"] [data-testid="home-surface"], [data-testid="home-loading"]',
        );
        return { hasHome: Boolean(home?.getClientRects().length) };
      });
      expect(await firstFrame.jsonValue()).toEqual({ hasHome: true });
      await app.waitForShell({ timeout: 30_000 });
      await expect(loading).toHaveCount(0);
      await expect(window.getByTestId('app-loading-screen')).toHaveCount(0);
      await expect(
        window.locator('[inert] [data-testid="app-sidebar"]'),
      ).toHaveCount(0);
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      await window.getByTestId('sidebar-create-task').click();
      const home = window.getByTestId('page-home');
      await expect(home).toBeVisible();
      await waitForHomeWorkspaceSelection(home);
      await expect(home.getByTestId('home-composer-editor')).toBeVisible();
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('an unborn source preserves the draft before any worktree or chat and recovers after a first commit', async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-unborn-'),
    );
    const summary = seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const repoPath = summary.workspaces[0].repoPath;
    const git = (args) =>
      execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
    git(['update-ref', '-d', 'HEAD']);
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
      await window.getByTestId('sidebar-create-task').click();
      const home = window.getByTestId('page-home');
      await waitForHomeWorkspaceSelection(home);
      const picker = home.getByTestId('home-branch-picker-button');
      await expect(picker).toHaveAttribute('data-source-no-commits', 'true');
      const prompt = 'Investigate the failing health-check endpoint.';
      await home.getByTestId('home-composer-editor').fill(prompt);
      await home.getByTestId('home-send-button').click();
      await window.keyboard.press('Enter');
      await expect(home.getByTestId('home-composer-error')).toContainText(
        'has no commits yet. Create a first commit on this branch, then send again.',
      );
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        prompt,
      );
      await expect(window.getByTestId('worktree-row')).toHaveCount(0);
      await expect(window.getByTestId('panel-content-chat')).toHaveCount(0);
      const projects = await window.evaluate(() => window.api.loadProjects());
      expect(
        projects.items.find((item) => item.id === `demo-${DEMO_APP_ID}`)
          ?.worktrees,
      ).toEqual([]);

      git([
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '--no-verify',
        '-m',
        'First commit',
      ]);
      await window.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(picker).not.toHaveAttribute(
        'data-source-no-commits',
        'true',
      );
      await expect(home.getByTestId('home-composer-error')).toHaveCount(0);
      await home.getByTestId('home-send-button').click();
      await expect(home).toHaveCount(0);
      await expect(window.getByTestId('worktree-row')).toHaveCount(1, {
        timeout: 60_000,
      });
      await expect(
        window.getByTestId('panel-content-chat').getByText(prompt).first(),
      ).toBeVisible({ timeout: 30_000 });
      await expect(window.getByTestId('worktree-error-notice')).toHaveCount(0);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('New task keeps an unsent draft, and a send a reload cut off before it was dispatched, across a reload (CAN-6798)', async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-draft-reload-'),
    );
    seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      const openHome = async () => {
        await window.getByTestId('sidebar-create-task').click();
        const home = window.getByTestId('page-home');
        await waitForHomeWorkspaceSelection(home);
        return home;
      };
      let home = await openHome();
      const prompt = 'Draft the release notes for the health-check fix.';
      await home.getByTestId('home-composer-editor').fill(prompt);

      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      home = await openHome();
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        prompt,
      );

      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        globalThis.__homeWorktreeCreate = { called: false };
        scope.onCleanup(() => {
          delete globalThis.__homeWorktreeCreate;
        });
        scope.override('worktree:create', () => {
          globalThis.__homeWorktreeCreate.called = true;
          return new Promise(() => {});
        });
      });
      await home.getByTestId('home-send-button').click();
      await expect
        .poll(() =>
          electronApp.evaluate(() => globalThis.__homeWorktreeCreate.called),
        )
        .toBe(true);
      await expect
        .poll(() =>
          window.evaluate(() => {
            const key = Object.keys(window.localStorage).find((each) =>
              each.startsWith('canopy:home-draft:v1:'),
            );
            const record =
              key === undefined
                ? null
                : JSON.parse(window.localStorage.getItem(key) ?? '{}');
            return {
              draft: record?.draft?.text ?? null,
              dispatched: record?.outbox !== undefined,
            };
          }),
        )
        .toEqual({ draft: prompt, dispatched: false });
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      home = await openHome();
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        prompt,
      );
      await expect(home.locator('[data-testid^="home-outbox-"]')).toHaveCount(
        0,
      );
      await expect(window.getByTestId('worktree-row')).toHaveCount(0);
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('A Home draft saved with a Linear ticket snapshot, or a provider-neutral issue snapshot, still sends each as an issue snapshot after a reload (CAN-11058)', async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-hid-'));
    seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const snapshotDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-issue-snapshots-'),
    );
    const snapshots = ['linear-can-7.md', 'linear-can-8.md'].map((name) => {
      const absolutePath = path.join(snapshotDir, name);
      writeFileSync(absolutePath, `# ${name}\n\nFix the health check.\n`);
      return absolutePath;
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      const openHome = async () => {
        await window.getByTestId('sidebar-create-task').click();
        const home = window.getByTestId('page-home');
        await waitForHomeWorkspaceSelection(home);
        return home;
      };
      let home = await openHome();
      const prompt = 'Start on the attached tickets.';
      await home.getByTestId('home-composer-editor').fill(prompt);
      await expect
        .poll(() =>
          window.evaluate(() => {
            const key = Object.keys(window.localStorage).find((each) =>
              each.startsWith('canopy:home-draft:v1:'),
            );
            return key === undefined
              ? null
              : (JSON.parse(window.localStorage.getItem(key) ?? '{}')?.draft
                  ?.text ?? null);
          }),
        )
        .toBe(prompt);
      await window.evaluate(([legacy, neutral]) => {
        const key = Object.keys(window.localStorage).find((each) =>
          each.startsWith('canopy:home-draft:v1:'),
        );
        if (key === undefined) throw new Error('No saved Home draft');
        const record = JSON.parse(window.localStorage.getItem(key) ?? '{}');
        record.draft.attachments = [
          {
            filename: 'linear-can-7.md',
            absolutePath: legacy,
            promptKind: 'linear-ticket',
          },
          {
            filename: 'linear-can-8.md',
            absolutePath: neutral,
            promptKind: 'issue:linear',
          },
        ];
        const saved = JSON.stringify(record);
        const keep = () => window.localStorage.setItem(key, saved);
        keep();
        window.addEventListener('beforeunload', keep);
        window.addEventListener('pagehide', keep);
      }, snapshots);

      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      home = await openHome();
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        prompt,
      );
      await expect(home.getByTestId('attachment-pill')).toHaveCount(2);

      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        globalThis.__homeIssueSend = { kinds: null };
        scope.onCleanup(() => {
          delete globalThis.__homeIssueSend;
        });
        scope.override('chat:send-message', (_forward, _event, request) => {
          globalThis.__homeIssueSend.kinds = (
            request?.attachmentPromptContexts ?? []
          ).map((context) => context.promptKind);
          return new Promise(() => {});
        });
      });
      await home.getByTestId('home-send-button').click();
      await expect
        .poll(
          () => electronApp.evaluate(() => globalThis.__homeIssueSend.kinds),
          { timeout: 60_000 },
        )
        .toEqual(['linear-ticket', 'issue:linear']);
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('New task brings nothing back after a reload when a Cowork first message was taken before its work entries refreshed (CAN-6798)', async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-cowork-reload-'),
    );
    seedCoworkWorkspace({
      userDataDir,
      workspaceId: 'cowork-reload',
      name: 'Reload notes',
      collapsed: false,
      seedMessage: false,
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const state = { accepted: false, holding: false };
        globalThis.__homeCoworkSend = state;
        scope.onCleanup(() => {
          state.holding = false;
          delete globalThis.__homeCoworkSend;
        });
        scope.override('chat:send-message', async (forward, event, ...args) => {
          const result = await forward(event, ...args);
          state.accepted = true;
          state.holding = true;
          return result;
        });
        scope.override('work-entries:list', (forward, event, ...args) =>
          state.holding ? new Promise(() => {}) : forward(event, ...args),
        );
      });
      let home = await app.openHomeForProject('cowork-reload');
      const prompt = 'Summarise the reload notes for the team.';
      await home.getByTestId('home-composer-editor').fill(prompt);
      await home.getByTestId('home-send-button').click();
      await expect
        .poll(() =>
          electronApp.evaluate(() => globalThis.__homeCoworkSend.accepted),
        )
        .toBe(true);

      await electronApp.evaluate(() => {
        globalThis.__homeCoworkSend.holding = false;
      });
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      await window.getByTestId('sidebar-create-task').click();
      home = window.getByTestId('page-home');
      await expect(home.getByTestId('home-surface')).toBeVisible();
      await expect
        .poll(() =>
          window.evaluate(() => {
            const key = Object.keys(window.localStorage).find((each) =>
              each.startsWith('canopy:home-draft:v1:'),
            );
            const record =
              key === undefined
                ? null
                : JSON.parse(window.localStorage.getItem(key) ?? '{}');
            return {
              draft: record?.draft?.text ?? null,
              outbox: record?.outbox ?? null,
            };
          }),
        )
        .toEqual({ draft: null, outbox: null });
      await expect(home.getByTestId('home-composer-editor')).not.toContainText(
        prompt,
      );
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('New task never clears a newer draft when an earlier Cowork send finishes, even the same text in another project (CAN-6798)', async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-newer-draft-'),
    );
    seedCoworkWorkspace({
      userDataDir,
      workspaceId: 'cowork-first',
      name: 'First notes',
      chatId: 'cowork-first-chat',
      collapsed: false,
      seedMessage: false,
    });
    seedCoworkWorkspace({
      userDataDir,
      workspaceId: 'cowork-second',
      name: 'Second notes',
      chatId: 'cowork-second-chat',
      collapsed: false,
      seedMessage: false,
      mergeIndex: true,
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const state = {
          called: false,
          done: false,
          disposed: false,
          release: () => {},
        };
        globalThis.__homeHeldSend = state;
        scope.onCleanup(() => {
          state.disposed = true;
          state.release();
          delete globalThis.__homeHeldSend;
        });
        scope.override('chat:send-message', async (forward, event, ...args) => {
          state.called = true;
          await new Promise((resolve) => {
            state.release = resolve;
          });
          if (state.disposed) return undefined;
          const result = await forward(event, ...args);
          state.done = true;
          return result;
        });
      });
      const prompt = 'Summarise the notes for the team.';
      let home = await app.openHomeForProject('cowork-first');
      await home.getByTestId('home-composer-editor').fill(prompt);
      await home.getByTestId('home-send-button').click();
      await expect
        .poll(() =>
          electronApp.evaluate(() => globalThis.__homeHeldSend.called),
        )
        .toBe(true);

      home = await app.openHomeForProject('cowork-second');
      await home.getByTestId('home-composer-editor').fill(prompt);
      await electronApp.evaluate(() => {
        globalThis.__homeHeldSend.release();
      });
      await expect
        .poll(() => electronApp.evaluate(() => globalThis.__homeHeldSend.done))
        .toBe(true);

      home = await app.openHomeForProject('cowork-second');
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        prompt,
      );
      await expect
        .poll(
          () =>
            window.evaluate(() => {
              const key = Object.keys(window.localStorage).find((each) =>
                each.startsWith('canopy:home-draft:v1:'),
              );
              const record =
                key === undefined
                  ? null
                  : JSON.parse(window.localStorage.getItem(key) ?? '{}');
              return {
                draft: record?.draft?.text ?? null,
                outbox: record?.outbox ?? null,
              };
            }),
          { timeout: 5_000 },
        )
        .toEqual({ draft: prompt, outbox: null });
      await expect(home.getByTestId('home-composer-editor')).toBeVisible();
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('New task brings back a Cowork first message main refused as a draft with its picture, into an empty New task or else kept beside a newer one (CAN-6798)', async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-refused-kept-'),
    );
    seedCoworkWorkspace({
      userDataDir,
      workspaceId: 'cowork-refused',
      name: 'Refused notes',
      chatId: 'cowork-refused-chat',
      collapsed: false,
      seedMessage: false,
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const state = { calls: 0, disposed: false, release: () => {} };
        globalThis.__homeRefusedSend = state;
        scope.onCleanup(() => {
          state.disposed = true;
          state.release();
          delete globalThis.__homeRefusedSend;
        });
        scope.override('chat:send-message', async () => {
          state.calls += 1;
          await new Promise((resolve) => {
            state.release = resolve;
          });
          if (state.disposed) return undefined;
          return {
            refusedSend: {
              code: 'background_service_unavailable',
              message: 'Main refused this message.',
            },
          };
        });
      });
      const prompt = 'Summarise the refused notes for the team.';
      const newer = 'Pricing notes for later.';
      const record = () =>
        window.evaluate(() => {
          const key = Object.keys(window.localStorage).find((each) =>
            each.startsWith('canopy:home-draft:v1:'),
          );
          const saved =
            key === undefined
              ? null
              : JSON.parse(window.localStorage.getItem(key) ?? '{}');
          return {
            kept: (saved?.kept ?? []).map((each) => each.text),
            outbox: saved?.outbox ?? null,
          };
        });
      let home = await app.openHomeForProject('cowork-refused');
      await home.getByTestId('home-composer-editor').fill(prompt);
      await pastePicture(home.getByTestId('home-composer-editor'));
      await expect(home.getByTestId('attachment-pill')).toHaveCount(1);
      await home.getByTestId('home-send-button').click();
      await expect
        .poll(() =>
          electronApp.evaluate(() => globalThis.__homeRefusedSend.calls),
        )
        .toBe(1);
      await electronApp.evaluate(() => {
        globalThis.__homeRefusedSend.release();
      });
      home = await app.openHomeForProject('cowork-refused');
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        prompt,
        { timeout: 15_000 },
      );
      await expect(home.getByTestId('attachment-pill')).toHaveCount(1);
      await expect.poll(record).toEqual({ kept: [], outbox: null });

      await home.getByTestId('home-send-button').click();
      await expect
        .poll(() =>
          electronApp.evaluate(() => globalThis.__homeRefusedSend.calls),
        )
        .toBe(2);
      home = await app.openHomeForProject('cowork-refused');
      await home.getByTestId('home-composer-editor').fill(newer);
      await electronApp.evaluate(() => {
        globalThis.__homeRefusedSend.release();
      });

      await expect(home.getByTestId('home-kept-draft')).toContainText(prompt, {
        timeout: 15_000,
      });
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        newer,
      );
      await expect.poll(record).toEqual({ kept: [prompt], outbox: null });
      await home.getByTestId('home-composer-editor').fill('');
      await home.getByTestId('home-kept-draft-move').click();
      await expect(home.getByTestId('home-composer-editor')).toContainText(
        prompt,
      );
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('New task holds a local first message main refused exactly once, while its chat shows why (CAN-6798)', async () => {
    test.setTimeout(150_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-held-by-chat-'),
    );
    seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      const openHome = async () => {
        await window.getByTestId('sidebar-create-task').click();
        const page = window.getByTestId('page-home');
        await waitForHomeWorkspaceSelection(page);
        return page;
      };
      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const state = { calls: 0, disposed: false, release: () => {} };
        globalThis.__homeHeldByChat = state;
        scope.onCleanup(() => {
          state.disposed = true;
          state.release();
          delete globalThis.__homeHeldByChat;
        });
        scope.override('chat:send-message', async () => {
          state.calls += 1;
          await new Promise((resolve) => {
            state.release = resolve;
          });
          if (state.disposed) return undefined;
          return {
            refusedSend: {
              code: 'background_service_unavailable',
              message: 'Main refused this message.',
            },
          };
        });
      });
      const prompt = 'Draft the release notes for the failed send.';
      const home = await openHome();
      await home.getByTestId('home-composer-editor').fill(prompt);
      await home.getByTestId('home-send-button').click();
      await expect
        .poll(
          () => electronApp.evaluate(() => globalThis.__homeHeldByChat.calls),
          { timeout: 60_000 },
        )
        .toBe(1);
      await electronApp.evaluate(() => {
        globalThis.__homeHeldByChat.release();
      });

      await expect(
        home.getByText('Main refused this message.', { exact: true }),
      ).toBeVisible({ timeout: 15_000 });
      await window
        .locator(
          `[data-testid="worktree-row"][data-project-id="demo-${DEMO_APP_ID}"]`,
        )
        .first()
        .click();
      await expect(window.getByTestId('chat-input-send-refused')).toContainText(
        'Main refused this message.',
      );
      await expect(window.getByTestId('chat-input-send-refused')).toBeVisible();
      await expect(
        window.getByTestId('first-send-failed-notice-retry'),
      ).toHaveCount(0);
      const later = await openHome();
      await expect(later.getByTestId('home-composer-editor')).toContainText(
        prompt,
        { timeout: 15_000 },
      );
      await expect(later.getByTestId('home-kept-draft')).toHaveCount(0);
      await expect
        .poll(() =>
          window.evaluate((text) => {
            const key = Object.keys(window.localStorage).find((each) =>
              each.startsWith('canopy:home-draft:v1:'),
            );
            const saved =
              key === undefined
                ? null
                : JSON.parse(window.localStorage.getItem(key) ?? '{}');
            return {
              draft: saved?.draft?.text ?? null,
              kept: (saved?.kept ?? []).length,
              outbox: saved?.outbox ?? null,
            };
          }, prompt),
        )
        .toEqual({ draft: prompt, kept: 0, outbox: null });
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('a first message whose reply was lost is back in its chat after a relaunch, and is not sent again', async () => {
    test.setTimeout(180_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-lost-reply-'),
    );
    seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const marker = `Canopy-Chome-lost-${randomUUID()}`;
    const prompt = `Keep this first message. [${marker}]`;
    let { electronApp } = await launchCanopy({ userDataDir });
    try {
      let window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
      await loseSendReplies(electronApp);
      await window.getByTestId('sidebar-create-task').click();
      const home = window.getByTestId('page-home');
      await waitForHomeWorkspaceSelection(home);
      await home.getByTestId('home-composer-editor').fill(prompt);
      await home.getByTestId('home-send-button').click();
      await expect(lostReplyNotice(window)).toBeVisible({ timeout: 60_000 });
      await restoreShellInvokeOverrides(electronApp);
      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      electronApp = undefined;

      ({ electronApp } = await launchCanopy({ userDataDir }));
      window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await app.openMainPage();
      await window
        .locator(
          `[data-testid="worktree-row"][data-project-id="demo-${DEMO_APP_ID}"]`,
        )
        .first()
        .click();
      await expect(chatComposer(window)).toContainText(prompt, {
        timeout: 30_000,
      });
      const { activity } = await getScenarioActivity(
        DEFAULT_MOCK_BASE_URL,
        marker,
      );
      expect(activity.llmRequests ?? 0).toBe(0);
    } finally {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
    }
  });

  test('a message in an open chat whose reply was lost is back in that chat after a relaunch, and is not sent again', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat('canopy-chat-lost-reply-');
    const marker = `Canopy-Cchat-lost-${randomUUID()}`;
    const prompt = `Keep this chat message. [${marker}]`;
    let { electronApp } = await launchCanopy({ userDataDir });
    try {
      let window = await electronApp.firstWindow();
      let app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await loseSendReplies(electronApp);
      await chatComposer(window).fill(prompt);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(lostReplyNotice(window)).toBeVisible({ timeout: 30_000 });
      await expect(chatComposer(window)).not.toContainText(prompt);
      await restoreShellInvokeOverrides(electronApp);
      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      electronApp = undefined;

      ({ electronApp } = await launchCanopy({ userDataDir }));
      window = await electronApp.firstWindow();
      app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await expect(chatComposer(window)).toContainText(prompt, {
        timeout: 30_000,
      });
      const { activity } = await getScenarioActivity(
        DEFAULT_MOCK_BASE_URL,
        marker,
      );
      expect(activity.llmRequests ?? 0).toBe(0);
    } finally {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
    }
  });

  test('a message refused before it was saved is back in its message box with its picture, and never replaces newer text', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat('canopy-chat-refused-send-');
    const prompt = 'Compare this picture with the design.';
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const refusedSend = {
          code: 'background_service_unavailable',
          message: 'Main refused this message.',
        };
        const state = {
          sent: [],
          answer: { refusedSend },
          signIn: {
            refusedAuthDependencies: {
              message:
                'Docs needs to be reconnected before this message can run.',
              failures: [
                {
                  dependencyClass: 'mcp',
                  dependencyId: 'docs:default',
                  displayName: 'Docs',
                  failureClass: 'unauthenticated',
                  recovery: {
                    kind: 'settings_deeplink',
                    target: { page: 'mcp-servers', serverId: 'docs' },
                  },
                },
              ],
            },
          },
          held: false,
          release: () => {},
        };
        globalThis.__refusedChatSend = state;
        scope.onCleanup(() => {
          state.release();
          delete globalThis.__refusedChatSend;
        });
        scope.override(
          'chat:send-message',
          async (_forward, _event, request) => {
            state.sent.push(request.attachmentPaths?.length ?? 0);
            if (state.held)
              await new Promise((resolve) => {
                state.release = resolve;
              });
            return state.answer;
          },
        );
      });
      const sent = () =>
        electronApp.evaluate(() => globalThis.__refusedChatSend.sent);
      const composer = chatComposer(window);
      const chat = window
        .locator('[data-testid="panel-content-chat"]:visible')
        .first();
      const pictures = chat
        .locator('[data-chat-composer-root]')
        .getByTestId('attachment-pill');
      const refusal = window.getByTestId('chat-input-send-refused');
      const send = window.getByRole('button', { name: 'Send message' });

      await composer.fill(prompt);
      await pastePicture(composer);
      await expect(pictures).toHaveCount(1);

      await send.click();
      await expect.poll(sent).toEqual([1]);
      await expect(refusal).toContainText('Main refused this message.');
      await expect(composer).toHaveText(prompt);
      await expect(pictures).toHaveCount(1);
      await expect(lostReplyNotice(window)).toHaveCount(0);

      await electronApp.evaluate(() => {
        const state = globalThis.__refusedChatSend;
        state.answer = state.signIn;
      });
      await send.click();
      await expect.poll(sent).toEqual([1, 1]);
      await expect(refusal).toContainText('Docs needs to be reconnected');
      await expect(composer).toHaveText(prompt);
      await expect(pictures).toHaveCount(1);

      await electronApp.evaluate(() => {
        globalThis.__refusedChatSend.held = true;
      });
      await send.click();
      await expect.poll(sent).toEqual([1, 1, 1]);
      await expect(composer).not.toContainText(prompt);
      const newer = 'A newer thought, typed while the first was leaving.';
      await composer.fill(newer);
      await electronApp.evaluate(() => {
        globalThis.__refusedChatSend.release();
      });
      await expect(composer).toContainText(prompt, { timeout: 15_000 });
      await expect(composer).toContainText(newer);
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('a message main took after its reply was lost is never offered again, then or after a relaunch', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat('canopy-chat-taken-');
    const marker = `Canopy-Cchat-taken-${randomUUID()}`;
    const prompt = `Main takes this one late. [${marker}]`;
    const reply = 'Taken once.';
    await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
      llm: { steps: [{ text: reply, stopReason: 'end_turn' }] },
    });
    const requests = async () =>
      (await getScenarioActivity(DEFAULT_MOCK_BASE_URL, marker)).activity
        .llmRequests ?? 0;
    const launch = () =>
      withBundledBinaryOverridesScrubbed(() => launchCanopy({ userDataDir }));
    let { electronApp } = await launch();
    try {
      let window = await electronApp.firstWindow();
      let app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await rememberKeptCopies(window);
      await loseSendReplies(electronApp, true);
      await chatComposer(window).fill(prompt);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect.poll(() => keptCopyCount(window)).toBeGreaterThan(0);
      await expect(window.getByText(reply).first()).toBeVisible({
        timeout: 60_000,
      });
      await expect.poll(() => privateDrafts(window)).toEqual([]);
      await expect(lostReplyNotice(window)).toHaveCount(0);
      const before = await requests();

      await closeWithKeptCopy(electronApp, userDataDir);
      electronApp = undefined;

      ({ electronApp } = await launch());
      window = await electronApp.firstWindow();
      app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await expect(window.getByText(reply).first()).toBeVisible({
        timeout: 30_000,
      });
      await expect
        .poll(() => privateDrafts(window), { timeout: 30_000 })
        .toEqual([]);
      await expect(chatComposer(window)).not.toContainText(prompt);
      expect(await timesHeld(window, userDataDir, prompt)).toEqual({
        steered: 0,
        queued: 0,
        saved: 1,
      });
      expect(await requests()).toBe(before);
    } finally {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
    }
  });

  test('a message saved further up a long chat is not offered again after a relaunch', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat(
      'canopy-chat-long-taken-',
      longHistory(),
    );
    const prompt = `Saved long ago. ${randomUUID()}`;
    let { electronApp } = await launchCanopy({ userDataDir });
    try {
      let window = await electronApp.firstWindow();
      let app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await rememberKeptCopies(window);
      await loseSendReplies(electronApp);
      await chatComposer(window).fill(prompt);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(lostReplyNotice(window)).toBeVisible({ timeout: 30_000 });
      await closeWithKeptCopy(electronApp, userDataDir, {
        userMessageId: 'earlier-user-0',
      });
      electronApp = undefined;

      ({ electronApp } = await launchCanopy({ userDataDir }));
      window = await electronApp.firstWindow();
      app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await expect
        .poll(() => privateDrafts(window), { timeout: 30_000 })
        .toEqual([]);
      await expect(chatComposer(window)).not.toContainText(prompt);
    } finally {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
    }
  });

  test('a lost message comes back in a long chat once its earlier messages were checked', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat(
      'canopy-chat-long-lost-',
      longHistory(),
    );
    const prompt = `Never saved. ${randomUUID()}`;
    let { electronApp } = await launchCanopy({ userDataDir });
    try {
      let window = await electronApp.firstWindow();
      let app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await loseSendReplies(electronApp);
      await chatComposer(window).fill(prompt);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(lostReplyNotice(window)).toBeVisible({ timeout: 30_000 });
      await restoreShellInvokeOverrides(electronApp);
      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      electronApp = undefined;

      ({ electronApp } = await launchCanopy({ userDataDir }));
      window = await electronApp.firstWindow();
      app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await expect(chatComposer(window)).toContainText(prompt, {
        timeout: 30_000,
      });
      expect(await timesHeld(window, userDataDir, prompt)).toEqual({
        steered: 0,
        queued: 0,
        saved: 0,
      });
    } finally {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
    }
  });

  for (const way of ['queue', 'steer'])
    test(`a message sent to ${way} during a running turn is not offered again after a relaunch`, async () => {
      test.setTimeout(180_000);
      const userDataDir = seedKeptMessageChat('canopy-chat-queued-');
      const marker = `Canopy-Cchat-queued-${randomUUID()}`;
      const running = `Hold this turn open. [${marker}]`;
      const prompt = `Wait behind that turn. ${randomUUID()}`;
      await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
        llm: {
          steps: [
            {
              text: 'Held turn done.',
              stopReason: 'end_turn',
              waitFor: 'held-turn',
              barrierTimeoutMs: 170_000,
            },
            { text: 'Queued turn done.', stopReason: 'end_turn' },
          ],
        },
      });
      const launch = () =>
        withBundledBinaryOverridesScrubbed(() => launchCanopy({ userDataDir }));
      const held = async (window) => {
        const found = await timesHeld(window, userDataDir, prompt);
        return Math.max(found.steered, found.queued, found.saved);
      };
      let { electronApp } = await launch();
      try {
        let window = await electronApp.firstWindow();
        let app = new CanopyAppDriver(window);
        await app.waitForShell({ timeout: 30_000 });
        await window.evaluate(
          (sendWhileRunning) =>
            window.api.savePreferences({ sendWhileRunning }),
          way,
        );
        await openKeptMessageChat(app);
        await chatComposer(window).fill(running);
        await window.getByRole('button', { name: 'Send message' }).click();
        await expect(
          window.getByRole('button', { name: 'Stop generation', exact: true }),
        ).toBeVisible({ timeout: 60_000 });

        await rememberKeptCopies(window);
        await loseSendReplies(electronApp, true);
        await chatComposer(window).fill(prompt);
        await chatComposer(window).press('Enter');
        await expect.poll(() => keptCopyCount(window)).toBeGreaterThan(0);
        await expect
          .poll(
            async () =>
              way === 'queue'
                ? (await timesHeld(window, userDataDir, prompt)).queued
                : held(window),
            { timeout: 30_000 },
          )
          .toBe(1);
        await expect.poll(() => privateDrafts(window)).toEqual([]);
        await closeWithKeptCopy(electronApp, userDataDir);
        electronApp = undefined;

        ({ electronApp } = await launch());
        window = await electronApp.firstWindow();
        app = new CanopyAppDriver(window);
        await app.waitForShell({ timeout: 30_000 });
        await openKeptMessageChat(app);
        await expect
          .poll(() => privateDrafts(window), { timeout: 30_000 })
          .toEqual([]);
        await expect(chatComposer(window)).not.toContainText(prompt);
        await expect.poll(() => held(window), { timeout: 30_000 }).toBe(1);
      } finally {
        if (electronApp) await closeCanopy(electronApp, userDataDir);
      }
    });

  test('a message whose reply was lost before the account was known is saved for that account only', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat('canopy-chat-late-account-');
    const prompt = 'Only account A may see this message.';
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await loseSendReplies(electronApp);
      await overrideAccount(electronApp, {
        who: 'acct-a',
        known: false,
        identityGeneration: 1_000,
      });
      const useAccount = (who, identityGeneration) =>
        changeAccount(electronApp, window, {
          who,
          known: true,
          identityGeneration,
        });
      const owners = async () =>
        (await privateDrafts(window))
          .filter(({ text }) => text.includes(prompt))
          .map(({ owner }) => owner);
      const reopen = async () => {
        await window.reload();
        await app.waitForShell({ timeout: 30_000 });
        await openKeptMessageChat(app);
      };

      await reopen();
      await chatComposer(window).fill(prompt);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(lostReplyNotice(window)).toBeVisible({ timeout: 30_000 });
      const unsaved = window.getByTestId('chat-input-draft-save-failed');
      await expect(unsaved).toBeVisible();
      expect(await owners()).toEqual([]);

      await useAccount('acct-a', 1_000);
      await expect.poll(owners).toEqual(['account:acct-a']);
      await expect(unsaved).toHaveCount(0);

      await useAccount('acct-b', 1_001);
      await expect(window.getByText(prompt)).toHaveCount(0);
      await expect(chatComposer(window)).not.toContainText(prompt);
      await reopen();
      await expect(chatComposer(window)).toBeVisible();
      await expect(window.getByText(prompt)).toHaveCount(0);
      expect(await owners()).toEqual(['account:acct-a']);

      await useAccount('acct-a', 1_002);
      await expect(chatComposer(window)).toContainText(prompt, {
        timeout: 30_000,
      });
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('Send says why nothing was sent while the account cannot be read, keeps the text, and works once it can', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat('canopy-chat-unread-account-');
    const prompt = 'Send this once my account is known.';
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const state = { unreadable: true, sent: [] };
        globalThis.__unreadAccount = state;
        scope.onCleanup(() => {
          delete globalThis.__unreadAccount;
        });
        scope.override('workspace-context:get', (forward, event, ...args) =>
          state.unreadable
            ? Promise.reject(new Error('The account could not be read.'))
            : forward(event, ...args),
        );
        scope.override('chat:send-message', (_forward, _event, request) => {
          state.sent.push(request.text);
          return {
            refusedSend: {
              code: 'background_service_unavailable',
              message: 'Main refused this message.',
            },
          };
        });
      });
      const sent = () =>
        electronApp.evaluate(() => globalThis.__unreadAccount.sent);
      const refusal = window.getByTestId('chat-input-send-refused');
      const send = window.getByRole('button', { name: 'Send message' });
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await chatComposer(window).fill(prompt);
      await send.click();
      await expect(refusal).toContainText("couldn't be read");
      await expect(chatComposer(window)).toHaveText(prompt);
      expect(await sent()).toEqual([]);

      const edited = `${prompt} With one more line.`;
      await chatComposer(window).fill(edited);
      await expect
        .poll(() =>
          window.evaluate(
            (text) =>
              Object.values(window.localStorage).some((value) =>
                value.includes(text),
              ),
            edited,
          ),
        )
        .toBe(true);
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await expect(chatComposer(window)).toHaveText(edited);
      expect(await sent()).toEqual([]);

      await electronApp.evaluate(() => {
        globalThis.__unreadAccount.unreadable = false;
      });
      await send.click();
      await expect.poll(sent).toEqual([edited]);
      await expect(refusal).toContainText('Main refused this message.');
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('text that could not be sent while the account cannot be read stays in the message box after signing in and a reload', async () => {
    test.setTimeout(180_000);
    const userDataDir = seedKeptMessageChat('canopy-chat-unread-sign-in-');
    const prompt = 'Keep this while I sign in.';
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await overrideAccount(electronApp, {
        unreadable: true,
        known: false,
        identityGeneration: 1_000,
      });
      await electronApp.evaluate(() => {
        const sent = [];
        globalThis.__messageAccount.sent = sent;
        globalThis.__canopyE2eInvokeOverrides.override(
          'chat:send-message',
          (_forward, _event, request) => {
            sent.push(request.text);
            throw new Error('Nothing may be sent here.');
          },
        );
      });
      const sent = () =>
        electronApp.evaluate(() => globalThis.__messageAccount.sent);
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await chatComposer(window).fill(prompt);
      await window.getByRole('button', { name: 'Send message' }).click();
      await expect(window.getByTestId('chat-input-send-refused')).toContainText(
        "couldn't be read",
      );
      expect(await sent()).toEqual([]);

      await changeAccount(electronApp, window, {
        unreadable: false,
        who: 'acct-a',
        known: true,
        identityGeneration: 1_001,
      });
      await expect(chatComposer(window)).toHaveText(prompt);
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      await openKeptMessageChat(app);
      await expect(chatComposer(window)).toHaveText(prompt);
      expect(await privateDrafts(window)).toEqual([]);
      expect(await sent()).toEqual([]);
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test("New task never writes one account's Cowork first message into another's record when the account changes while its chat is created, and sweeps the first account's record (CAN-6798)", async () => {
    test.setTimeout(150_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-account-switch-'),
    );
    seedCoworkWorkspace({
      userDataDir,
      workspaceId: 'cowork-account',
      name: 'Account notes',
      chatId: 'cowork-account-chat',
      collapsed: false,
      seedMessage: false,
    });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      await overrideAccount(electronApp, {
        who: 'acct-a',
        known: true,
        identityGeneration: 1_000,
      });
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const state = {
          sent: [],
          hold: false,
          held: false,
          created: false,
          disposed: false,
          release: () => {},
        };
        globalThis.__homeAccountSwitch = state;
        scope.onCleanup(() => {
          state.disposed = true;
          state.release();
          delete globalThis.__homeAccountSwitch;
        });
        scope.override('chat:send-message', (forward, event, ...args) => {
          state.sent.push(args[0]?.text);
          return forward(event, ...args);
        });
        scope.override(
          'work-entries:create',
          async (forward, event, ...args) => {
            if (state.hold) {
              state.held = true;
              await new Promise((resolve) => {
                state.release = resolve;
              });
              if (state.disposed) return undefined;
            }
            const result = await forward(event, ...args);
            state.created = true;
            return result;
          },
        );
      });
      const keys = () =>
        window.evaluate(() =>
          Object.keys(window.localStorage).filter((each) =>
            each.startsWith('canopy:home-draft:v1:'),
          ),
        );
      await window.reload();
      await app.waitForShell({ timeout: 30_000 });
      const prompt = 'Account A private plan for the launch.';
      let home = await app.openHomeForProject('cowork-account');
      await home.getByTestId('home-composer-editor').fill(prompt);
      await expect.poll(keys).toEqual(['canopy:home-draft:v1:account:acct-a']);

      await electronApp.evaluate(() => {
        globalThis.__homeAccountSwitch.hold = true;
      });
      await home.getByTestId('home-send-button').click();
      await expect
        .poll(() =>
          electronApp.evaluate(() => globalThis.__homeAccountSwitch.held),
        )
        .toBe(true);
      await changeAccount(electronApp, window, {
        who: 'acct-b',
        known: true,
        identityGeneration: 1_001,
      });
      await electronApp.evaluate(() => {
        globalThis.__homeAccountSwitch.release();
      });
      await expect
        .poll(() =>
          electronApp.evaluate(() => globalThis.__homeAccountSwitch.created),
        )
        .toBe(true);

      await expect
        .poll(
          () =>
            window.evaluate((text) => {
              const found = Object.keys(window.localStorage).filter((each) =>
                each.startsWith('canopy:home-draft:v1:'),
              );
              return {
                accountA: found.includes('canopy:home-draft:v1:account:acct-a'),
                textUnderB: found.some(
                  (each) =>
                    each !== 'canopy:home-draft:v1:account:acct-a' &&
                    (window.localStorage.getItem(each) ?? '').includes(text),
                ),
              };
            }, prompt),
          { timeout: 15_000 },
        )
        .toEqual({ accountA: false, textUnderB: false });
      home = await app.openHomeForProject('cowork-account');
      await expect(home.getByTestId('home-composer-editor')).not.toContainText(
        prompt,
      );
      await expect(
        home.locator('[data-testid^="home-outbox-"]', { hasText: prompt }),
      ).toHaveCount(0);
      await expect(window.getByText(prompt)).toHaveCount(0);
      expect(
        await electronApp.evaluate(() => globalThis.__homeAccountSwitch.sent),
      ).toEqual([]);
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('Chat mode send creates a worktree, navigates to Code, and the message reaches the transcript', async () => {
    test.setTimeout(120_000);

    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-surface-send-'),
    );
    const summary = seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    execFileSync(
      'git',
      ['update-ref', 'refs/remotes/origin/feature-x', 'HEAD'],
      { cwd: summary.workspaces[0].repoPath, stdio: 'pipe' },
    );

    const { electronApp } = await launchCanopy({ userDataDir });

    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });

      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        let restore;
        restore = scope.override('home:list-branch-targets', () => {
          restore();
          throw new Error('Fixture: the first branch list failed.');
        });
      });
      await window.getByTestId('sidebar-create-task').click();
      const homePage = window.getByTestId('page-home');
      await expect(homePage).toBeVisible();
      await waitForHomeWorkspaceSelection(homePage);

      const picker = homePage.getByTestId('home-base-branch-picker-button');
      const search = window.getByRole('combobox', { name: 'Search branches' });
      const branch = window.getByRole('option').filter({
        has: window.getByText('origin/feature-x', { exact: true }),
      });
      const branchesError = window.getByTestId(
        'home-base-branch-picker-branches-error',
      );
      await picker.press('Enter');
      await expect(branchesError.or(branch).first()).toBeVisible();
      if (!(await branchesError.isVisible())) {
        await window.keyboard.press('Escape');
        await expect(search).toBeHidden();
        await picker.focus();
        await picker.press('Enter');
      }
      await expect(branchesError).toBeVisible();
      await window
        .getByTestId('home-base-branch-picker-branches-retry')
        .click();
      await expect(branch).toBeVisible();
      await search.focus();
      await expect(search).toBeFocused();
      await search.fill('feature');
      await expect(branch).toBeVisible();
      await search.fill('origin/fe');
      await expect(branch).toBeVisible();
      await window.keyboard.press('Tab');
      await expect(
        window.getByTestId('home-base-branch-picker-tab-branches'),
      ).toBeFocused();
      await window.keyboard.press('Tab');
      await expect(search).toBeHidden();
      await expect(picker).toHaveAttribute('aria-expanded', 'false');
      await expect(picker).toBeFocused();
      await window.keyboard.press('Enter');
      await search.fill('origin/feature-x');
      await expect(branch).toBeVisible();
      await search.press('Enter');
      await expect(picker).toHaveAccessibleName(/origin\/feature-x/);

      const git = (args) =>
        execFileSync('git', args, {
          cwd: summary.workspaces[0].repoPath,
          stdio: 'pipe',
        });
      git(['update-ref', 'refs/heads/origin/feature-x', 'HEAD']);
      git(['update-ref', '-d', 'refs/remotes/origin/feature-x']);
      await picker.press('Enter');
      await expect(picker).toHaveAccessibleName(/origin\/feature-x.*missing/);
      await window.keyboard.press('Escape');
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        let restore;
        restore = scope.override('home:list-branch-targets', async () => {
          await new Promise((resolve) => setTimeout(resolve, 200));
          restore();
          throw new Error('Fixture: refresh after confirmed absence failed.');
        });
      });
      await picker.press('Enter');
      await expect(picker).toHaveAccessibleName(/origin\/feature-x.*missing/);
      await expect(
        window.getByTestId('home-base-branch-picker-branches-error'),
      ).toBeVisible();
      await window.keyboard.press('Escape');
      await homePage
        .getByTestId('home-composer-editor')
        .fill('Keep the exact missing base.');
      await homePage.getByTestId('home-send-button').click();
      await expect(homePage.getByTestId('home-composer-error')).toBeVisible();
      await expect(window.getByTestId('worktree-row')).toHaveCount(0);
      await expect(picker).toHaveAccessibleName(/origin\/feature-x.*missing/);
      git(['update-ref', 'refs/remotes/origin/feature-x', 'HEAD']);
      await picker.press('Enter');
      await window
        .getByTestId('home-base-branch-picker-branches-retry')
        .click();
      await expect(picker).not.toHaveAccessibleName(/missing/);
      await window.keyboard.press('Escape');

      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        scope.override('approval:resolved-default', async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return 'ask';
        });
      });

      const taskText = 'Investigate the failing health-check endpoint.';
      await window.evaluate(() => {
        window.__homeSendNoChatSeen = false;
        window.__homeSendTransitionChecked = false;
        let transitionCheckScheduled = false;
        let homeWasMounted = Boolean(
          document.querySelector('[data-testid="page-home"]'),
        );
        new MutationObserver(() => {
          const homeIsMounted = Boolean(
            document.querySelector('[data-testid="page-home"]'),
          );
          if (homeWasMounted && !homeIsMounted && !transitionCheckScheduled) {
            transitionCheckScheduled = true;
            setTimeout(() => {
              const chatPanelIsMounted = document.querySelector(
                '[data-testid="panel-content-chat"]',
              );
              if (!chatPanelIsMounted) window.__homeSendNoChatSeen = true;
              window.__homeSendTransitionChecked = true;
            }, 100);
          }
          homeWasMounted = homeIsMounted;
        }).observe(document.body, { childList: true, subtree: true });
      });
      await homePage.getByTestId('home-composer-editor').click();
      await homePage.getByTestId('home-composer-editor').fill(taskText);
      await homePage.getByTestId('home-send-button').click();

      await expect(homePage).toHaveCount(0);

      const panel = window.getByTestId('panel-content-chat');
      await expect(panel).toBeVisible({ timeout: 15_000 });
      await expect(window.getByTestId('home-surface')).toHaveCount(0);
      await window.waitForFunction(
        () => window.__homeSendTransitionChecked === true,
      );
      expect(await window.evaluate(() => window.__homeSendNoChatSeen)).toBe(
        false,
      );

      const rows = window.getByTestId('worktree-row');
      await expect(rows).toHaveCount(1, { timeout: 60_000 });

      await expect(panel.getByText(taskText).first()).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('Branch info shows the checked-out branch after verification fails', async () => {
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-branch-info-'),
    );
    seedDemoWorkspaces({ userDataDir, apps: [DEMO_APP_ID] });
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
      const row = window.locator(
        '[data-testid="worktree-row"][data-worktree-name="demo-main"]',
      );
      await row.click();
      await row.click({ button: 'right' });
      await window.getByTestId('worktree-actions-menu-info').click();
      const dialog = window.getByRole('dialog', { name: 'Branch info' });
      await dialog
        .getByRole('button', { name: 'Switch branch', exact: true })
        .click();
      await dialog.getByText('New branch…', { exact: true }).click();

      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        let restore;
        restore = scope.override(
          'worktree:create-branch',
          async (forward, event, request) => {
            restore();
            const result = await forward(event, request);
            if (!result.success) throw new Error('Fixture checkout failed');
            return {
              success: false,
              branchName: result.branchName,
              failureMessage:
                'Could not verify checkout after Git switched branches.',
            };
          },
        );
      });
      await dialog
        .getByRole('textbox', { name: 'Branch name' })
        .fill('after-checkout');
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(
        dialog.getByText(
          'Could not verify checkout after Git switched branches.',
        ),
      ).toBeVisible();
      await expect(row).toHaveAttribute('data-branch', 'after-checkout');
      await expect(
        dialog.getByRole('textbox', { name: 'Branch name' }),
      ).toHaveCount(0);
      await expect(dialog.locator('[aria-current="true"]')).toHaveText(
        /after-checkout/,
      );
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('Branch info consumes the create draft after a hook advances the new branch', async () => {
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-hook-checkout-'),
    );
    const {
      workspaces: [workspace],
    } = seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
    });
    const git = (args) =>
      execFileSync('git', args, {
        cwd: workspace.worktreePath,
        encoding: 'utf8',
      }).trim();
    git(['branch', 'hook-base']);
    const baseTip = git(['rev-parse', 'refs/heads/hook-base']);
    const hooks = path.join(userDataDir, 'checkout-hooks');
    mkdirSync(hooks);
    writeFileSync(
      path.join(hooks, 'post-checkout'),
      [
        '#!/bin/sh',
        'test "$(git symbolic-ref -q HEAD)" = refs/heads/hook-checkout || exit 0',
        'git -c user.name=Fixture -c user.email=fixture@example.com commit --allow-empty --no-verify -qm "Advance after checkout"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    git(['config', 'core.hooksPath', hooks]);

    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
      const row = window.locator(
        '[data-testid="worktree-row"][data-worktree-name="demo-main"]',
      );
      await row.click();
      await row.click({ button: 'right' });
      await window.getByTestId('worktree-actions-menu-info').click();
      const dialog = window.getByRole('dialog', { name: 'Branch info' });
      const switchBranch = dialog.getByRole('button', {
        name: 'Switch branch',
        exact: true,
      });
      await switchBranch.click();
      const newBranch = dialog.getByText('New branch…', { exact: true });
      await newBranch.click();
      const draft = dialog.getByRole('textbox', { name: 'Branch name' });
      const create = dialog.getByRole('button', {
        name: 'Create',
        exact: true,
      });
      await draft.fill('hook-checkout');
      await dialog
        .getByRole('textbox', { name: 'From base branch' })
        .fill('hook-base');
      await window
        .getByRole('listbox', { name: 'Base branches' })
        .getByText('hook-base', { exact: true })
        .click();
      await create.click();

      await expect(row).toHaveAttribute('data-branch', 'hook-checkout');
      expect(git(['symbolic-ref', 'HEAD'])).toBe('refs/heads/hook-checkout');
      await expect.poll(() => git(['rev-parse', 'HEAD'])).not.toBe(baseTip);
      expect(git(['rev-parse', 'HEAD^'])).toBe(baseTip);
      await expect(draft).toHaveCount(0);
      await expect(newBranch).toHaveCount(0);
      await switchBranch.click();
      await expect(dialog.locator('[aria-current="true"]')).toHaveText(
        /hook-checkout/,
      );
      await newBranch.click();
      await expect(draft).toHaveValue('');
      await expect(create).toBeDisabled();
      expect(
        git(['for-each-ref', '--format=%(refname)', 'refs/heads/'])
          .split('\n')
          .filter((ref) => ref.startsWith('refs/heads/hook-checkout')),
      ).toEqual(['refs/heads/hook-checkout']);
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });

  test('Branch info saves the base and recovers an existing checkout after a refresh failure', async () => {
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-branch-refresh-retry-'),
    );
    const {
      workspaces: [workspace],
    } = seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
    });
    const git = (args) =>
      execFileSync('git', args, {
        cwd: workspace.worktreePath,
        encoding: 'utf8',
      }).trim();
    git(['branch', 'retry-base']);
    const { electronApp } = await launchCanopy({ userDataDir });
    try {
      const window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
      const row = window.locator(
        '[data-testid="worktree-row"][data-worktree-name="demo-main"]',
      );
      await row.click();
      await row.click({ button: 'right' });
      await window.getByTestId('worktree-actions-menu-info').click();
      const dialog = window.getByRole('dialog', { name: 'Branch info' });
      await dialog
        .getByRole('button', { name: 'Switch branch', exact: true })
        .click();
      await dialog.getByText('New branch…', { exact: true }).click();

      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(({ ipcMain }) => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        const listChannel = 'worktree:list-branches';
        if (typeof ipcMain._invokeHandlers.get(listChannel) !== 'function') {
          throw new Error('Branch fixture handlers missing');
        }
        let restoreCreate;
        restoreCreate = scope.override(
          'worktree:create-branch',
          async (forward, event, request) => {
            restoreCreate();
            const result = await forward(event, request);
            if (!result.success) throw new Error('Fixture checkout failed');
            let restoreList;
            restoreList = scope.override(listChannel, () => {
              restoreList();
              throw new Error('Branch list unavailable after create');
            });
            return result;
          },
        );
      });
      await dialog
        .getByRole('textbox', { name: 'Branch name' })
        .fill('retry-checkout');
      await dialog
        .getByRole('textbox', { name: 'From base branch' })
        .fill('retry-base');
      await window
        .getByRole('listbox', { name: 'Base branches' })
        .getByText('retry-base', { exact: true })
        .click();
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      const retry = dialog.getByRole('button', {
        name: 'Try again',
        exact: true,
      });
      await expect(retry).toBeVisible();
      const savedBase = () =>
        window.evaluate(async (projectId) => {
          const { items } = await window.api.loadProjects();
          return items
            .find((item) => item.id === projectId)
            ?.worktrees?.find(
              (worktree) => worktree.displayName === 'demo-main',
            )?.trackedBaseBranch;
        }, `demo-${DEMO_APP_ID}`);
      expect(await savedBase()).toBe('retry-base');

      await retry.click();
      await expect(dialog.locator('[aria-current="true"]')).toHaveText(
        /retry-checkout/,
      );
      await expect(
        dialog.getByRole('button', { name: 'Create', exact: true }),
      ).toHaveCount(0);
      expect(await savedBase()).toBe('retry-base');
      expect(git(['symbolic-ref', 'HEAD'])).toBe('refs/heads/retry-checkout');
      expect(
        git(['for-each-ref', '--format=%(refname)', 'refs/heads/'])
          .split('\n')
          .filter((ref) => ref.startsWith('refs/heads/retry-checkout')),
      ).toEqual(['refs/heads/retry-checkout']);
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });

  test('a gateway-only account defaults Home to its own gateway model and sends through it', async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-home-gateway-only-'),
    );
    seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const mockKey = `csk_home_gateway_${randomUUID()}`;
    await registerScenario(DEFAULT_MOCK_BASE_URL, mockKey, {
      authUsage: { scenario: 'unauthenticated' },
    });
    const { electronApp } = await launchCanopy({
      userDataDir,
      env: {
        CANOPY_MOCK_API_KEY: mockKey,
      },
    });
    try {
      const window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
      const gatewayModel = (id, gatewayId, label) => ({
        id,
        gatewayId,
        label,
        harness: 'claude',
        contextWindow: 200_000,
        supportedThinkingLevels: [],
        toolSchemaProfile: 'standard',
      });
      const saved = await window.evaluate(
        async (models) => {
          const { organizationId } = await window.api.localModelGateway.read();
          const update = await window.api.localModelGateway.update({
            expectedOrganizationId: organizationId,
            expectedRevision: 'absent',
            baseUrl: 'https://openrouter.ai/api',
            enabled: true,
            models,
          });
          const connect = await window.api.localModelGateway.connect({
            expectedOrganizationId: organizationId,
            baseUrl: 'https://openrouter.ai/api',
            apiKey: 'sk-or-e2e-home-gateway',
          });
          return { update, connect };
        },
        [
          gatewayModel(
            'gateway-sonnet-5-6',
            'anthropic/claude-sonnet-5.6',
            'Gateway Sonnet 5.6',
          ),
          gatewayModel(
            'gateway-qwen3-5-coder',
            'qwen/qwen3.5-coder-480b',
            'Qwen3.5 Coder 480B',
          ),
        ],
      );
      expect(saved.update.ok).toBe(true);
      expect(saved.connect.value?.status).toBe('connected');

      await window.getByTestId('sidebar-create-task').click();
      const homePage = window.getByTestId('page-home');
      await waitForHomeWorkspaceSelection(homePage);
      await expect(homePage.getByTestId('chat-model-picker')).toContainText(
        'Qwen3.5 Coder 480B',
        { timeout: 30_000 },
      );

      const marker = `Canopy-Chome-gateway-${randomUUID()}`;
      const reply = 'Fixed the missing element panic.';
      await registerScenario(DEFAULT_MOCK_BASE_URL, marker, {
        llm: { steps: [{ text: reply, stopReason: 'end_turn' }] },
      });
      const taskText = `Fix the missing element panic. [${marker}]`;
      await homePage.getByTestId('home-composer-editor').fill(taskText);
      await homePage.getByTestId('home-send-button').click();
      await expect(homePage).toHaveCount(0);
      const panel = window.getByTestId('panel-content-chat');
      await expect(panel).toBeVisible({ timeout: 15_000 });
      await expect
        .poll(
          async () =>
            (await getScenarioActivity(DEFAULT_MOCK_BASE_URL, marker)).activity[
              'llmModel:qwen/qwen3.5-coder-480b'
            ] ?? 0,
          { timeout: 60_000 },
        )
        .toBeGreaterThan(0);
      await expect(panel.getByText(reply).first()).toBeVisible({
        timeout: 30_000,
      });
      await expect(window.getByText('This chat needs a provider')).toHaveCount(
        0,
      );
    } finally {
      await closeCanopy(electronApp, userDataDir);
    }
  });
});

test('combining repository worktrees opens a temporary destination and preserves its chat after restart', async () => {
  test.setTimeout(120_000);
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-composition-'),
  );
  seedDemoWorkspaces({ userDataDir, apps: [DEMO_APP_ID, 'go-cli'] });
  seedWorktreeChat({
    userDataDir,
    workspaceId: `demo-${DEMO_APP_ID}`,
    worktreeId: 'demo-main',
    tabs: [
      {
        id: 'saved-source-chat',
        title: 'Saved source chat',
        blocks: [
          { type: 'text', text: 'Saved transcript survives composition.' },
        ],
      },
    ],
  });
  let electronApp;
  try {
    ({ electronApp } = await launchCanopy({ userDataDir }));
    let window = await electronApp.firstWindow();
    await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
    const source = window.locator(
      `[data-testid="worktree-row"][data-project-id="demo-${DEMO_APP_ID}"][data-worktree-name="demo-main"]`,
    );
    await source.click();
    await source.click({ button: 'right' });
    await window.getByTestId('worktree-actions-menu-add-repo').click();
    const dialog = window.getByTestId('add-repo-to-worktree-modal');
    await dialog
      .getByTestId('add-repo-to-worktree-modal-pill-existing')
      .click();
    const goCliWorktreeId = await window.evaluate(
      async () =>
        (await window.api.loadProjects()).items
          .find((item) => item.id === 'demo-go-cli')
          ?.worktrees.find((worktree) => worktree.displayName === 'demo-main')
          ?.uuid,
    );
    expect(goCliWorktreeId).toEqual(expect.any(String));
    await dialog
      .getByTestId(
        `existing-worktree-picker-option-demo-go-cli-${goCliWorktreeId}`,
      )
      .click();
    await dialog.getByTestId('add-repo-to-worktree-modal-submit').click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    const destination = await window.evaluate(async () =>
      (await window.api.loadProjects()).items.find(
        (item) => item.type === 'multi-repo' && item.temporary,
      ),
    );
    expect(destination).toBeDefined();
    const destinationSelector = `[data-testid="worktree-row"][data-project-id="${destination.id}"]`;
    await expect(
      window.locator(`[data-sidebar-selected-item] ${destinationSelector}`),
    ).toBeVisible();
    await expect(
      window
        .getByText('Saved transcript survives composition.', { exact: true })
        .first(),
    ).toBeVisible();
    await closeCanopy(electronApp, userDataDir, { keepUserData: true });
    electronApp = undefined;
    ({ electronApp } = await launchCanopy({ userDataDir }));
    window = await electronApp.firstWindow();
    await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
    await window.locator(destinationSelector).click();
    await expect(
      window
        .getByText('Saved transcript survives composition.', { exact: true })
        .first(),
    ).toBeVisible();
  } finally {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
  }
});

test.describe('Sidebar worktree create', () => {
  test('the sidebar + shows the created worktree at once, under one id, and opens it (CAN-6957)', async () => {
    test.setTimeout(90_000);

    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-sidebar-create-'),
    );
    const summary = seedDemoWorkspaces({
      userDataDir,
      apps: [DEMO_APP_ID],
      createWorktrees: false,
    });
    const workspace = summary.workspaces[0];

    const { electronApp } = await launchCanopy({ userDataDir });

    try {
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });

      await ensureShellInvokeOverrides(electronApp);
      await electronApp.evaluate(() => {
        const scope = globalThis.__canopyE2eInvokeOverrides;
        let release;
        let disposed = false;
        globalThis.__can6957ReleaseCreate = new Promise((resolve) => {
          release = resolve;
        });
        globalThis.__can6957Release = () => release();
        scope.onCleanup(() => {
          disposed = true;
          release();
          delete globalThis.__can6957ReleaseCreate;
          delete globalThis.__can6957Release;
        });
        let restore;
        restore = scope.override(
          'worktree:create',
          async (forward, event, ...args) => {
            restore();
            await globalThis.__can6957ReleaseCreate;
            if (disposed) return undefined;
            return forward(event, ...args);
          },
        );
      });

      await window.evaluate((projectId) => {
        const seen = new Set();
        const record = () => {
          for (const row of document.querySelectorAll(
            `[data-testid="worktree-row"][data-project-id="${projectId}"]`,
          )) {
            seen.add(row.getAttribute('data-worktree-id'));
          }
        };
        new MutationObserver(record).observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['data-worktree-id'],
        });
        globalThis.__can6957SeenRowIds = seen;
      }, workspace.id);

      const header = window
        .locator(
          `[data-sidebar-workspace-id="${workspace.id}"] [data-testid^="sidebar-project-header-"]`,
        )
        .first();
      const add = header.getByLabel(/^Create worktree for /);
      await expect(add).toBeEnabled();
      await add.evaluate((element) => {
        if (!(element instanceof HTMLElement)) {
          throw new Error('Expected the create button element');
        }
        element.click();
      });

      const rows = window.locator(
        `[data-testid="worktree-row"][data-project-id="${workspace.id}"]`,
      );
      await expect(rows).toHaveCount(1);
      const shownId = await rows.first().getAttribute('data-worktree-id');
      expect(shownId).toBeTruthy();

      await electronApp.evaluate(() => globalThis.__can6957Release());

      const createdRow = window.locator(
        `[data-testid="worktree-row"][data-worktree-id="${shownId}"]`,
      );
      await expect(
        window.locator('[data-sidebar-selected-item]').filter({
          has: createdRow,
        }),
      ).toHaveCount(1, { timeout: 30_000 });
      await expect(window.getByTestId('worktree-part')).toBeVisible();
      const shownName = await createdRow
        .first()
        .getAttribute('data-worktree-name');
      expect(shownName).toBeTruthy();
      await expect
        .poll(() =>
          execFileSync('git', ['worktree', 'list', '--porcelain'], {
            cwd: workspace.repoPath,
            encoding: 'utf8',
          })
            .split('\n')
            .filter((line) => line.startsWith('worktree '))
            .map((line) => path.basename(line.slice('worktree '.length))),
        )
        .toContain(shownName);
      expect(
        await window.evaluate(() => [...globalThis.__can6957SeenRowIds]),
      ).toEqual([shownId]);
      await expect(rows).toHaveCount(1);
    } finally {
      try {
        await restoreShellInvokeOverrides(electronApp);
      } finally {
        await closeCanopy(electronApp, userDataDir);
      }
    }
  });
});
