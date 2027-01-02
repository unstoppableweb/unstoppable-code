import { expect, test } from '@playwright/test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSupervisionServices } from '../../../../packages/core-platform/src/supervision/index.ts';
import { loadBrand } from '../../../../scripts/brand/load-brand.mjs';
import {
  preflightDaemonDataRoot,
  stageProductDaemonBridge,
} from '../../../../scripts/lib/e2e-daemon-product-bridge.mjs';
import { CanopyAppDriver, windowSendStamp } from './canopyApp.mjs';
import {
  closeCanopy,
  launchCanopy,
  removeTestDataDir,
} from './launchCanopy.mjs';
import {
  attachBackgroundServiceEvidence,
  recordBackgroundServiceStatus,
} from './helpers/backgroundServiceEvidence.mjs';
import { initRepo, seedSingleRepoProject } from './parity/w5-fixtures.mjs';
import { seedWorktreeChat } from './seeders/index.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';

const UNSUPPORTED_VM_WARNING =
  "The vm module of Node.js is unsupported in Electron's renderer process";

const INVOKE_OBSERVER_REGISTRY_KEY =
  'canopy.e2e.preloadRuntimeBoundary.invokeObservers.v1';

let nextInvokeObserverId = 1;

async function observeInvokeChannel(
  electronApp,
  channel,
  { captureRequest = false } = {},
) {
  const observerId = `${channel}#${nextInvokeObserverId++}`;
  await electronApp.evaluate(
    ({ ipcMain }, config) => {
      const registrySymbol = Symbol.for(config.registryKey);
      const calls = [];
      const invokeWithObservation = async (forward, event, ...payloadArgs) => {
        const record = {
          ...(config.captureRequest
            ? { request: JSON.stringify(payloadArgs) }
            : {}),
          outcome: null,
        };
        calls.push(record);
        try {
          const result = await forward(event, ...payloadArgs);
          record.outcome = { ok: true, result };
          return result;
        } catch (error) {
          record.outcome = { ok: false, error: String(error) };
          throw error;
        }
      };

      const original = ipcMain._invokeHandlers.get(config.channel);
      if (typeof original !== 'function') {
        throw new Error(`Missing ${config.channel} handler`);
      }
      const wrapped = (event, ...payloadArgs) =>
        invokeWithObservation(
          (fwdEvent, ...fwdArgs) => original(fwdEvent, ...fwdArgs),
          event,
          ...payloadArgs,
        );
      ipcMain.removeHandler(config.channel);
      try {
        ipcMain.handle(config.channel, wrapped);
      } catch (error) {
        try {
          ipcMain.handle(config.channel, original);
        } catch {}
        throw error;
      }
      const installed = ipcMain._invokeHandlers.get(config.channel);
      let restored = false;
      const restore = () => {
        if (restored) return;
        if (
          installed !== undefined &&
          ipcMain._invokeHandlers.get(config.channel) === installed
        ) {
          ipcMain.removeHandler(config.channel);
          ipcMain.handle(config.channel, original);
        }
        restored = true;
      };

      let registry = globalThis[registrySymbol];
      if (!(registry instanceof Map)) {
        registry = new Map();
        globalThis[registrySymbol] = registry;
      }
      registry.set(config.observerId, { calls, restore });
    },
    {
      registryKey: INVOKE_OBSERVER_REGISTRY_KEY,
      observerId,
      channel,
      captureRequest,
    },
  );

  let restored = false;
  return {
    async readCalls() {
      return electronApp.evaluate(
        (_electron, config) => {
          const registry = globalThis[Symbol.for(config.registryKey)];
          const entry = registry?.get(config.observerId);
          return entry ? entry.calls.map((call) => ({ ...call })) : [];
        },
        { registryKey: INVOKE_OBSERVER_REGISTRY_KEY, observerId },
      );
    },
    async readSettledOutcomes() {
      return electronApp.evaluate(
        (_electron, config) => {
          const registry = globalThis[Symbol.for(config.registryKey)];
          const entry = registry?.get(config.observerId);
          if (!entry) return [];
          return entry.calls
            .filter((call) => call.outcome !== null)
            .map((call) => call.outcome);
        },
        { registryKey: INVOKE_OBSERVER_REGISTRY_KEY, observerId },
      );
    },
    async restore() {
      if (restored) return;
      await electronApp.evaluate(
        (_electron, config) => {
          const registrySymbol = Symbol.for(config.registryKey);
          const registry = globalThis[registrySymbol];
          const entry = registry?.get(config.observerId);
          if (!entry) return;
          entry.restore();
          registry.delete(config.observerId);
          if (registry.size === 0) {
            Reflect.deleteProperty(globalThis, registrySymbol);
          }
        },
        { registryKey: INVOKE_OBSERVER_REGISTRY_KEY, observerId },
      );
      restored = true;
    },
  };
}

async function expectRefusedChatEmpty(window, target, chatId, prompt) {
  const { saved, queued } = await window.evaluate(
    async ({ target, chatId, prompt }) => {
      const { tabsFile } = await window.api.chat.getState(target);
      const tab = tabsFile.tabs.find((tab) => tab.id === chatId);
      if (!tab) throw new Error(`Missing refused chat ${chatId}`);
      let saved = false;
      let before;
      do {
        const page = await window.api.chat.getTranscriptPage({
          ...target,
          chatId,
          ...(before === undefined ? {} : { before }),
        });
        saved ||= (page?.messages ?? []).some((message) =>
          JSON.stringify(message).includes(prompt),
        );
        before = page?.before;
      } while (before !== undefined);
      const queues = await window.api.chat.getChatQueueSnapshot(target);
      return {
        saved,
        queued: queues.some((snapshot) => snapshot.queue.length > 0),
      };
    },
    { target, chatId, prompt },
  );
  expect({ saved, queued }).toEqual({ saved: false, queued: false });
}

const OUTAGE_DRAFT = 'Text typed while the service is down';
const KEPT_NOTICE = 'Your draft is kept on this computer.';
const NOT_KEPT_NOTICE = "This computer couldn't keep a copy.";
const UNSAVED_CHAT_PREFIX = 'canopy:unsaved-chat:v1:';

const openChatIds = (window) =>
  window
    .locator('[data-testid^="panel-tab-panel-chat-"]')
    .evaluateAll((nodes) =>
      nodes.map((node) =>
        node.getAttribute('data-testid').slice('panel-tab-panel-chat-'.length),
      ),
    );

const chatComposer = (window, chatId) =>
  window
    .locator(
      `[data-testid="panel-content-chat"][data-panel-id="panel-chat-${chatId}"]`,
    )
    .getByRole('textbox')
    .first();

async function openChatDuringOutage(window, worktreeId, text = OUTAGE_DRAFT) {
  await new CanopyAppDriver(window).selectWorktree(worktreeId);
  const before = new Set(await openChatIds(window));
  await window.getByTestId('panel-add-tab-group-chat').click();
  const added = async () =>
    (await openChatIds(window)).filter((id) => !before.has(id));
  await expect.poll(added).toHaveLength(1);
  const [chatId] = await added();
  await expect(chatComposer(window, chatId)).toBeEditable();
  if (text) await chatComposer(window, chatId).fill(text);
  return chatId;
}

const readUnsavedChatCopy = (window, chatId) =>
  window.evaluate(
    (key) => localStorage.getItem(key),
    UNSAVED_CHAT_PREFIX + chatId,
  );

async function expectDraftKept(window, chatId, text = OUTAGE_DRAFT) {
  await expect
    .poll(() =>
      window.evaluate(
        (key) => localStorage.getItem(key),
        `canopy:chat-draft:v1:${chatId}`,
      ),
    )
    .toContain(text);
}

const readReturnedTexts = (window, chatId) =>
  window.evaluate(
    ({ prefix, chatId }) =>
      Object.keys(localStorage)
        .filter((key) => key.startsWith(prefix))
        .map((key) => JSON.parse(localStorage.getItem(key)))
        .filter((copy) => copy.chatId === chatId)
        .map(({ content }) => JSON.stringify(content)),
    { prefix: 'canopy:private-chat-draft:v1:', chatId },
  );

const expectReturnedTextKept = (window, chatId) =>
  expect
    .poll(() => readReturnedTexts(window, chatId))
    .toEqual([expect.stringContaining(OUTAGE_DRAFT)]);

const sendFromChat = (window, chatId) =>
  window
    .locator(
      `[data-testid="panel-content-chat"][data-panel-id="panel-chat-${chatId}"]`,
    )
    .getByRole('button', { name: 'Send message', exact: true })
    .click();

const countSavedPrompts = (window, target, chatId) =>
  window.evaluate(
    async ({ target, chatId, text }) => {
      let count = 0;
      let before;
      do {
        const page = await window.api.chat.getTranscriptPage({
          ...target,
          chatId,
          ...(before === undefined ? {} : { before }),
        });
        count += (page?.messages ?? []).filter(
          (message) =>
            message.role === 'user' && JSON.stringify(message).includes(text),
        ).length;
        before = page?.before;
      } while (before !== undefined);
      return count;
    },
    { target, chatId, text: OUTAGE_DRAFT },
  );

async function blockChatReadsAndCommands(electronApp) {
  const channels = ['chat:get-state', 'chat:command'];
  await electronApp.evaluate(({ ipcMain }, channels) => {
    globalThis.recoveryBlockedReads = [];
    globalThis.recoveryChatHandlers = channels.map((channel) => {
      const handler = ipcMain._invokeHandlers.get(channel);
      if (typeof handler !== 'function')
        throw new Error(`Missing ${channel} handler`);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_event, request) => {
        if (channel === 'chat:get-state')
          globalThis.recoveryBlockedReads.push(request.worktreeId);
        throw new Error('The background service is disconnected.');
      });
      return [channel, handler];
    });
  }, channels);
  return () =>
    electronApp.evaluate(({ ipcMain }) => {
      for (const [channel, handler] of globalThis.recoveryChatHandlers) {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, handler);
      }
      delete globalThis.recoveryChatHandlers;
    });
}

async function holdRequests(electronApp, channel) {
  await electronApp.evaluate(({ ipcMain }, channel) => {
    const handler = ipcMain._invokeHandlers.get(channel);
    if (typeof handler !== 'function')
      throw new Error(`Missing ${channel} handler`);
    const { promise, resolve } = Promise.withResolvers();
    const worktreeIds = [];
    const chatLists = new Map();
    globalThis.recoveryHeldRequests = {
      worktreeIds,
      chatLists,
      release: resolve,
    };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, request) => {
      worktreeIds.push(request.worktreeId);
      if (channel === 'chat:get-state')
        chatLists.set(request.worktreeId, () => handler(event, request));
      await promise;
      chatLists.delete(request.worktreeId);
      return handler(event, request);
    });
  }, channel);
  return {
    count: (worktreeId) =>
      electronApp.evaluate(
        (_electron, worktreeId) =>
          globalThis.recoveryHeldRequests.worktreeIds.filter(
            (id) => id === worktreeId,
          ).length,
        worktreeId,
      ),
    waitForChatList: (worktreeId) =>
      expect(async () => {
        await electronApp.evaluate(async (_electron, id) => {
          const read = globalThis.recoveryHeldRequests.chatLists.get(id);
          await read();
        }, worktreeId);
      }).toPass({ timeout: 30_000 }),
    release: () =>
      electronApp.evaluate(() => globalThis.recoveryHeldRequests.release()),
  };
}

const countBlockedReads = (electronApp, worktreeId) =>
  electronApp.evaluate(
    (_electron, worktreeId) =>
      globalThis.recoveryBlockedReads.filter((id) => id === worktreeId).length,
    worktreeId,
  );

async function expectChatShownWithDraft(
  window,
  worktreeId,
  chatId,
  text = OUTAGE_DRAFT,
) {
  await new CanopyAppDriver(window).selectWorktree(worktreeId);
  const tab = window.getByTestId(`panel-tab-panel-chat-${chatId}`);
  await expect(tab).toHaveCount(1, { timeout: 30_000 });
  await tab.click();
  await expect(chatComposer(window, chatId)).toHaveText(text);
}

const readSavedChats = (window, target) =>
  window.evaluate(async (target) => {
    const { tabsFile } = await window.api.chat.getState(target);
    const chats = [];
    for (const { id } of tabsFile.tabs) {
      let messages = 0;
      let before;
      do {
        const page = await window.api.chat.getTranscriptPage({
          ...target,
          chatId: id,
          ...(before === undefined ? {} : { before }),
        });
        messages += page?.messages.length ?? 0;
        before = page?.before;
      } while (before !== undefined);
      chats.push({ id, messages });
    }
    return chats;
  }, target);

async function expectChatSavedOnce(window, target, chatId) {
  await expect(async () => {
    const saved = await readSavedChats(window, target);
    expect(
      saved.filter(({ id }) => id === chatId),
      'The chat was not saved exactly once',
    ).toEqual([{ id: chatId, messages: 0 }]);
  }).toPass({ timeout: 30_000 });
  await expect.poll(() => readUnsavedChatCopy(window, chatId)).toBeNull();
}

async function countSentPrompts(window, prompt, onlyEntryId) {
  return window.evaluate(
    async ({ prompt, onlyEntryId }) => {
      const { entries } = await window.api.workEntries.list({
        projectId: 'cowork-default',
      });
      let count = 0;
      for (const entry of entries) {
        if (onlyEntryId !== undefined && entry.id !== onlyEntryId) continue;
        const state = await window.api.chat.getState({
          projectId: 'cowork-default',
          worktreeId: entry.id,
        });
        for (const tab of state.tabsFile.tabs) {
          let before;
          do {
            const page = await window.api.chat.getTranscriptPage({
              projectId: 'cowork-default',
              worktreeId: entry.id,
              chatId: tab.id,
              ...(before === undefined ? {} : { before }),
            });
            for (const message of page?.messages ?? [])
              if (
                message.role === 'user' &&
                JSON.stringify(message).includes(prompt)
              )
                count += 1;
            before = page?.before;
          } while (before !== undefined);
        }
      }
      return count;
    },
    { prompt, onlyEntryId },
  );
}

async function countQueuedRows(window) {
  return window.evaluate(async () => {
    const { entries } = await window.api.workEntries.list({
      projectId: 'cowork-default',
    });
    let count = 0;
    for (const entry of entries) {
      const snapshots = await window.api.chat.getChatQueueSnapshot({
        projectId: 'cowork-default',
        worktreeId: entry.id,
      });
      for (const snapshot of snapshots) count += snapshot.queue.length;
    }
    return count;
  });
}

test('desktop preload avoids renderer vm and still exposes the IPC bridge', async () => {
  const { electronApp, userDataDir } = await launchCanopy();

  try {
    const window = await electronApp.firstWindow();
    await window.waitForLoadState('domcontentloaded');

    const rendererWarnings = await electronApp.evaluate(
      async ({ BrowserWindow }) => {
        const mainWindow = BrowserWindow.getAllWindows().find(
          (candidate) => !candidate.isDestroyed(),
        );
        if (!mainWindow) {
          throw new Error('Expected the desktop window to exist');
        }

        return await new Promise((resolve, reject) => {
          const messages = [];
          const webContents = mainWindow.webContents;
          const timeout = setTimeout(() => {
            cleanup();
            reject(
              new Error('Timed out waiting for the desktop window reload'),
            );
          }, 15_000);
          const onConsoleMessage = (details) => {
            if (details.level === 'warning' || details.level === 'error') {
              messages.push(details.message);
            }
          };
          const cleanup = () => {
            clearTimeout(timeout);
            webContents.off('console-message', onConsoleMessage);
            webContents.off('did-finish-load', onDidFinishLoad);
          };
          const onDidFinishLoad = () => {
            setTimeout(() => {
              cleanup();
              resolve(messages);
            }, 250);
          };

          webContents.on('console-message', onConsoleMessage);
          webContents.once('did-finish-load', onDidFinishLoad);
          webContents.reload();
        });
      },
    );

    await expect
      .poll(() => window.evaluate(() => typeof window.api))
      .toBe('object');
    const feedbackChannel = 'app-window:alignment-feedback';
    const listenerCount = () =>
      electronApp.evaluate(
        ({ ipcMain }, channel) => ipcMain.listenerCount(channel),
        feedbackChannel,
      );
    const listeners = await listenerCount();
    expect(listeners).toBeGreaterThan(0);
    await electronApp.evaluate(({ ipcMain }, channel) => {
      ipcMain.once(channel, () => {});
    }, feedbackChannel);
    expect(
      await window.evaluate(() => window.api.requestAlignmentFeedback()),
    ).toBeUndefined();
    await expect.poll(listenerCount).toBe(listeners);

    const credentials = await window.evaluate(async () => {
      const { api } = window;
      const organizationId = '11111111-1111-4111-8111-111111111111';
      return Promise.all([
        api.loadModelGatewayCredential(organizationId),
        api.loadModelGatewayCredential(
          organizationId,
          'https://gateway.example.test',
        ),
      ]);
    });
    expect(credentials).toHaveLength(2);
    for (const credential of credentials) {
      expect(credential).toMatchObject({
        apiKey: '',
        hasKey: false,
        organizationId: '11111111-1111-4111-8111-111111111111',
      });
      expect(credential).not.toHaveProperty('maskedSuffix');
    }
    await expect(
      window.evaluate(() =>
        window.api.loadModelGatewayCredential(
          '11111111-1111-4111-8111-111111111111',
          'https://user:password@gateway.example.test',
        ),
      ),
    ).rejects.toThrow('Invalid AI gateway endpoint.');
    const device = await window.evaluate(async () => {
      const { api } = window;
      const changed = new Promise((resolve) => {
        const stop = api.localModelGateway.onChanged(() => {
          stop();
          resolve(true);
        });
      });
      api.localModelGateway.onMigrationConflict(() => undefined)();
      const before = await api.localModelGateway.read();
      const saved = await api.localModelGateway.update({
        expectedOrganizationId: before.organizationId,
        expectedRevision: 'absent',
        baseUrl: 'https://gateway.example.test',
        models: [
          {
            id: 'device-model',
            gatewayId: 'anthropic/claude-sonnet-5.5',
            label: 'Device model',
            harness: 'claude',
            contextWindow: 200000,
            supportedThinkingLevels: [],
            toolSchemaProfile: 'standard',
          },
        ],
        enabled: true,
      });
      const stale = await api.localModelGateway.update({
        expectedOrganizationId: before.organizationId,
        expectedRevision: 'absent',
        enabled: false,
      });
      const connect = await api.localModelGateway.connect({
        expectedOrganizationId: before.organizationId,
        baseUrl: 'https://gateway.example.test',
      });
      const key = await api.loadModelGatewayCredential(
        before.organizationId,
        'https://gateway.example.test',
      );
      const after = await api.localModelGateway.read();
      const choice = await api.localModelGateway.readMigrationChoice();
      const chooseSignedOut = await api.localModelGateway.chooseMigration(
        'device',
        'absent',
      );
      const chooseInvalid = await api.localModelGateway.chooseMigration(
        'neither',
        'absent',
      );
      const notified = await Promise.race([
        changed,
        new Promise((resolve) => setTimeout(() => resolve(false), 10_000)),
      ]);
      return {
        before,
        saved,
        stale,
        connect,
        key,
        after,
        choice,
        chooseSignedOut,
        chooseInvalid,
        notified,
      };
    });
    expect(device.before.gateway).toBeNull();
    expect(device.saved).toMatchObject({
      ok: true,
      value: {
        organizationId: device.before.organizationId,
        baseUrl: 'https://gateway.example.test',
        enabled: true,
      },
    });
    expect(device.stale).toMatchObject({
      ok: false,
      error: { serverCode: 'stale_revision' },
    });
    expect(device.connect).toEqual({
      ok: true,
      value: { status: 'key_required' },
    });
    expect(device.key).toMatchObject({
      apiKey: '',
      hasKey: false,
      organizationId: device.before.organizationId,
    });
    expect(device.key).not.toHaveProperty('maskedSuffix');
    expect(device.after.gateway?.revision).toBe(device.saved.value.revision);
    expect(device.choice).toEqual({ ok: true, value: null });
    expect(device.chooseSignedOut).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(device.chooseInvalid).toMatchObject({
      ok: false,
      error: { status: 400 },
    });
    expect(device.notified).toBe(true);
    const deviceUse = await window.evaluate(async () => {
      const { api } = window;
      const organizationId = '22222222-2222-4222-8222-222222222222';
      const changed = new Promise((resolve) => {
        const stop = api.modelGatewayDeviceUse.onChanged(() => {
          stop();
          resolve(true);
        });
      });
      const before = await api.modelGatewayDeviceUse.read();
      await api.modelGatewayDeviceUse.set({ organizationId, used: false });
      const off = await api.modelGatewayDeviceUse.read();
      const notified = await Promise.race([
        changed,
        new Promise((resolve) => setTimeout(() => resolve(false), 10_000)),
      ]);
      await api.modelGatewayDeviceUse.set({ organizationId, used: true });
      const on = await api.modelGatewayDeviceUse.read();
      let refused = false;
      try {
        await api.modelGatewayDeviceUse.set({
          organizationId: 'nope',
          used: false,
        });
      } catch {
        refused = true;
      }
      return { before, off, on, notified, refused };
    });
    expect(deviceUse.before).toEqual([]);
    expect(deviceUse.off).toEqual(['22222222-2222-4222-8222-222222222222']);
    expect(deviceUse.on).toEqual([]);
    expect(deviceUse.notified).toBe(true);
    expect(deviceUse.refused).toBe(true);
    expect(
      rendererWarnings.filter((message) =>
        message.includes(UNSUPPORTED_VM_WARNING),
      ),
    ).toEqual([]);
    const diagnostics = await window.evaluate(async () => {
      const capability = await window.api.feedbackDiagnosticsCapabilities();
      const error = {
        referenceId: 'ERR-01234567',
        code: 'future.feedback_test',
        kind: 'defect',
        occurredAt: 123,
        copy: { title: 'An error' },
        detail: { message: 'Unicode trace café', stack: 'original trace\n```' },
      };
      const snapshot = await window.api.prepareFeedbackDiagnostics({
        context: {},
        error,
      });
      const manifest = await window.api.readFeedbackDiagnosticsEntry(
        snapshot.id,
        'feedback.json',
      );
      await window.api.releaseFeedbackDiagnostics(snapshot.id);
      let released = false;
      try {
        await window.api.readFeedbackDiagnosticsEntry(
          snapshot.id,
          'feedback.json',
        );
      } catch {
        released = true;
      }
      return { capability, snapshot, manifest, released };
    });
    expect(diagnostics.capability).toEqual({
      snapshots: true,
      version: 1,
      errorSource: true,
      crashReports: true,
    });
    expect(diagnostics.snapshot).not.toHaveProperty('absolutePath');
    expect(diagnostics.manifest).toEqual({
      kind: 'text',
      text: diagnostics.snapshot.manifest,
    });
    expect(JSON.parse(diagnostics.snapshot.manifest).error.detail.stack).toBe(
      'original trace\n```',
    );
    expect(
      diagnostics.snapshot.entries.some(
        (entry) => entry.path === 'feedback.json',
      ),
    ).toBe(true);
    expect(diagnostics.released).toBe(true);
    const legacyRejections = await window.evaluate(async () => {
      const refused = [];
      try {
        await window.api.prepareFeedback({ area: 'overview', description: '' });
      } catch {
        refused.push('feedback:prepare');
      }
      try {
        await window.api.submitFeedback({
          type: 'bug',
          description: '',
          context: {},
          includeDiagnostics: false,
        });
      } catch {
        refused.push('feedback:submit');
      }
      return refused;
    });
    expect(legacyRejections).toEqual(['feedback:prepare', 'feedback:submit']);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test.describe('quit with an unanswering background service (CAN-8969)', () => {
  test.skip(
    process.platform !== 'darwin',
    'The daemon-held operation ledger is macOS only.',
  );

  const LEDGER_STAGES = ['pipeline-recovery', 'delegation', 'chat-recovery'];
  const STARTUP_RECOVERY_STAGE = 'startup-recovery';
  const FORCED_CLOSE_SLACK_MS = 10_000;
  const LEDGER_STAGE_WITHIN_MS = 7_000;
  const STOPPED_QUIT_WITHIN_MS = 90_000;
  const GONE_QUIT_WITHIN_MS = 15_000;

  function daemonPid(userDataDir) {
    const descriptor = path.join(
      realpathSync(userDataDir),
      'runtime',
      'core.json',
    );
    if (!existsSync(descriptor)) return undefined;
    const { pid } = JSON.parse(readFileSync(descriptor, 'utf8'));
    return Number.isInteger(pid) && pid > 1 ? pid : undefined;
  }

  async function ownStartTime(pid, rootPid) {
    const { listPosixProcessStates } = await import('./launchCanopy.mjs');
    const rows = await listPosixProcessStates();
    const parents = new Map(rows.map((row) => [row.pid, row.parentPid]));
    for (let at = pid, hops = 0; at > 1 && hops < 64; hops += 1)
      if (at === rootPid) return rows.find((row) => row.pid === pid)?.startTime;
      else at = parents.get(at) ?? 0;
    return undefined;
  }

  async function isSameProcess(pid, startTime) {
    const { listPosixProcessStates } = await import('./launchCanopy.mjs');
    const row = (await listPosixProcessStates()).find(
      (each) => each.pid === pid,
    );
    return row !== undefined && row.startTime === startTime;
  }

  function shutdownRecords(userDataDir) {
    const log = readFileSync(
      path.join(userDataDir, 'logs', 'main.log'),
      'utf8',
    );
    return log
      .split(/\n(?=\[\d{4}-\d{2}-\d{2} )/)
      .filter((entry) => entry.includes('[shutdown]'));
  }

  function shutdownStages(userDataDir) {
    const stages = new Map();
    for (const record of shutdownRecords(userDataDir)) {
      const field = (name) =>
        new RegExp(`\\b${name}: '([^']*)'`).exec(record)?.[1];
      if (field('kind') !== 'runtime_cleanup_stage') continue;
      const stage = field('cleanupStage');
      const status = field('cleanupStatus');
      const elapsed = /\bcleanupElapsedMs: (\d+)/.exec(record)?.[1];
      if (!stage || !status) continue;
      stages.set(stage, {
        status,
        elapsedMs: elapsed === undefined ? undefined : Number(elapsed),
      });
    }
    return stages;
  }

  function stalledStages(stages) {
    return [...stages]
      .filter(([, seen]) => seen.status === 'stalled')
      .map(([stage]) => stage);
  }

  async function attachShutdownRecords(userDataDir) {
    let body;
    try {
      body = shutdownRecords(userDataDir).join('\n');
    } catch (error) {
      body = `main.log could not be read: ${String(error)}`;
    }
    await test.info().attach('main.log [shutdown] records', {
      body,
      contentType: 'text/plain',
    });
    process.stdout.write(`main.log [shutdown] records:\n${body}\n`);
  }

  async function quitWithDaemon(signal, withinMs) {
    const { seedDemoWorkspaces } = await import('./demoWorkspaces.mjs');
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-quit-bound-'),
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    let electronApp;
    let stopped;
    try {
      const launched = await launchCanopy({
        userDataDir,
        intentionalDaemonFault: `Measure quit immediately after sending ${signal} to the daemon`,
      });
      electronApp = launched.electronApp;
      const window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 60_000 });
      await expect
        .poll(() => daemonPid(userDataDir), { timeout: 60_000 })
        .toBeTruthy();
      const pid = daemonPid(userDataDir);
      const startTime = await ownStartTime(pid, launched.supervisedTreePid);
      expect(startTime).toBeTruthy();

      process.kill(pid, signal);
      if (signal === 'SIGSTOP') stopped = { pid, startTime };
      const quitStarted = Date.now();
      const exitedAt = new Promise((resolve) => {
        electronApp.process().once('exit', () => resolve(Date.now()));
      });
      await closeCanopy(electronApp, userDataDir, {
        keepUserData: true,
        gracefulCloseTimeoutMs: withinMs + FORCED_CLOSE_SLACK_MS,
      });
      electronApp = undefined;
      const quitMs = (await exitedAt) - quitStarted;
      test.info().annotations.push({
        type: 'quit-wall-time-ms',
        description: String(quitMs),
      });
      return { userDataDir, quitMs };
    } finally {
      if (stopped && (await isSameProcess(stopped.pid, stopped.startTime)))
        for (const name of ['SIGCONT', 'SIGKILL'])
          try {
            process.kill(stopped.pid, name);
          } catch (error) {
            if (error.code !== 'ESRCH') console.error(error);
          }
      if (electronApp) await closeCanopy(electronApp, userDataDir);
    }
  }

  test('a stopped daemon holds no ledger stage past its budget', async () => {
    test.setTimeout(240_000);
    const { userDataDir } = await quitWithDaemon(
      'SIGSTOP',
      STOPPED_QUIT_WITHIN_MS,
    );
    try {
      const stages = shutdownStages(userDataDir);
      if (!LEDGER_STAGES.some((stage) => stages.has(stage))) {
        await attachShutdownRecords(userDataDir);
        const stalled = stalledStages(stages);
        expect(stalled, 'the stage that held the quit').not.toEqual([]);
        test.skip(
          true,
          `The quit was held before its ledger stages by ${stalled.join(', ')} (CAN-9472).`,
        );
      }
      const started = stages.has(STARTUP_RECOVERY_STAGE)
        ? [STARTUP_RECOVERY_STAGE]
        : [];
      const unended = [...started, ...LEDGER_STAGES].filter((stage) => {
        const seen = stages.get(stage);
        return (
          !seen ||
          !['completed', 'failed'].includes(seen.status) ||
          !(seen.elapsedMs <= LEDGER_STAGE_WITHIN_MS)
        );
      });
      if (unended.length > 0) await attachShutdownRecords(userDataDir);
      for (const stage of [...started, ...LEDGER_STAGES]) {
        const seen = stages.get(stage);
        expect(seen, stage).toBeDefined();
        expect(['completed', 'failed'], stage).toContain(seen.status);
        expect(seen.elapsedMs, stage).toBeLessThanOrEqual(
          LEDGER_STAGE_WITHIN_MS,
        );
      }
    } finally {
      await removeTestDataDir(userDataDir);
    }
  });

  test('a stopped daemon lets the app quit within ninety seconds', async () => {
    test.setTimeout(240_000);
    const { userDataDir, quitMs } = await quitWithDaemon(
      'SIGSTOP',
      STOPPED_QUIT_WITHIN_MS,
    );
    try {
      if (quitMs >= STOPPED_QUIT_WITHIN_MS)
        await attachShutdownRecords(userDataDir);
      expect(quitMs).toBeLessThan(STOPPED_QUIT_WITHIN_MS);
    } finally {
      await removeTestDataDir(userDataDir);
    }
  });

  test('a daemon that is gone lets the app quit within fifteen seconds', async () => {
    test.setTimeout(240_000);
    const { userDataDir, quitMs } = await quitWithDaemon(
      'SIGKILL',
      GONE_QUIT_WITHIN_MS,
    );
    try {
      if (quitMs > GONE_QUIT_WITHIN_MS)
        await attachShutdownRecords(userDataDir);
      expect(quitMs).toBeLessThanOrEqual(GONE_QUIT_WITHIN_MS);
    } finally {
      await removeTestDataDir(userDataDir);
    }
  });
});

const RECOVERY_PROJECT_ID = 'recovery-proof';
const RECOVERY_WORKTREE_ID = 'recovery-task';

function recoveryIpcTarget(userDataDir) {
  const { id } = seededWorktreeIdentity(
    userDataDir,
    RECOVERY_PROJECT_ID,
    RECOVERY_WORKTREE_ID,
  );
  return { projectId: RECOVERY_PROJECT_ID, worktreeId: id };
}

function seedRecoveryProject({ owner, userDataDir }) {
  const projectId = RECOVERY_PROJECT_ID;
  const worktreeId = RECOVERY_WORKTREE_ID;
  const repoPath = initRepo(path.join(owner, 'repo'));
  initRepo(
    path.join(userDataDir, 'workspaces', projectId, 'worktrees', worktreeId),
  );
  seedSingleRepoProject(userDataDir, {
    id: projectId,
    name: 'Recovery proof',
    repoPath,
    worktrees: [
      {
        id: worktreeId,
        branchName: 'main',
        label: 'Recovery task',
        createdAt: '2026-05-01T12:00:00.000Z',
      },
    ],
  });
  seedWorktreeChat({
    userDataDir,
    workspaceId: projectId,
    worktreeId,
    tabs: [{ id: 'empty', title: 'Recovery proof' }],
  });
}

function stageRecoveryRuntime({
  repoRoot,
  runtimeRoot,
  userDataDir,
  sourceSha,
}) {
  mkdirSync(userDataDir, { mode: 0o700 });
  mkdirSync(path.join(runtimeRoot, '.cache'), { recursive: true });
  const outDir = process.env.CANOPY_E2E_OUT_DIR ?? 'out-e2e';
  cpSync(path.join(repoRoot, outDir), path.join(runtimeRoot, outDir), {
    recursive: true,
  });
  for (const member of ['node_modules', 'resources', '.cache/bin']) {
    symlinkSync(
      path.join(repoRoot, member),
      path.join(runtimeRoot, member),
      'junction',
    );
  }
  cpSync(
    path.join(repoRoot, 'package.json'),
    path.join(runtimeRoot, 'package.json'),
  );
  cpSync(
    path.join(repoRoot, '.cache/e2e-core-daemon'),
    path.join(runtimeRoot, '.cache/e2e-core-daemon'),
    { recursive: true },
  );
  preflightDaemonDataRoot(userDataDir);
  return stageProductDaemonBridge({
    runtimeRoot,
    sourceSha,
    platform: process.platform,
    arch: process.arch,
    brand: loadBrand(process.env.CANOPY_BRAND ?? 'canopy'),
  });
}

async function cleanUpRecoveryFixture({
  launched,
  userDataDir,
  supervision,
  bridge,
  owner,
}) {
  try {
    if (launched)
      await closeCanopy(launched.electronApp, userDataDir, {
        keepUserData: true,
      });
  } finally {
    const descriptorPath = path.join(userDataDir, 'runtime/core.json');
    if (existsSync(descriptorPath)) {
      const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));
      const state = await supervision.inspectProcess({
        pid: descriptor.pid,
      });
      if (state.state !== 'absent') {
        assert.deepEqual(state, {
          state: 'running',
          startIdentity: descriptor.startIdentity,
        });
        await supervision.killProcessTree({
          pid: descriptor.pid,
          mode: 'force',
        });
        await expect
          .poll(() => supervision.inspectProcess({ pid: descriptor.pid }))
          .toEqual({ state: 'absent' });
      }
    }
    if (bridge)
      expect(
        bridge
          .cleanup()
          .every((entry) =>
            ['removed', 'already-removed', 'absent'].includes(entry.outcome),
          ),
      ).toBe(true);
    await removeTestDataDir(owner);
  }
}

test.describe('native background service recovery', () => {
  test.describe.configure({ retries: 0 });

  function expectRootsUnavailable(readRoots) {
    return expect(readRoots()).rejects.toThrow(
      /file-tree:roots.*Couldn't read files because the background service is unavailable/,
    );
  }

  async function expectStartupRecovery(window) {
    const notice = window.getByTestId('git-gate-error');
    await expect(notice).toBeVisible({ timeout: 30_000 });
    const restart = notice.getByRole('button', {
      name: 'Restart app',
      exact: true,
    });
    await expect(restart).toBeEnabled();
    await expect(restart).toBeInViewport({ ratio: 1 });
    expect(
      await restart.evaluate(
        (button) => button.scrollWidth <= button.clientWidth,
      ),
    ).toBe(true);
    await expect(
      notice.getByRole('button', { name: 'Copy details' }),
    ).toBeVisible();
    await expect(notice.getByRole('button', { name: 'Try again' })).toHaveCount(
      0,
    );
    await expect(window.getByTestId('app-sidebar')).toHaveCount(0);
    return { notice, restart };
  }

  async function expectRecoveryShell(window) {
    await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
    await expect(
      window.getByTestId(`sidebar-project-header-${RECOVERY_PROJECT_ID}`),
    ).toBeVisible();
    await expect(window.getByTestId('git-gate-error')).toBeHidden();
  }

  async function exerciseRecovery(degradedStartup) {
    test.setTimeout(195_000);
    test.skip(
      process.env.CANOPY_E2E_DAEMON_FILES_DRY_RUN === '1',
      'Intentional daemon outage cannot run in the zero-fallback Files dry-run lane',
    );
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const owner = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cn8-')));
    const runtimeRoot = path.join(owner, 'app');
    const userDataDir = path.join(owner, 'data');
    const descriptorPath = path.join(userDataDir, 'runtime/core.json');
    const projectId = RECOVERY_PROJECT_ID;
    const supervision = createSupervisionServices(process.platform);
    let bridge;
    let launched;
    let observedWindow;
    let retryClickedAt;

    try {
      bridge = stageRecoveryRuntime({
        repoRoot,
        runtimeRoot,
        userDataDir,
        sourceSha,
      });
      assert(bridge.entries.every((entry) => entry.owned));

      seedRecoveryProject({ owner, userDataDir });
      const target = recoveryIpcTarget(userDataDir);
      const { worktreeId } = target;
      if (degradedStartup)
        expect(bridge.remove('packaged daemon')).toBe('removed');
      launched = await launchCanopy({
        rootPath: runtimeRoot,
        userDataDir,
      });
      const window = await launched.electronApp.firstWindow();
      observedWindow = window;
      const readRoots = () =>
        window.evaluate(
          (request) => window.api.getFileTreeRoots(request),
          target,
        );
      if (degradedStartup) {
        const { notice, restart } = await expectStartupRecovery(window);
        await expectRootsUnavailable(readRoots);
        await expect
          .poll(() =>
            window.evaluate(() => window.api.backgroundService.getStatus()),
          )
          .toMatchObject({
            state: 'unavailable',
            reason: 'start_failed',
            recovery: 'restart_app',
          });
        const mainLogPath = path.join(userDataDir, 'logs/main.log');
        await expect
          .poll(() =>
            existsSync(mainLogPath) ? readFileSync(mainLogPath, 'utf8') : '',
          )
          .toContain(
            'W5 startup handoff failed; workspace records are read-only',
          );
        await test.info().attach('degraded-handoff-main-log', {
          path: mainLogPath,
          contentType: 'text/plain',
        });
        await expect(notice).toContainText('Restart the app');
        await expectRootsUnavailable(readRoots);
        expect(bridge.restage('packaged daemon')).toBe('restaged');
        await expectRootsUnavailable(readRoots);
        expect(existsSync(descriptorPath)).toBe(false);
        await restart.click();
        await expect(notice).toContainText('Quit and reopen the app');
        await expect(notice).toContainText('Save any unsaved changes first.');
        await closeCanopy(launched.electronApp, userDataDir, {
          keepUserData: true,
        });
        launched = undefined;
        launched = await launchCanopy({ rootPath: runtimeRoot, userDataDir });
        const reopened = await launched.electronApp.firstWindow();
        await expectRecoveryShell(reopened);
        expect(
          (
            await reopened.evaluate(
              (request) => window.api.getFileTreeRoots(request),
              target,
            )
          ).roots.length,
        ).toBeGreaterThan(0);
        return;
      }
      await expectRecoveryShell(window);
      const sidebarRow = window
        .locator(
          `[data-testid="worktree-row"][data-worktree-name="${RECOVERY_WORKTREE_ID}"]`,
        )
        .first();
      await expect(sidebarRow).toBeVisible();
      const lastGoodRowText = await sidebarRow.textContent();
      const snapshotFailures = [];
      window.on('console', (message) => {
        if (message.text().includes('Shared sidebar snapshot refresh failed'))
          snapshotFailures.push(message.text());
      });
      expect((await readRoots()).roots.length).toBeGreaterThan(0);
      await expect
        .poll(
          () => window.evaluate(() => window.api.backgroundService.getStatus()),
          { timeout: 15_000 },
        )
        .toMatchObject({ state: 'ok', retry: 'idle' });
      await expect
        .poll(() => existsSync(descriptorPath), { timeout: 15_000 })
        .toBe(true);
      await window.evaluate(() => {
        window.recoveryCrashToasts = [];
        window.recoveryHomeErrors = [];
        window.recoveryRefreshWarnings = [];
        const recordIn = (root) => {
          const toasts = [...root.querySelectorAll('[data-toast-id]')];
          if (root.matches?.('[data-toast-id]')) toasts.push(root);
          for (const toast of toasts) {
            if (toast.textContent?.includes('Something went wrong'))
              window.recoveryCrashToasts.push(toast.textContent);
            if (toast.textContent?.includes('Could not refresh project'))
              window.recoveryRefreshWarnings.push(toast.textContent);
          }
          const banners = [
            ...root.querySelectorAll('[data-testid="home-composer-error"]'),
          ];
          if (root.matches?.('[data-testid="home-composer-error"]'))
            banners.push(root);
          for (const banner of banners) {
            if (banner.textContent?.includes('Something went wrong'))
              window.recoveryHomeErrors.push(banner.textContent);
          }
        };
        recordIn(document);
        new MutationObserver((mutations) => {
          recordIn(document);
          for (const mutation of mutations) {
            for (const node of [
              ...mutation.addedNodes,
              ...mutation.removedNodes,
            ]) {
              if (node instanceof Element) recordIn(node);
            }
          }
        }).observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      });
      const initialDescriptor = JSON.parse(
        readFileSync(descriptorPath, 'utf8'),
      );
      await expect
        .poll(
          () => supervision.inspectProcess({ pid: initialDescriptor.pid }),
          { timeout: 15_000 },
        )
        .toEqual({
          state: 'running',
          startIdentity: initialDescriptor.startIdentity,
        });
      await recordBackgroundServiceStatus(window);
      await window.evaluate(() => {
        window.recoveryInvalidations = [];
        window.api.onWorktreesFileChanged((event) => {
          if ('scope' in event && event.scope === 'all')
            window.recoveryInvalidations.push(event);
        });
      });
      const sendStamp = await windowSendStamp(window);
      expect(bridge.remove('packaged daemon')).toBe('removed');
      assert.deepEqual(
        await supervision.inspectProcess({ pid: initialDescriptor.pid }),
        { state: 'running', startIdentity: initialDescriptor.startIdentity },
      );
      await supervision.killProcessTree({
        pid: initialDescriptor.pid,
        mode: 'force',
      });
      await expect
        .poll(
          () => supervision.inspectProcess({ pid: initialDescriptor.pid }),
          { timeout: 15_000 },
        )
        .toEqual({ state: 'absent' });
      await expect(window.getByTestId('background-service-notice')).toBeVisible(
        { timeout: 45_000 },
      );
      const unavailable = await window.evaluate(() =>
        window.api.backgroundService.getStatus(),
      );
      expect(unavailable).toMatchObject({
        state: 'unavailable',
        reason: 'reconnect_failed',
      });
      const outageFields = (status) =>
        Object.fromEntries(
          Object.entries(status).filter(
            ([key]) => key !== 'sequence' && key !== 'settingsHeld',
          ),
        );
      const expectSameOutage = (status) => {
        expect(outageFields(status)).toEqual(outageFields(unavailable));
        expect(status.sequence).toBeGreaterThanOrEqual(unavailable.sequence);
        if ('settingsHeld' in status) expect(status.settingsHeld).toBe(true);
      };

      await test.step('unreachable reads keep the last sidebar and the single recovery notice', async () => {
        const failuresBeforeRefresh = snapshotFailures.length;
        await window.evaluate(() =>
          window.api.invalidateDesktopSessionSnapshot(),
        );
        await expect
          .poll(() => snapshotFailures.length)
          .toBeGreaterThan(failuresBeforeRefresh);
        await expect
          .poll(() =>
            window.evaluate(
              () => typeof window.__canopyProjectsTestApi?.loadProjects,
            ),
          )
          .toBe('function');
        let projectsLoadObserver;
        let projectLoads;
        let loadRestoreError;
        try {
          projectsLoadObserver = await observeInvokeChannel(
            launched.electronApp,
            'projects:load',
          );
          await window.evaluate(() =>
            window.__canopyProjectsTestApi.loadProjects({
              requireSuccess: true,
            }),
          );
          projectLoads = await projectsLoadObserver.readSettledOutcomes();
        } finally {
          if (projectsLoadObserver) {
            try {
              await projectsLoadObserver.restore();
            } catch (error) {
              loadRestoreError = error;
            }
          }
        }
        if (loadRestoreError) {
          throw loadRestoreError;
        }
        expect(projectLoads.length).toBeGreaterThan(0);
        for (const outcome of projectLoads) {
          expect(outcome).toMatchObject({
            ok: true,
            result: {
              stale: true,
              items: expect.arrayContaining([
                expect.objectContaining({
                  id: projectId,
                  worktrees: expect.arrayContaining([
                    expect.objectContaining({
                      uuid: worktreeId,
                      displayName: RECOVERY_WORKTREE_ID,
                    }),
                  ]),
                }),
              ]),
            },
          });
        }
        await expect(sidebarRow).toBeVisible();
        await expect(sidebarRow).toHaveText(lastGoodRowText);
        await expect(
          window.getByTestId('background-service-notice'),
        ).toHaveCount(1);
        await expect(
          window.getByTestId('background-service-notice-retry'),
        ).toBeVisible();
        await expect(
          window
            .locator('[data-toast-id]')
            .filter({ hasText: 'Something went wrong' }),
        ).toHaveCount(0);
        expect(await window.evaluate(() => window.recoveryCrashToasts)).toEqual(
          [],
        );
        const mainLogPath = path.join(userDataDir, 'logs/main.log');
        await expect
          .poll(() =>
            existsSync(mainLogPath) ? readFileSync(mainLogPath, 'utf8') : '',
          )
          .toContain('Shared sidebar snapshot refresh failed');
        await test.info().attach('unavailable-snapshot-main-log', {
          path: mainLogPath,
          contentType: 'text/plain',
        });
        await test.info().attach('unavailable-project-refresh-warnings', {
          body: JSON.stringify(
            await window.evaluate(() => window.recoveryRefreshWarnings),
          ),
          contentType: 'application/json',
        });
        expect(
          await window.evaluate(() => window.recoveryRefreshWarnings),
        ).toEqual([]);
        expect(
          await window.evaluate(() => window.api.backgroundService.getStatus()),
        ).toEqual(unavailable);
      });

      let outageChatId;
      await test.step('a new chat opens while the service is down without a duplicate crash toast', async () => {
        await new CanopyAppDriver(window).selectWorktree(worktreeId);
        const tabs = window.locator('[data-testid^="panel-tab-panel-chat-"]');
        const before = new Set(
          await tabs.evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute('data-testid')),
          ),
        );
        await window.getByTestId('panel-add-tab-group-chat').click();
        await expect(tabs).toHaveCount(before.size + 1);
        const created = (
          await tabs.evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute('data-testid')),
          )
        ).find((id) => id !== null && !before.has(id));
        expect(created).toBeTruthy();
        await expect(window.getByTestId(created)).toHaveAttribute(
          'aria-selected',
          'true',
        );
        const chatId = created.slice('panel-tab-panel-chat-'.length);
        const createdPanel = window.locator(
          `[data-testid="panel-content-chat"][data-panel-id="panel-chat-${chatId}"]`,
        );
        await expect(createdPanel).toBeVisible();
        const composer = createdPanel.getByRole('textbox').first();
        await expect(composer).toBeEditable();
        await composer.fill(OUTAGE_DRAFT);
        await expectDraftKept(window, chatId);
        await expect(
          window.getByTestId('chat-state-refresh-error'),
        ).toContainText(KEPT_NOTICE);
        const failuresBeforeRefresh = snapshotFailures.length;
        await window.evaluate(() =>
          window.api.invalidateDesktopSessionSnapshot(),
        );
        await expect
          .poll(() => snapshotFailures.length)
          .toBeGreaterThan(failuresBeforeRefresh);
        await expect(
          window.getByTestId('background-service-notice'),
        ).toHaveCount(1);
        await expect(
          window.getByTestId('background-service-notice-retry'),
        ).toBeVisible();
        await expect(
          window
            .locator('[data-toast-id]')
            .filter({ hasText: 'Something went wrong' }),
        ).toHaveCount(0);
        expect(await window.evaluate(() => window.recoveryCrashToasts)).toEqual(
          [],
        );
        await expect(sidebarRow).toBeVisible();
        expectSameOutage(
          await window.evaluate(() => window.api.backgroundService.getStatus()),
        );
        outageChatId = chatId;
      });

      let homeRetry;
      await test.step('Home keeps the draft and an existing chat refuses sends while the service is down', async () => {
        let createObserver;
        let sendObserver;
        const restoreErrors = [];
        try {
          createObserver = await observeInvokeChannel(
            launched.electronApp,
            'work-entries:create',
          );
          sendObserver = await observeInvokeChannel(
            launched.electronApp,
            'chat:send-message',
            { captureRequest: true },
          );
          const home = await new CanopyAppDriver(window).openHomeForProject(
            'cowork-default',
          );
          const prompt = 'Keep these recovery notes in a new task.';
          await home.getByTestId('home-composer-editor').fill(prompt);
          const readEntryIds = () =>
            window.evaluate(async () => {
              const { entries } = await window.api.workEntries.list({
                projectId: 'cowork-default',
              });
              return entries.map((entry) => entry.id);
            });
          const entryIds = await readEntryIds();
          await home.getByTestId('home-send-button').click();
          const homeSendClickedAt = new Date().toISOString();
          const readLatestCreateOutcome = async () => {
            const outcomes = await createObserver.readSettledOutcomes();
            return outcomes.at(-1) ?? null;
          };
          await expect.poll(readLatestCreateOutcome).not.toBeNull();
          const outcome = await readLatestCreateOutcome();
          await test.info().attach('unavailable-home-create-outcome', {
            body: JSON.stringify(outcome),
            contentType: 'application/json',
          });
          expect(outcome).toMatchObject({ ok: false });
          expect(outcome.error).toMatch(/^CanopyIpcAppError: /);
          expect(
            JSON.parse(outcome.error.slice('CanopyIpcAppError: '.length)),
          ).toMatchObject({
            appError: { code: 'external.background_service_unavailable' },
          });
          await expect(home.getByTestId('home-send-button')).toBeEnabled();
          await expect(home.getByTestId('home-composer-editor')).toHaveText(
            prompt,
          );
          const outageNotice = window.getByTestId('background-service-notice');
          await expect(outageNotice).toBeVisible();
          await expect(outageNotice).toContainText(
            "Couldn't reach the background service",
          );
          await expect(
            outageNotice.getByRole('button', { name: 'Try again' }),
          ).toBeVisible();
          expect(await readEntryIds()).toEqual(entryIds);
          expect(await sendObserver.readCalls()).toEqual([]);
          const mainLogPath = path.join(userDataDir, 'logs/main.log');
          const readMainLog = () =>
            existsSync(mainLogPath) ? readFileSync(mainLogPath, 'utf8') : '';
          const promptSends = async () =>
            (await sendObserver.readCalls())
              .filter(
                (call) =>
                  typeof call.request === 'string' &&
                  call.request.includes(prompt),
              )
              .map((call) => call.outcome);
          try {
            await Promise.all([
              window.evaluate(
                ({ target, chatId, prompt, sendStamp }) =>
                  window.api.chat.sendMessage({
                    ...sendStamp,
                    ...target,
                    chatId,
                    userMessageId: crypto.randomUUID(),
                    text: prompt,
                  }),
                { target, chatId: outageChatId, prompt, sendStamp },
              ),
              expect.poll(promptSends, { timeout: 5_000 }).toMatchObject([
                {
                  ok: true,
                  result: {
                    refusedSend: { code: 'background_service_unavailable' },
                  },
                },
              ]),
            ]);
            await expect(home.getByTestId('home-composer-editor')).toHaveText(
              prompt,
              { timeout: 5_000 },
            );
            await expect(home.getByTestId('home-send-button')).toBeEnabled({
              timeout: 5_000,
            });
            await expect(
              window.getByTestId('background-service-notice'),
            ).toContainText("Couldn't reach the background service");
            const sendLog = readMainLog();
            expect(sendLog).not.toContain('TurnWorkerUnavailableError');
            expect(sendLog).not.toContain(
              "Error occurred in handler for 'chat:send-message'",
            );
            homeRetry = { home, prompt, entryIds, readEntryIds };
            expect(
              await window.evaluate(() => window.recoveryHomeErrors),
            ).toEqual([]);
            expect(
              await window.evaluate(() => window.recoveryCrashToasts),
            ).toEqual([]);
            await expect(
              window
                .locator('[data-toast-id]')
                .filter({ hasText: 'Something went wrong' }),
            ).toHaveCount(0);
            await expect(
              window.getByTestId('background-service-notice'),
            ).toHaveCount(1);
            await expect(
              window.getByTestId('background-service-notice-retry'),
            ).toBeVisible();
            await test.info().attach('unavailable-project-refresh-warnings', {
              body: JSON.stringify(
                await window.evaluate(() => window.recoveryRefreshWarnings),
              ),
              contentType: 'application/json',
            });
            expect(
              await window.evaluate(() => window.recoveryRefreshWarnings),
            ).toEqual([]);
            expectSameOutage(
              await window.evaluate(() =>
                window.api.backgroundService.getStatus(),
              ),
            );
          } catch (error) {
            const observed = async (read) => {
              try {
                return JSON.stringify(await read());
              } catch (reason) {
                return `unreadable (${String(reason)})`;
              }
            };
            console.log(
              `[CAN-6986 diagnostic] Home send clicked at ${homeSendClickedAt}; core.workspace.* in main.log: ${JSON.stringify(
                readMainLog()
                  .split('\n')
                  .filter((line) => line.includes('core.workspace.')),
              )}`,
            );
            console.log(
              `[CAN-6986 diagnostic] chat:send-message outcomes: ${await observed(
                promptSends,
              )}; countSentPrompts: ${await observed(() =>
                countSentPrompts(window, prompt),
              )}; countQueuedRows: ${await observed(() =>
                countQueuedRows(window),
              )}\nmain.log tail:\n${readMainLog()
                .split('\n')
                .slice(-300)
                .join('\n')}`,
            );
            throw error;
          }
        } finally {
          for (const observer of [sendObserver, createObserver]) {
            if (!observer) continue;
            try {
              await observer.restore();
            } catch (error) {
              restoreErrors.push(error);
            }
          }
        }
        if (restoreErrors.length > 0) {
          throw restoreErrors[0];
        }
      });

      expect(bridge.restage('packaged daemon')).toBe('restaged');
      await expectRootsUnavailable(readRoots);
      expectSameOutage(
        await window.evaluate(() => window.api.backgroundService.getStatus()),
      );
      if (existsSync(descriptorPath)) {
        const staleDescriptor = JSON.parse(
          readFileSync(descriptorPath, 'utf8'),
        );
        expect(staleDescriptor.pid).toBe(initialDescriptor.pid);
        expect(
          await supervision.inspectProcess({ pid: staleDescriptor.pid }),
        ).toEqual({ state: 'absent' });
      }
      expect(await window.evaluate(() => window.recoveryInvalidations)).toEqual(
        [],
      );

      retryClickedAt = new Date().toISOString();
      await window.getByTestId('background-service-notice-retry').click();
      await expect(window.getByTestId('background-service-notice')).toBeHidden({
        timeout: 60_000,
      });
      await expect
        .poll(() =>
          window.evaluate(() => window.api.backgroundService.getStatus()),
        )
        .toMatchObject({ state: 'ok', retry: 'idle' });
      await expect
        .poll(() => window.evaluate(() => window.recoveryInvalidations))
        .toEqual([{ scope: 'all' }]);
      const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));
      expect(descriptor.pid).not.toBe(initialDescriptor.pid);
      expect(await supervision.inspectProcess({ pid: descriptor.pid })).toEqual(
        { state: 'running', startIdentity: descriptor.startIdentity },
      );
      expect((await readRoots()).roots.length).toBeGreaterThan(0);

      await test.step('Sending the kept draft from Home again sends it exactly once', async () => {
        const { home, prompt, entryIds, readEntryIds } = homeRetry;
        await expectChatSavedOnce(window, target, outageChatId);
        await expectDraftKept(window, outageChatId);
        await expectRefusedChatEmpty(window, target, outageChatId, prompt);
        expect(await countSentPrompts(window, prompt)).toBe(0);
        expect(await countQueuedRows(window)).toBe(0);
        const createObserver = await observeInvokeChannel(
          launched.electronApp,
          'work-entries:create',
        );
        try {
          await home.getByTestId('home-send-button').click();
          await expect
            .poll(
              async () => (await createObserver.readSettledOutcomes()).length,
            )
            .toBeGreaterThan(0);
          const [outcome] = await createObserver.readSettledOutcomes();
          expect(
            outcome,
            'Home write failed; do not hide this failure',
          ).toMatchObject({ ok: true });
          const entryId = outcome.result.entry.id;
          await expect
            .poll(() =>
              window.evaluate(async (entryId) => {
                const { entries } = await window.api.workEntries.list({
                  projectId: 'cowork-default',
                });
                return entries.some((entry) => entry.id === entryId);
              }, entryId),
            )
            .toBe(true);
          await expect(
            window.getByTestId('panel-content-chat').getByText(prompt).first(),
          ).toBeVisible();
          await expect.poll(() => countSentPrompts(window, prompt)).toBe(1);
          await window.waitForTimeout(3_000);
          await expectRefusedChatEmpty(window, target, outageChatId, prompt);
          expect(await countSentPrompts(window, prompt)).toBe(1);
          expect(await countQueuedRows(window)).toBe(0);
          const entryEvidence = JSON.stringify({
            before: entryIds,
            sent: entryId,
            after: await window.evaluate(
              async () =>
                (
                  await window.api.workEntries.list({
                    projectId: 'cowork-default',
                  })
                ).entries,
            ),
            creates: await createObserver.readCalls(),
          });
          console.log(
            `[CAN-9913 diagnostic] Home tasks after sending again: ${entryEvidence}`,
          );
          await test.info().attach('home-entries-after-send', {
            body: entryEvidence,
            contentType: 'application/json',
          });
          expect(outcome.result.reusedExistingEmpty).toBe(
            entryIds.includes(entryId),
          );
          expect((await readEntryIds()).sort()).toEqual(
            [...new Set([...entryIds, entryId])].sort(),
          );
          expect(await countSentPrompts(window, prompt, entryId)).toBe(1);
          const createCalls = await createObserver.readCalls();
          expect(createCalls.length).toBeLessThanOrEqual(2);
          expect(createCalls[0]).toEqual({ outcome });
          for (const { outcome: reused } of createCalls.slice(1)) {
            expect(reused).toMatchObject({
              ok: true,
              result: { entry: { id: entryId }, reusedExistingEmpty: true },
            });
          }
        } finally {
          await createObserver.restore();
        }
      });
    } catch (error) {
      await attachBackgroundServiceEvidence(test.info(), {
        window: observedWindow,
        owner,
        userDataDir,
        retryClickedAt,
      });
      throw error;
    } finally {
      await cleanUpRecoveryFixture({
        launched,
        userDataDir,
        supervision,
        bridge,
        owner,
      });
    }
  }

  test('a refused earlier-run endpoint names the repair command until the CLI moves its files', async () => {
    test.setTimeout(150_000);
    test.skip(
      process.platform === 'win32',
      'Named pipes never leave a socket file behind',
    );
    test.skip(
      process.env.CANOPY_E2E_DAEMON_FILES_DRY_RUN === '1',
      'Intentional daemon outage cannot run in the zero-fallback Files dry-run lane',
    );
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const owner = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cn8-')));
    const runtimeRoot = path.join(owner, 'app');
    const userDataDir = path.join(owner, 'data');
    const runtimeDir = path.join(userDataDir, 'runtime');
    const socketPath = path.join(runtimeDir, 'core.sock');
    const descriptorPath = path.join(runtimeDir, 'core.json');
    const supervision = createSupervisionServices(process.platform);
    let bridge;
    let launched;

    try {
      bridge = stageRecoveryRuntime({
        repoRoot,
        runtimeRoot,
        userDataDir,
        sourceSha,
      });
      assert(bridge.entries.every((entry) => entry.owned));

      mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
      const earlier = spawn(
        process.execPath,
        [
          '-e',
          "require('node:net').createServer().listen(process.argv[1], () => console.log('listening'))",
          socketPath,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      await new Promise((resolve, reject) => {
        earlier.once('error', reject);
        earlier.stdout.once('data', resolve);
      });
      const earlierIdentity = await supervision.inspectProcess({
        pid: earlier.pid,
      });
      assert.equal(earlierIdentity.state, 'running');
      const exited = new Promise((resolve) => earlier.once('exit', resolve));
      earlier.kill('SIGKILL');
      await exited;
      expect(existsSync(socketPath)).toBe(true);
      const socketStat = lstatSync(socketPath, { bigint: true });
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          version: 1,
          pid: earlier.pid,
          startIdentity: earlierIdentity.startIdentity,
          endpoint: { kind: 'socket', path: socketPath },
          protocolRange: { min: 1, max: 1 },
          buildVersion: 'earlier',
          tokenRef: path.join(
            runtimeDir,
            'core-00000000-0000-4000-8000-000000000000.token',
          ),
          socketIdentity: {
            device: String(socketStat.dev + 1n),
            inode: String(socketStat.ino),
          },
        }),
        { mode: 0o600 },
      );

      seedRecoveryProject({ owner, userDataDir });
      const recoveryTarget = recoveryIpcTarget(userDataDir);
      launched = await launchCanopy({ rootPath: runtimeRoot, userDataDir });
      const window = await launched.electronApp.firstWindow();
      const { notice } = await expectStartupRecovery(window);
      const readRoots = () =>
        window.evaluate(
          (request) => window.api.getFileTreeRoots(request),
          recoveryTarget,
        );
      const repairRefused = {
        state: 'unavailable',
        reason: 'endpoint_repair_required',
        recovery: 'restart_app',
        handoff: 'endpoint_repair_required',
      };
      await expect
        .poll(() =>
          window.evaluate(() => window.api.backgroundService.getStatus()),
        )
        .toMatchObject(repairRefused);
      const brand = loadBrand(process.env.CANOPY_BRAND ?? 'canopy');
      await expect(notice).toContainText(
        `${brand.cliName} daemon repair-endpoint`,
      );
      await expect(notice).toContainText('then restart the app');
      await expectRootsUnavailable(readRoots);
      expect(
        await window.evaluate(() => window.api.backgroundService.getStatus()),
      ).toMatchObject(repairRefused);
      expect(existsSync(socketPath)).toBe(true);
      expect(JSON.parse(readFileSync(descriptorPath, 'utf8')).pid).toBe(
        earlier.pid,
      );

      const repair = execFileSync(
        path.join(runtimeRoot, '.cache/e2e-core-daemon/cli'),
        ['daemon', 'repair-endpoint'],
        {
          encoding: 'utf8',
          env: { ...process.env, CANOPY_DATA_DIR: userDataDir },
        },
      );
      const moved =
        /^Moved the earlier run's connection files to (endpoint-repair-\d{8}T\d{6}Z)\.$/m.exec(
          repair,
        );
      assert(moved, repair);
      const backup = path.join(runtimeDir, moved[1]);
      expect(existsSync(socketPath)).toBe(false);
      expect(existsSync(path.join(backup, 'core.sock'))).toBe(true);
      expect(
        JSON.parse(readFileSync(path.join(backup, 'core.json'), 'utf8')).pid,
      ).toBe(earlier.pid);

      expect(
        await window.evaluate(() => window.api.backgroundService.getStatus()),
      ).toMatchObject(repairRefused);

      const mainLogPaths = ['main.old.log', 'main.log'].map((name) =>
        path.join(userDataDir, 'logs', name),
      );
      const failedHandoffs = () =>
        mainLogPaths
          .map((logPath) =>
            existsSync(logPath) ? readFileSync(logPath, 'utf8') : '',
          )
          .join('\n')
          .split('\n')
          .filter((line) =>
            line.includes(
              'W5 startup handoff failed; workspace records are read-only',
            ),
          ).length;
      await expect.poll(failedHandoffs).toBe(1);

      await closeCanopy(launched.electronApp, userDataDir, {
        keepUserData: true,
      });
      launched = undefined;
      launched = await launchCanopy({ rootPath: runtimeRoot, userDataDir });
      const restarted = await launched.electronApp.firstWindow();
      await expectRecoveryShell(restarted);
      await expect
        .poll(() => existsSync(descriptorPath), { timeout: 45_000 })
        .toBe(true);
      const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));
      expect(descriptor.pid).not.toBe(earlier.pid);
      await expect
        .poll(() => supervision.inspectProcess({ pid: descriptor.pid }), {
          timeout: 15_000,
        })
        .toEqual({ state: 'running', startIdentity: descriptor.startIdentity });
      await expect
        .poll(
          () =>
            restarted.evaluate(() => window.api.backgroundService.getStatus()),
          { timeout: 45_000 },
        )
        .toMatchObject({ state: 'ok', retry: 'idle' });
      const status = await restarted.evaluate(() =>
        window.api.backgroundService.getStatus(),
      );
      expect(status.recovery).toBeUndefined();
      expect(status.handoff).toBeUndefined();
      await expect(
        restarted.getByTestId('background-service-notice'),
      ).toBeHidden();
      expect(failedHandoffs()).toBe(1);
      expect(
        (
          await restarted.evaluate(
            (request) => window.api.getFileTreeRoots(request),
            recoveryTarget,
          )
        ).roots.length,
      ).toBeGreaterThan(0);
    } finally {
      await cleanUpRecoveryFixture({
        launched,
        userDataDir,
        supervision,
        bridge,
        owner,
      });
    }
  });

  test('Try again recovers the service and delivers the sidebar invalidation through preload', async () => {
    await exerciseRecovery(false);
  });

  async function withRecoveryApp(run, { serviceDown }) {
    test.setTimeout(240_000);
    test.skip(
      process.env.CANOPY_E2E_DAEMON_FILES_DRY_RUN === '1',
      'Intentional daemon outage cannot run in the zero-fallback Files dry-run lane',
    );
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const owner = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cn8-')));
    const runtimeRoot = path.join(owner, 'app');
    const userDataDir = path.join(owner, 'data');
    const descriptorPath = path.join(userDataDir, 'runtime/core.json');
    const supervision = createSupervisionServices(process.platform);
    let bridge;
    let launched;
    let observedWindow;
    let retryClickedAt;
    const launch = async () => {
      launched = await launchCanopy({ rootPath: runtimeRoot, userDataDir });
      const window = await launched.electronApp.firstWindow();
      observedWindow = window;
      await expectRecoveryShell(window);
      await recordBackgroundServiceStatus(window);
      await expect
        .poll(
          () => window.evaluate(() => window.api.backgroundService.getStatus()),
          { timeout: 45_000 },
        )
        .toMatchObject({ state: 'ok', retry: 'idle' });
      return window;
    };
    try {
      bridge = stageRecoveryRuntime({
        repoRoot,
        runtimeRoot,
        userDataDir,
        sourceSha,
      });
      seedRecoveryProject({ owner, userDataDir });
      const target = recoveryIpcTarget(userDataDir);
      const window = await launch();
      await expect
        .poll(() => existsSync(descriptorPath), { timeout: 15_000 })
        .toBe(true);
      if (serviceDown) {
        const { pid } = JSON.parse(readFileSync(descriptorPath, 'utf8'));
        expect(bridge.remove('packaged daemon')).toBe('removed');
        await supervision.killProcessTree({ pid, mode: 'force' });
        await expect(
          window.getByTestId('background-service-notice'),
        ).toBeVisible({ timeout: 45_000 });
      }
      await run({
        electronApp: launched.electronApp,
        window,
        target,
        restoreService: async () => {
          expect(bridge.restage('packaged daemon')).toBe('restaged');
          retryClickedAt = new Date().toISOString();
          await window.getByTestId('background-service-notice-retry').click();
          await expect(
            window.getByTestId('background-service-notice'),
          ).toBeHidden({ timeout: 45_000 });
        },
        restoreServiceFromOutagePage: async () => {
          expect(bridge.restage('packaged daemon')).toBe('restaged');
          retryClickedAt = new Date().toISOString();
          await window
            .getByTestId('git-gate-error')
            .getByRole('button', { name: 'Try again' })
            .click();
          await expectRecoveryShell(window);
        },
        quitAndReopen: async () => {
          await closeCanopy(launched.electronApp, userDataDir, {
            keepUserData: true,
          });
          launched = undefined;
          expect(bridge.restage('packaged daemon')).toBe('restaged');
          return launch();
        },
      });
    } catch (error) {
      await attachBackgroundServiceEvidence(test.info(), {
        window: observedWindow,
        owner,
        userDataDir,
        retryClickedAt,
      });
      throw error;
    } finally {
      await cleanUpRecoveryFixture({
        launched,
        userDataDir,
        supervision,
        bridge,
        owner,
      });
    }
  }

  const withServiceDown = (run) => withRecoveryApp(run, { serviceDown: true });
  const withServiceUp = (run) => withRecoveryApp(run, { serviceDown: false });

  async function reloadWindow(window) {
    await window.reload();
    await expectRecoveryShell(window);
  }

  async function reloadToOutagePage(window) {
    await window.reload();
    await expect(window.getByTestId('git-gate-error')).toContainText(
      "Couldn't reach the background service",
      { timeout: 30_000 },
    );
    await expect(window.getByTestId('app-sidebar')).toHaveCount(0);
  }

  test('a chat opened while the service is down comes back after a reload and is saved once', async () => {
    await withServiceDown(async (app) => {
      const { window, target, restoreServiceFromOutagePage } = app;
      const { worktreeId } = target;
      const chatId = await openChatDuringOutage(window, worktreeId);
      await expectDraftKept(window, chatId);
      await reloadToOutagePage(window);
      await expectDraftKept(window, chatId);
      const copy = await readUnsavedChatCopy(window, chatId);
      expect(copy).toContain(chatId);

      await restoreServiceFromOutagePage();
      await expectChatShownWithDraft(window, worktreeId, chatId);
      await expectChatSavedOnce(window, target, chatId);
      await expectChatShownWithDraft(window, worktreeId, chatId);
      const saved = await readSavedChats(window, target);
      expect(saved.every(({ messages }) => messages === 0)).toBe(true);

      const foreignId = crypto.randomUUID();
      await window.evaluate(
        ({ prefix, chatId, foreignId, copy }) => {
          localStorage.setItem(prefix + chatId, copy);
          const record = JSON.parse(copy);
          localStorage.setItem(
            prefix + foreignId,
            JSON.stringify({
              ...record,
              owner: 'account:someone-else',
              chat: { ...record.chat, id: foreignId },
            }),
          );
        },
        { prefix: UNSAVED_CHAT_PREFIX, chatId, foreignId, copy },
      );
      await reloadWindow(window);
      await expectChatShownWithDraft(window, worktreeId, chatId);
      await expectChatSavedOnce(window, target, chatId);
      expect(await readSavedChats(window, target)).toEqual(saved);
      expect(await openChatIds(window)).not.toContain(foreignId);
      expect(await readUnsavedChatCopy(window, foreignId)).not.toBeNull();
    });
  });

  test('a chat opened while the service is down comes back after a quit and is saved once', async () => {
    await withServiceDown(async ({ window, target, quitAndReopen }) => {
      const chatId = await openChatDuringOutage(window, target.worktreeId);
      await expectDraftKept(window, chatId);
      const reopened = await quitAndReopen();
      await expectChatShownWithDraft(reopened, target.worktreeId, chatId);
      await expectChatSavedOnce(reopened, target, chatId);
    });
  });

  test('a chat opened while the service is down says so when its copy cannot be written', async () => {
    await withServiceDown(async ({ window, target, restoreService }) => {
      await window.evaluate(() => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (window.recoveryStorageFull && key.startsWith('canopy:'))
            throw new DOMException('Full', 'QuotaExceededError');
          return write.call(this, key, value);
        };
        window.recoveryStorageFull = true;
      });
      const chatId = await openChatDuringOutage(window, target.worktreeId);
      await expect(window.getByText(NOT_KEPT_NOTICE)).toBeVisible();
      await expect(window.getByText(KEPT_NOTICE)).toHaveCount(0);
      await window.evaluate(() => {
        window.recoveryStorageFull = false;
      });
      await restoreService();
      await expectChatSavedOnce(window, target, chatId);
      await expect(window.getByText(NOT_KEPT_NOTICE)).toHaveCount(0);
      await expect(chatComposer(window, chatId)).toHaveText(OUTAGE_DRAFT);
    });
  });

  test('a chat list whose first read after the outage fails is read again without a click', async () => {
    await withServiceDown(async (app) => {
      const { electronApp, window, target, restoreService } = app;
      const { worktreeId } = target;
      const chatId = await openChatDuringOutage(window, worktreeId);
      const notice = window.getByTestId('chat-state-refresh-error');
      await expect(notice).toBeVisible();
      const unblock = await blockChatReadsAndCommands(electronApp);
      const before = await countBlockedReads(electronApp, worktreeId);
      await restoreService();
      await expect
        .poll(() => countBlockedReads(electronApp, worktreeId))
        .toBeGreaterThan(before);
      await expect(notice).toBeVisible();
      await unblock();
      await expectChatSavedOnce(window, target, chatId);
      await expect(notice).toBeHidden();
      await expect(chatComposer(window, chatId)).toHaveText(OUTAGE_DRAFT);
    });
  });

  test('several chats opened while the service is down all come back with their own text', async () => {
    await withServiceDown(async (app) => {
      const { window, target, restoreServiceFromOutagePage } = app;
      const { worktreeId } = target;
      const chats = [];
      for (const text of ['First text', 'Second text', 'Third text']) {
        const chatId = await openChatDuringOutage(window, worktreeId, text);
        await expectDraftKept(window, chatId, text);
        chats.push({ chatId, text });
      }
      const order = chats.map(({ chatId }) => chatId);
      const shownOrder = async () =>
        (await openChatIds(window)).filter((id) => order.includes(id));
      expect(await shownOrder()).toEqual(order);
      await reloadToOutagePage(window);
      await restoreServiceFromOutagePage();
      await new CanopyAppDriver(window).selectWorktree(worktreeId);
      await expect.poll(shownOrder).toEqual(order);
      await expect(
        window.getByTestId(`panel-tab-panel-chat-${order.at(-1)}`),
      ).toHaveAttribute('aria-selected', 'true');
      for (const { chatId, text } of chats) {
        await expectChatShownWithDraft(window, worktreeId, chatId, text);
        await expectChatSavedOnce(window, target, chatId);
      }
      expect(await shownOrder()).toEqual(order);
      await expect(async () => {
        expect(
          (await readSavedChats(window, target))
            .map(({ id }) => id)
            .filter((id) => order.includes(id)),
        ).toEqual(order);
      }).toPass({ timeout: 15_000 });
      await reloadWindow(window);
      for (const { chatId, text } of chats) {
        await expectChatShownWithDraft(window, worktreeId, chatId, text);
        await expectChatSavedOnce(window, target, chatId);
      }
    });
  });

  async function withSendWatch(electronApp, run) {
    const observer = await observeInvokeChannel(
      electronApp,
      'chat:send-message',
      { captureRequest: true },
    );
    try {
      await run(
        async () =>
          (await observer.readCalls()).filter(({ request }) =>
            request.includes(OUTAGE_DRAFT),
          ).length,
      );
    } finally {
      await observer.restore();
    }
  }

  async function expectMessageOnce(window, target, chatId, countSends) {
    const countCopies = async () =>
      (await countSavedPrompts(window, target, chatId)) +
      ((await chatComposer(window, chatId).textContent()).includes(OUTAGE_DRAFT)
        ? 1
        : 0);
    await expect.poll(countSends, { timeout: 30_000 }).toBe(1);
    await expect(async () => {
      expect(await countCopies()).toBe(1);
    }).toPass({ timeout: 30_000 });
    await reloadWindow(window);
    await new CanopyAppDriver(window).selectWorktree(target.worktreeId);
    await window.getByTestId(`panel-tab-panel-chat-${chatId}`).click();
    await expect(chatComposer(window, chatId)).toBeEditable();
    await expect(async () => {
      expect(await countCopies()).toBe(1);
    }).toPass({ timeout: 30_000 });
    expect(await countSends()).toBe(1);
  }

  async function expectSendWaiting(window, chatId) {
    await sendFromChat(window, chatId);
    await expect(chatComposer(window, chatId)).not.toContainText(OUTAGE_DRAFT);
    await expectReturnedTextKept(window, chatId);
  }

  async function sendWhileListIsRead({ electronApp, window, target }) {
    const { worktreeId } = target;
    const held = await holdRequests(electronApp, 'chat:get-state');
    const chatId = await openChatDuringOutage(window, worktreeId);
    await expectDraftKept(window, chatId);
    await expect.poll(() => held.count(worktreeId)).toBeGreaterThan(0);
    await expectSendWaiting(window, chatId);
    return { chatId, held };
  }

  test('Send pressed while the service is down keeps the text over a reload and never sends it twice', async () => {
    await withServiceDown(async (app) => {
      const { electronApp, window, target, restoreServiceFromOutagePage } = app;
      const { worktreeId } = target;
      await withSendWatch(electronApp, async (countSends) => {
        const chatId = await openChatDuringOutage(window, worktreeId);
        await expectDraftKept(window, chatId);
        await sendFromChat(window, chatId);
        await expectReturnedTextKept(window, chatId);
        await expect(chatComposer(window, chatId)).toHaveText(OUTAGE_DRAFT);

        await reloadToOutagePage(window);
        await expectReturnedTextKept(window, chatId);
        await restoreServiceFromOutagePage();
        await expectChatShownWithDraft(window, worktreeId, chatId);
        await expectChatSavedOnce(window, target, chatId);
        await expect(chatComposer(window, chatId)).toHaveText(OUTAGE_DRAFT);
        expect(await countSends()).toBe(0);

        await sendFromChat(window, chatId);
        await expectMessageOnce(window, target, chatId, countSends);
      });
    });
  });

  test('a reload while Send waits for the chat list gives the text back', async () => {
    await withServiceDown(async (app) => {
      const { electronApp, window, target } = app;
      await withSendWatch(electronApp, async (countSends) => {
        const { chatId, held } = await sendWhileListIsRead(app);
        await reloadToOutagePage(window);
        await held.release();
        await app.restoreServiceFromOutagePage();
        await expectChatShownWithDraft(window, target.worktreeId, chatId);
        await expectChatSavedOnce(window, target, chatId);
        expect(await countSends()).toBe(0);
        await sendFromChat(window, chatId);
        await expectMessageOnce(window, target, chatId, countSends);
      });
    });
  });

  test('a reload while Send waits for its chat to be created gives the text back', async () => {
    await withServiceDown(async (app) => {
      const { electronApp, window, target, restoreService } = app;
      const { worktreeId } = target;
      await withSendWatch(electronApp, async (countSends) => {
        const chatId = await openChatDuringOutage(window, worktreeId);
        await expectDraftKept(window, chatId);
        const held = await holdRequests(electronApp, 'chat:command');
        await restoreService();
        await expect
          .poll(() => held.count(worktreeId), { timeout: 30_000 })
          .toBeGreaterThan(0);
        await expectSendWaiting(window, chatId);
        await window.reload();
        await held.release();
        await expectRecoveryShell(window);
        await expectChatShownWithDraft(window, worktreeId, chatId);
        await expectChatSavedOnce(window, target, chatId);
        expect(await countSends()).toBe(0);
        await sendFromChat(window, chatId);
        await expectMessageOnce(window, target, chatId, countSends);
      });
    });
  });

  test('a Send that waited for the chat list goes out once and does not come back as a draft', async () => {
    await withServiceDown(async (app) => {
      const { electronApp, window, target } = app;
      await withSendWatch(electronApp, async (countSends) => {
        const { chatId, held } = await sendWhileListIsRead(app);
        await app.restoreService();
        await held.waitForChatList(target.worktreeId);
        await held.release();
        await expect(async () => {
          expect(
            (await readSavedChats(window, target)).map(({ id }) => id),
          ).toContain(chatId);
        }).toPass({ timeout: 30_000 });
        await expect(async () => {
          expect(await countSavedPrompts(window, target, chatId)).toBe(1);
        }).toPass({ timeout: 30_000 });
        await expect.poll(() => readReturnedTexts(window, chatId)).toEqual([]);
        await expectMessageOnce(window, target, chatId, countSends);
        await expect(chatComposer(window, chatId)).not.toContainText(
          OUTAGE_DRAFT,
        );
      });
    });
  });

  test('the chat that replaces the last closed one during an outage keeps its text over a reload', async () => {
    await withServiceDown(async (app) => {
      const { window, target, restoreServiceFromOutagePage } = app;
      const { worktreeId } = target;
      const closedId = await openChatDuringOutage(window, worktreeId, null);
      const shown = await openChatIds(window);
      expect(shown).toEqual([closedId]);
      await window.getByTestId(`panel-tab-panel-chat-${closedId}`).hover();
      await window
        .getByTestId(`panel-tab-close-panel-chat-${closedId}`)
        .click();
      await expect
        .poll(async () => {
          const ids = await openChatIds(window);
          return ids.length === 1 && ids[0] !== closedId;
        })
        .toBe(true);
      const [chatId] = await openChatIds(window);
      await chatComposer(window, chatId).fill(OUTAGE_DRAFT);
      await expectDraftKept(window, chatId);
      await expect(window.getByText(KEPT_NOTICE)).toBeVisible();

      await reloadToOutagePage(window);
      await expectDraftKept(window, chatId);
      await restoreServiceFromOutagePage();
      await expectChatShownWithDraft(window, worktreeId, chatId);
      expect(await openChatIds(window)).not.toContain(closedId);
      await expectChatSavedOnce(window, target, chatId);
      expect(
        (await readSavedChats(window, target)).map(({ id }) => id),
      ).not.toContain(closedId);
    });
  });

  async function openNewWorktree(window) {
    const rows = window.locator(
      '[data-testid="worktree-row"][data-worktree-id]',
    );
    const worktreeIds = () =>
      rows.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('data-worktree-id')),
      );
    const before = new Set(await worktreeIds());
    await window
      .getByTestId(`sidebar-project-header-${RECOVERY_PROJECT_ID}`)
      .hover();
    await window
      .getByTestId('app-sidebar')
      .getByRole('button', { name: 'Create worktree for Recovery proof' })
      .click();
    const added = async () =>
      (await worktreeIds()).filter((id) => !before.has(id));
    await expect.poll(added, { timeout: 60_000 }).toHaveLength(1);
    const [worktreeId] = await added();
    await new CanopyAppDriver(window).selectWorktree(worktreeId);
    await expect
      .poll(async () => (await openChatIds(window)).length, {
        timeout: 30_000,
      })
      .toBe(1);
    const [chatId] = await openChatIds(window);
    return { worktreeId, chatId };
  }

  test('the first chat of a new worktree keeps its text over a reload before it is saved', async () => {
    await withServiceUp(async ({ electronApp, window, target }) => {
      const unblock = await blockChatReadsAndCommands(electronApp);
      const { worktreeId, chatId } = await openNewWorktree(window);
      const notice = window.getByTestId('chat-state-refresh-error');
      await expect
        .soft(notice)
        .toContainText('Your draft is still in this window.');
      await expect(chatComposer(window, chatId)).toBeEditable();
      await chatComposer(window, chatId).fill(OUTAGE_DRAFT);
      await expectDraftKept(window, chatId);
      await expect(notice).toContainText(KEPT_NOTICE);

      await reloadWindow(window);
      await expectChatShownWithDraft(window, worktreeId, chatId);
      await unblock();
      await window.getByTestId('chat-state-refresh-retry').click();
      await expectChatSavedOnce(window, { ...target, worktreeId }, chatId);
      await expect(chatComposer(window, chatId)).toHaveText(OUTAGE_DRAFT);
    });
  });

  test('a reload while the first message of a new worktree waits gives the chat and its text back', async () => {
    await withServiceUp(async ({ electronApp, window, target }) => {
      await withSendWatch(electronApp, async (countSends) => {
        const held = await holdRequests(electronApp, 'chat:get-state');
        const { worktreeId, chatId } = await openNewWorktree(window);
        const created = { ...target, worktreeId };
        await expect(chatComposer(window, chatId)).toBeEditable();
        await chatComposer(window, chatId).fill(OUTAGE_DRAFT);
        await expectDraftKept(window, chatId);
        await expect.poll(() => held.count(worktreeId)).toBeGreaterThan(0);
        await expectSendWaiting(window, chatId);

        await window.reload();
        await held.release();
        await expectRecoveryShell(window);
        await expectChatShownWithDraft(window, worktreeId, chatId);
        await expectChatSavedOnce(window, created, chatId);
        expect(await openChatIds(window)).toEqual([chatId]);
        await expect(chatComposer(window, chatId)).toHaveText(OUTAGE_DRAFT);
        expect(await countSends()).toBe(0);

        await sendFromChat(window, chatId);
        await expectMessageOnce(window, created, chatId, countSends);
      });
    });
  });

  test('a damaged record of an unsaved chat is left in place and logged once without its content', async () => {
    await withServiceUp(async ({ window, target }) => {
      const damaged = {
        [`${UNSAVED_CHAT_PREFIX}damaged-1`]: '{"surface":"main","SECRET-ONE',
        [`${UNSAVED_CHAT_PREFIX}damaged-2`]: '{"chat":{"title":"SECRET-TWO"}}',
      };
      const errors = [];
      window.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      await window.evaluate((records) => {
        for (const [key, value] of Object.entries(records))
          localStorage.setItem(key, value);
      }, damaged);
      await reloadWindow(window);
      await new CanopyAppDriver(window).selectWorktree(target.worktreeId);
      await expect
        .poll(async () => (await openChatIds(window)).length)
        .toBeGreaterThan(0);
      expect(
        await window.evaluate(
          (keys) =>
            Object.fromEntries(
              keys.map((key) => [key, localStorage.getItem(key)]),
            ),
          Object.keys(damaged),
        ),
      ).toEqual(damaged);
      await expect
        .poll(
          () =>
            errors.filter((text) =>
              text.includes('An unsaved chat record could not be read'),
            ).length,
        )
        .toBe(2);
      expect(errors.join('\n')).not.toContain('SECRET');
    });
  });

  test('degraded startup offers Restart app and refuses Files reads', async () => {
    await exerciseRecovery(true);
  });

  test('a security policy that kills the daemon at launch says so and gives IT its details', async () => {
    test.setTimeout(150_000);
    test.skip(process.platform !== 'darwin', 'macOS launch classification');
    test.skip(
      process.env.CANOPY_E2E_DAEMON_FILES_DRY_RUN === '1',
      'Intentional daemon outage cannot run in the zero-fallback Files dry-run lane',
    );
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const owner = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cn8-')));
    const runtimeRoot = path.join(owner, 'app');
    const userDataDir = path.join(owner, 'data');
    const supervision = createSupervisionServices(process.platform);
    let bridge;
    let launched;
    let killer;
    try {
      bridge = stageRecoveryRuntime({
        repoRoot,
        runtimeRoot,
        userDataDir,
        sourceSha,
      });
      seedRecoveryProject({ owner, userDataDir });
      expect(bridge.remove('packaged daemon')).toBe('removed');
      killer = bridge.executable;
      mkdirSync(path.dirname(killer), { recursive: true });
      writeFileSync(killer, '#!/bin/sh\nkill -KILL $$\n', { mode: 0o755 });
      launched = await launchCanopy({ rootPath: runtimeRoot, userDataDir });
      const window = await launched.electronApp.firstWindow();
      await expect
        .poll(
          () => window.evaluate(() => window.api.backgroundService.getStatus()),
          { timeout: 60_000 },
        )
        .toMatchObject({
          state: 'unavailable',
          reason: 'security_policy_blocked',
          handoff: 'security_policy_blocked',
          recovery: 'restart_app',
          securityPolicyLikely: true,
          launch: { refusal: 'exited_before_ready', signal: 'SIGKILL' },
        });
      const notice = window.getByTestId('git-gate-error');
      const { securityTools } = await window.evaluate(() =>
        window.api.backgroundService.getStatus(),
      );
      await expect(notice).toContainText(
        securityTools === undefined
          ? "most likely your computer's security policy"
          : 'Blocked by a security policy',
      );
      await expect(notice).toContainText(/ask your IT team to allow the app/i);
      await expect(
        notice.getByRole('button', { name: 'Copy details for IT' }),
      ).toBeVisible();
      const details = await window.evaluate(() =>
        window.api.backgroundService.getItDetails(),
      );
      expect(details).toContain(`Background service path: ${killer}`);
      expect(details).toContain('SIGKILL before it was ready');
    } finally {
      if (killer) rmSync(killer, { force: true });
      await cleanUpRecoveryFixture({
        launched,
        userDataDir,
        supervision,
        bridge,
        owner,
      });
    }
  });
});
