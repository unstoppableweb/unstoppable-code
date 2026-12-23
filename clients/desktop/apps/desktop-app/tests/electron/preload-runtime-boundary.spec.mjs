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
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  closeCanopy,
  launchCanopy,
  removeTestDataDir,
} from './launchCanopy.mjs';
import { initRepo, seedSingleRepoProject } from './parity/w5-fixtures.mjs';
import { seedWorktreeChat } from './seeders/index.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';

const UNSUPPORTED_VM_WARNING =
  "The vm module of Node.js is unsupported in Electron's renderer process";

const INVOKE_OBSERVER_REGISTRY_KEY =
  'canopy.e2e.preloadRuntimeBoundary.invokeObservers.v1';

let nextInvokeObserverId = 1;

/**
 * Observes every call and settled outcome on an IPC invoke channel in the
 * Electron main process without replacing or suppressing the real handler.
 *
 * Wraps the registered `ipcMain._invokeHandlers` entry in place. Always call
 * `restore()` in a `finally` block.
 */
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
        } catch {
          // Preserve the original install failure.
        }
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

/** User messages carrying `prompt` across every Cowork task's chats. */
async function countSentPrompts(window, prompt) {
  return window.evaluate(async (prompt) => {
    const { entries } = await window.api.workEntries.list({
      projectId: 'cowork-default',
    });
    let count = 0;
    for (const entry of entries) {
      const state = await window.api.chat.getState({
        projectId: 'cowork-default',
        worktreeId: entry.id,
      });
      for (const tab of state.tabsFile.tabs)
        for (const message of tab.messages)
          if (
            message.role === 'user' &&
            JSON.stringify(message).includes(prompt)
          )
            count += 1;
    }
    return count;
  }, prompt);
}

/** Queued rows across every Cowork task's chats. */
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
    // Drag feedback is a one-way shell request, even on hosts without haptics.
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

    // The model-gateway:load-credential wire contract keeps both call forms.
    // Existing callers omit the endpoint; configured, disabled gateways qualify
    // it so their staged key can be read without reusing another destination's.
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
      // Only key status crosses into the window, never the key (CAN-10596):
      // apiKey is a presence marker, '' or 'present'.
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
    // Signed out, the device AI gateway's local-model-gateway:read,
    // local-model-gateway:update and local-model-gateway:connect contract
    // crosses the real preload and main, with its
    // local-model-gateway:changed push (api.localModelGateway.onChanged) and
    // the api.localModelGateway.onMigrationConflict subscription. Its key reads
    // through model-gateway:load-credential with the device gateway id. The
    // sign-in choice (local-model-gateway:migration-choice-read and
    // local-model-gateway:migration-choose) has nothing to decide signed out
    // and refuses an unknown decision.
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
    // "Use on this computer" (CAN-7644): model-gateway-device-use:read and
    // :set cross the real preload and main, with the
    // model-gateway-device-use:changed push (api.modelGatewayDeviceUse.onChanged).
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
    // Feedback diagnostics must cross the real preload/main boundary without
    // exposing a host path or rebuilding an archive between preview and read.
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
  /**
   * CAN-8969: a quit never waits long on a background service that has stopped
   * answering or has gone.
   *
   * Safety: only the daemon this test's own app launched, on this test's own
   * fresh data root, is ever signalled. Its PID is read from that data root's
   * descriptor and must be a descendant of this launch's supervised process
   * tree, or the test fails without signalling anything. A stopped daemon is
   * resumed and ended in `finally` only while its PID still has the start time
   * recorded before the first signal; a killed one gets no further signal.
   * Nothing is signalled by name.
   */

  test.skip(
    process.platform !== 'darwin',
    'The daemon-held operation ledger is macOS only.',
  );

  /** The quit stages that write the operation ledger on every quit. */
  const LEDGER_STAGES = ['pipeline-recovery', 'delegation', 'chat-recovery'];
  /** Runs only while startup recovery is still going. */
  const STARTUP_RECOVERY_STAGE = 'startup-recovery';
  /** How much longer than a bound the harness waits before forcing the close. */
  const FORCED_CLOSE_SLACK_MS = 10_000;
  /** REMOTE_OPERATION_QUIT_BUDGET_MS plus 2 s of slack, per stage. */
  const LEDGER_STAGE_WITHIN_MS = 7_000;
  /** With the daemon stopped, the whole quit still ends within this. */
  const STOPPED_QUIT_WITHIN_MS = 90_000;
  /** With the daemon gone, the whole quit ends within this. */
  const GONE_QUIT_WITHIN_MS = 15_000;

  /** The daemon serving `userDataDir`, from its own descriptor. */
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

  /**
   * `pid`'s start time, the identity a reused PID can't share, when `pid`
   * descends from `rootPid` by its parent chain; otherwise undefined.
   */
  async function ownStartTime(pid, rootPid) {
    const { listPosixProcessStates } = await import('./launchCanopy.mjs');
    const rows = await listPosixProcessStates();
    const parents = new Map(rows.map((row) => [row.pid, row.parentPid]));
    for (let at = pid, hops = 0; at > 1 && hops < 64; hops += 1)
      if (at === rootPid) return rows.find((row) => row.pid === pid)?.startTime;
      else at = parents.get(at) ?? 0;
    return undefined;
  }

  /** Whether `pid` is still the process that started at `startTime`. */
  async function isSameProcess(pid, startTime) {
    const { listPosixProcessStates } = await import('./launchCanopy.mjs');
    const row = (await listPosixProcessStates()).find(
      (each) => each.pid === pid,
    );
    return row !== undefined && row.startTime === startTime;
  }

  /** main.log's [shutdown] records, each one log entry of possibly many lines. */
  function shutdownRecords(userDataDir) {
    const log = readFileSync(
      path.join(userDataDir, 'logs', 'main.log'),
      'utf8',
    );
    return log
      .split(/\n(?=\[\d{4}-\d{2}-\d{2} )/)
      .filter((entry) => entry.includes('[shutdown]'));
  }

  /**
   * Each [shutdown] stage's last reported status and elapsed ms. main.log
   * writes each event as an inspected object across several lines, not JSON.
   */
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

  /** The stages main.log last reported as stalled, in the order they started. */
  function stalledStages(stages) {
    return [...stages]
      .filter(([, seen]) => seen.status === 'stalled')
      .map(([stage]) => stage);
  }

  /** On a failure, keeps the quit's [shutdown] records with the test's report. */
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
    // The job log keeps the whole text; the report shows only its start.
    process.stdout.write(`main.log [shutdown] records:\n${body}\n`);
  }

  /**
   * Launches the app on a fresh data root, signals only its own daemon with
   * `signal`, quits, and returns how long Electron took to exit, in ms. The
   * harness forces the close only `FORCED_CLOSE_SLACK_MS` past `withinMs`, so a
   * forced close always reads as a quit past its bound.
   */
  async function quitWithDaemon(signal, withinMs) {
    const { seedDemoWorkspaces } = await import('./demoWorkspaces.mjs');
    const userDataDir = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-quit-bound-'),
    );
    seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    let electronApp;
    /** The stopped daemon to resume and end in `finally`, by its identity. */
    let stopped;
    try {
      const launched = await launchCanopy({
        userDataDir,
        // Keep the evidence RPC outside the measured signal-to-exit interval.
        intentionalDaemonFault: `Measure quit immediately after sending ${signal} to the daemon`,
      });
      electronApp = launched.electronApp;
      const window = await electronApp.firstWindow();
      await new CanopyAppDriver(window).waitForShell({ timeout: 60_000 });
      await expect
        .poll(() => daemonPid(userDataDir), { timeout: 60_000 })
        .toBeTruthy();
      const pid = daemonPid(userDataDir);
      // Never a daemon this launch didn't start: fail before any signal.
      const startTime = await ownStartTime(pid, launched.supervisedTreePid);
      expect(startTime).toBeTruthy();

      process.kill(pid, signal);
      // A killed daemon gets nothing more: its PID may be reused.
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
      // Only while the PID is still that daemon: the quit may have reaped it.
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
      // A stage this pull request does not bound can hold the quit before any
      // ledger stage starts (CAN-9472). Then no ledger stage can be measured,
      // and the stage that held the quit must be named.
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
      // Each stage must have ended: one still waiting when the app closed,
      // or never reached, fails.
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

/**
 * IPC target for the seeded recovery worktree. The name stays the storage
 * key; callers address the row by the UUID every reader derives from it.
 */
function recoveryIpcTarget(userDataDir) {
  const { id } = seededWorktreeIdentity(
    userDataDir,
    RECOVERY_PROJECT_ID,
    RECOVERY_WORKTREE_ID,
  );
  return { projectId: RECOVERY_PROJECT_ID, worktreeId: id };
}

/** One project with one worktree, so a Files read reaches the daemon. */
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

/**
 * A private app root with the checkout's e2e build and its own copy of the
 * pinned daemon, so a test can remove or restage only its own executable.
 */
function stageRecoveryRuntime({
  repoRoot,
  runtimeRoot,
  userDataDir,
  sourceSha,
}) {
  mkdirSync(userDataDir, { mode: 0o700 });
  mkdirSync(path.join(runtimeRoot, '.cache'), { recursive: true });
  const outDir = process.env.CANOPY_E2E_OUT_DIR ?? 'out-e2e';
  // A symlink makes Electron load the checkout's real renderer URL,
  // which correctly fails the launcher's private-root window identity.
  cpSync(path.join(repoRoot, outDir), path.join(runtimeRoot, outDir), {
    recursive: true,
  });
  // The kept Home draft starts a real turn after recovery. Its tools resolve
  // from the private runtime's bin directory, including on Linux without a PATH fallback.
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
  // A private copy lets this test remove only its own executable, never a
  // shared build. Verification pins the complete artifact to checkout HEAD.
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

/** Closes the app, stops only this fixture's daemon, and removes the root. */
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
        // Never signal a PID that no longer belongs to this fixture.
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

  // A latched Files route must refuse the read until the daemon recovers.
  function expectRootsUnavailable(readRoots) {
    return expect(readRoots()).rejects.toThrow(
      /file-tree:roots.*Couldn't read files because the background service is unavailable/,
    );
  }

  // The Git prerequisite cannot be verified during a failed startup
  // handoff. Recovery must be usable before the shell or its toasts mount.
  async function expectStartupRecovery(window) {
    const notice = window.getByTestId('git-gate-error');
    await expect(notice).toBeVisible({ timeout: 30_000 });
    const restart = notice.getByRole('button', {
      name: 'Restart app',
      exact: true,
    });
    await expect(restart).toBeEnabled();
    await expect(restart).toBeInViewport({ ratio: 1 });
    // A shrink-wrapped notice can leave the button visible but clip its label.
    expect(
      await restart.evaluate(
        (button) => button.scrollWidth <= button.clientWidth,
      ),
    ).toBe(true);
    await expect(
      notice.getByRole('button', { name: 'Copy diagnostics' }),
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
    // Allow startup, the lease's 30 s failure-delivery bound, and recovery waits.
    test.setTimeout(150_000);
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
        // Restaging cannot repair the one-shot startup handoff in this process.
        await expectRootsUnavailable(readRoots);
        expect(existsSync(descriptorPath)).toBe(false);
        // The unpackaged app refuses automatic restart through the real IPC.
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
      // Observe the outage transition too, before any read can briefly toast.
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
        // A toast that appears then disappears during an awaited read is still
        // a duplicate failure, even if an end-of-step count would miss it.
        new MutationObserver((mutations) => {
          recordIn(document);
          // Also catch a node inserted and removed before observer delivery.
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
      await window.evaluate(() => {
        window.recoveryInvalidations = [];
        window.api.onWorktreesFileChanged((event) => {
          if ('scope' in event && event.scope === 'all')
            window.recoveryInvalidations.push(event);
        });
      });
      // A pre-launch outage degrades W5 and intentionally refuses respawn.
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
      // The same outage, still latched: every outage field (state, reason,
      // retry, recovery, handoff, launch facts, tracking loss, backup warning)
      // stays exactly as first seen. `settingsHeld` is advisory and appears
      // once a later step mounts the preferences consumer (CAN-8237), and
      // `sequence` counts every such change, so neither is compared to the
      // snapshot; the status must only never go stale.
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
        // Exercise the renderer's real subscriber, not just an IPC rejection
        // caught inside page.evaluate where it could never raise a toast.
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
        // projects:load resolves with a stale disk projection during an outage.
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

      await test.step('a new chat opens while the service is down without a duplicate crash toast', async () => {
        // Keep the recovery fixture's original consumer set until it latches.
        // Selecting a worktree mounts additional daemon consumers.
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
        await expect
          .poll(() =>
            window.evaluate(
              async ({ target, chatId }) => {
                const state = await window.api.chat.getState(target);
                return state.tabsFile.tabs.some((tab) => tab.id === chatId);
              },
              { target, chatId },
            ),
          )
          .toBe(true);
        const createdPanel = window.locator(
          `[data-testid="panel-content-chat"][data-panel-id="panel-chat-${chatId}"]`,
        );
        await expect(createdPanel).toBeVisible();
        await expect(createdPanel.getByRole('textbox').first()).toBeEditable();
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
      });

      let homeRetry;
      await test.step('Home creates a canonical task while the service is down', async () => {
        let createObserver;
        let sendObserver;
        const restoreErrors = [];
        try {
          // Observe the real write; never replace or suppress a failed write.
          createObserver = await observeInvokeChannel(
            launched.electronApp,
            'work-entries:create',
          );
          // Observe the real send; never replace or suppress its outcome.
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
          // CAN-6986: no background service admits the turn, so the send is
          // refused within seconds before anything is saved. Home keeps the
          // draft in its composer, ready to send again, under the background
          // service notice; nothing is sent and nothing is queued.
          const mainLogPath = path.join(userDataDir, 'logs/main.log');
          const readMainLog = () =>
            existsSync(mainLogPath) ? readFileSync(mainLogPath, 'utf8') : '';
          const homeSends = async () =>
            (await sendObserver.readCalls())
              .filter(
                (call) =>
                  typeof call.request === 'string' &&
                  call.request.includes(prompt),
              )
              .map((call) => call.outcome);
          try {
            // The send reached main once and main answered it.
            await expect.poll(homeSends, { timeout: 5_000 }).toMatchObject([
              {
                ok: true,
                result: {
                  refusedSend: { code: 'background_service_unavailable' },
                },
              },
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
            expect(await countSentPrompts(window, prompt)).toBe(0);
            expect(await countQueuedRows(window)).toBe(0);
            // Refused before save: the turn never tried to start.
            const sendLog = readMainLog();
            expect(sendLog).not.toContain('TurnWorkerUnavailableError');
            expect(sendLog).not.toContain(
              "Error occurred in handler for 'chat:send-message'",
            );
            homeRetry = { home, prompt };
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
                homeSends,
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
      // Restoring availability alone cannot bypass the latch or start a daemon.
      await expectRootsUnavailable(readRoots);
      expectSameOutage(
        await window.evaluate(() => window.api.backgroundService.getStatus()),
      );
      // SIGKILL can leave the old descriptor behind; it must not name a new daemon.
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

      // UI -> background-service:retry -> real attach -> worktrees:file-changed
      // {scope: 'all'} -> production preload -> renderer subscriber.
      await window.getByTestId('background-service-notice-retry').click();
      await expect(
        window.getByTestId('background-service-notice'),
      ).toBeHidden();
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
        const { home, prompt } = homeRetry;
        await home.getByTestId('home-send-button').click();
        await expect(
          window.getByTestId('panel-content-chat').getByText(prompt).first(),
        ).toBeVisible();
        await expect.poll(() => countSentPrompts(window, prompt)).toBe(1);
        // A second turn from the refused send would show here.
        await window.waitForTimeout(3_000);
        expect(await countSentPrompts(window, prompt)).toBe(1);
        expect(await countQueuedRows(window)).toBe(0);
      });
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
    // Two launches, each allowing the handoff's failure-delivery bound.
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

      // An earlier run that died holding core.sock: the socket file stays and
      // refuses connections, and its owner has departed.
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
      // The receipt names this socket's inode on another device, and the
      // earlier run started after this boot: no boot evidence authorizes
      // automatic recovery, so only explicit repair can move it.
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
      // The startup handoff's spawn refuses the endpoint before it spawns,
      // then closes its W5 lease. The reason survives that close, and the
      // notice shows before Files is opened (CAN-7061).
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
      // A refused Files read must preserve the endpoint repair reason.
      await expectRootsUnavailable(readRoots);
      expect(
        await window.evaluate(() => window.api.backgroundService.getStatus()),
      ).toMatchObject(repairRefused);
      // The refusal left the earlier run's files exactly where they were.
      expect(existsSync(socketPath)).toBe(true);
      expect(JSON.parse(readFileSync(descriptorPath, 'utf8')).pid).toBe(
        earlier.pid,
      );

      // The staged CLI from the same E2E archive, run as the user would.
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

      // The repair alone cannot reopen this launch's settled handoff.
      expect(
        await window.evaluate(() => window.api.backgroundService.getStatus()),
      ).toMatchObject(repairRefused);

      // main.old.log holds the lines a size rotation moved.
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

      // Restart, as the notice says: the next launch's handoff starts the
      // service over the moved files.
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
      // This launch's handoff did not degrade.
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

  test('degraded startup offers Restart app and refuses Files reads', async () => {
    await exerciseRecovery(true);
  });

  test('a security policy that kills the daemon at launch says so and gives IT its details', async () => {
    test.setTimeout(150_000);
    // Endpoint Security clients end a denied daemon with SIGKILL before it is
    // ready (CAN-10181); the classification is macOS's and Windows's alone.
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
      // Stands in for a security tool that kills the daemon as it starts.
      killer = bridge.executable;
      mkdirSync(path.dirname(killer), { recursive: true });
      writeFileSync(killer, '#!/bin/sh\nkill -KILL $$\n', { mode: 0o755 });
      launched = await launchCanopy({ rootPath: runtimeRoot, userDataDir });
      const window = await launched.electronApp.firstWindow();
      // background-service:status, through the production preload.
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
          // A kill before ready makes a security policy likely, not certain.
          securityPolicyLikely: true,
          launch: { refusal: 'exited_before_ready', signal: 'SIGKILL' },
        });
      const notice = window.getByTestId('git-gate-error');
      const { securityTools } = await window.evaluate(() =>
        window.api.backgroundService.getStatus(),
      );
      // The copy hedges unless this computer's own security tool is named.
      await expect(notice).toContainText(
        securityTools === undefined
          ? "most likely your computer's security policy"
          : 'Blocked by a security policy',
      );
      await expect(notice).toContainText(/ask your IT team to allow the app/i);
      await expect(
        notice.getByRole('button', { name: 'Copy details for IT' }),
      ).toBeVisible();
      // Read over background-service:it-details, local text never part of
      // the status. Main's bounded tool probe (execFile) ran after the block.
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
