import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';
import { ENV_PROBE_CANARY_NAMES } from './fixtures/env-probe-names.mjs';
import { checkHostReceipt } from './fixtures/env-probe-facts.mjs';

async function getWindowViewportSize(window) {
  return window.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
}

test('launches the built Electron shell', async ({}, testInfo) => {
  const { require: tsRequire } = await import('tsx/cjs/api');
  const gates = tsRequire(
    '../../src/main/lib/w5-recovery-gates.ts',
    import.meta.url,
  );
  const { isW5DaemonFlipCompiled } = tsRequire(
    '../../src/main/lib/w5-flip-gate.ts',
    import.meta.url,
  );
  expect(gates.isW5RecoveryEntryEnabled()).toBe(true);
  expect(isW5DaemonFlipCompiled()).toBe(true);
  expect(gates.isW5RecoveryAvailable()).toBe(true);
  // Linux dictation checks capture through Chromium's fake devices, so the
  // permission handler decides, not whether this machine has a camera.
  const { electronApp, userDataDir, productMainEntryPath } = await launchCanopy(
    process.platform === 'linux'
      ? { electronArgs: ['--use-fake-device-for-media-stream'] }
      : undefined,
  );
  const secureDir = `${userDataDir}-secure`;
  mkdirSync(secureDir, { recursive: true });

  try {
    const isPackaged = await electronApp.evaluate(({ app }) => app.isPackaged);
    expect(isPackaged).toBe(false);
    const mainWindowVisible = await electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some((candidate) => candidate.isVisible()),
    );
    expect(mainWindowVisible).toBe(false);

    if (process.platform === 'linux') {
      const evidence = await electronApp.evaluate(({ app, safeStorage }) => {
        const available = safeStorage.isEncryptionAvailable();
        const synthetic = 'canopy-linux-synthetic-smoke';
        return {
          schemaVersion: 1,
          electron: process.versions.electron,
          platform: process.platform,
          architecture: process.arch,
          uid: process.getuid(),
          euid: process.geteuid(),
          gid: process.getgid(),
          home: process.env.HOME,
          config: process.env.XDG_CONFIG_HOME,
          data: process.env.XDG_DATA_HOME,
          cache: process.env.XDG_CACHE_HOME,
          state: process.env.XDG_STATE_HOME,
          runtime: process.env.XDG_RUNTIME_DIR,
          sessionRoot: process.env.CANOPY_LINUX_UI_SESSION_ROOT,
          profile: app.commandLine.getSwitchValue('user-data-dir'),
          display: process.env.DISPLAY,
          hasSessionBus: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS),
          passwordStore: app.commandLine.getSwitchValue('password-store'),
          noSandbox: app.commandLine.hasSwitch('no-sandbox'),
          backend: safeStorage.getSelectedStorageBackend(),
          available,
          roundTrip:
            available &&
            safeStorage.decryptString(safeStorage.encryptString(synthetic)) ===
              synthetic,
        };
      });
      await testInfo.attach('linux-launch.json', {
        body: JSON.stringify(evidence, null, 2),
        contentType: 'application/json',
      });
      expect(evidence.platform).toBe('linux');
      if (process.env.CANOPY_LINUX_UI_HARNESS_ACCEPTANCE === '1')
        expect(evidence.architecture).toBe('x64');
      expect(evidence.uid).toBeGreaterThan(0);
      expect(evidence.euid).toBeGreaterThan(0);
      for (const [key, directory] of Object.entries({
        home: 'home',
        config: 'config',
        data: 'data',
        cache: 'cache',
        state: 'state',
        runtime: 'runtime',
      }))
        expect(evidence[key]).toBe(path.join(evidence.sessionRoot, directory));
      expect(evidence.profile).toBe(path.join(userDataDir, 'electron-profile'));
      expect(evidence.display).toMatch(/^:/);
      expect(evidence.hasSessionBus).toBe(true);
      expect(evidence.passwordStore).toBe('gnome-libsecret');
      expect(evidence.noSandbox).toBe(false);
      expect(evidence.backend).toBe('gnome_libsecret');
      expect(evidence.available).toBe(true);
      expect(evidence.roundTrip).toBe(true);
    }

    const window = await electronApp.firstWindow();
    // Electron 45 can expose the window before its first commit (blank URL).
    await expect
      .poll(() => window.url(), { timeout: 30_000 })
      .not.toMatch(/^(about:blank)?$/);
    await window.waitForLoadState('domcontentloaded');
    await expect
      .poll(() => getWindowViewportSize(window))
      .toEqual({
        width: 1400,
        height: 900,
      });
    await expect(window.getByTestId('app-sidebar')).toBeVisible();
    if (process.platform === 'darwin') {
      // macOS dictation runs voice mode's speech engine on the managed
      // speech model, through the real preload and main voice path. This
      // run's data dir has no model: support says to download it (the mic
      // then downloads it), and a take can't start without one.
      const dictation = await window.evaluate(async () => {
        const voice = window.api.voice;
        const support = await voice.recheckSupported();
        let start = 'started';
        try {
          await voice.start({ sessionId: 'macos-dictation-e2e' });
        } catch (error) {
          start = error instanceof Error ? error.message : String(error);
        }
        const model = await voice.speechModel.status();
        return { support, start, model: model.state };
      });
      expect(dictation.support).toEqual({
        supported: false,
        reason: 'Download the speech model to use dictation.',
        code: 'model-missing',
      });
      expect(dictation.start).toContain('Download the speech model');
      expect(dictation.model).toBe('notInstalled');
    }
    if (process.platform === 'linux') {
      // Linux dictation (CAN-7232) through the real preload and main voice
      // path (voice:reset-support, which probes like voice:is-supported,
      // voice:get-microphone-access,
      // voice:request-system-access, voice:start, voice:push-audio and
      // voice:stop), with a fake helper that speaks the helper protocol. The
      // speech model rows (CAN-7231) report this host's model state.
      const fakeHelper = path.resolve(
        import.meta.dirname,
        'fixtures/dictation/fake-linux-helper.sh',
      );
      await electronApp.evaluate((_electron, helper) => {
        globalThis.__restoreDictateExecutable = process.env.DICTATE_EXECUTABLE;
        process.env.DICTATE_EXECUTABLE = helper;
      }, fakeHelper);
      // A verified speech model in this run's data dir: sparse files at the
      // manifest's sizes and the marker the store writes after its check.
      const { DEFAULT_SPEECH_MODEL, LEGACY_LINUX_DICTATION_MODELS } = tsRequire(
        '../../../../packages/core-runtime/src/dictation/manifest.ts',
        import.meta.url,
      );
      const speechModel = LEGACY_LINUX_DICTATION_MODELS[0];
      const modelDir = path.join(
        userDataDir,
        'dictation',
        'models',
        speechModel.id,
      );
      mkdirSync(modelDir, { recursive: true });
      for (const file of speechModel.files) {
        const target = path.join(modelDir, path.posix.basename(file.path));
        writeFileSync(target, '');
        truncateSync(target, file.sizeBytes);
      }
      writeFileSync(
        path.join(modelDir, '.verified.json'),
        JSON.stringify({
          id: speechModel.id,
          files: speechModel.files.map(({ path: file, sizeBytes, sha256 }) => ({
            path: file,
            sizeBytes,
            sha256,
          })),
          verifiedAt: new Date().toISOString(),
        }),
      );
      try {
        const dictation = await window.evaluate(async () => {
          const voice = window.api.voice;
          const support = await voice.recheckSupported();
          const microphone = await voice.getMicrophoneAccess();
          const access = await voice.requestSystemAccess();
          const model = await voice.speechModel.status();
          const events = [];
          const stopped = new Promise((resolve) => {
            const unsubscribe = voice.onEvent((event) => {
              events.push(event);
              if (event.type === 'stopped' || event.type === 'error') {
                unsubscribe();
                resolve();
              }
            });
          });
          const sessionId = 'linux-dictation-e2e';
          await voice.start({ sessionId });
          await voice.pushAudio({ sessionId, pcm: new ArrayBuffer(3200) });
          await voice.stop({ sessionId });
          await stopped;
          // Audio-only capture reaches the permission handler and is not
          // refused for permission; video stays denied.
          const capture = async (constraints) => {
            try {
              const stream =
                await navigator.mediaDevices.getUserMedia(constraints);
              for (const track of stream.getTracks()) track.stop();
              return 'granted';
            } catch (error) {
              return error instanceof Error ? error.name : 'error';
            }
          };
          return {
            support,
            microphone,
            access,
            model: {
              state: model.state,
              model: model.model?.id ?? null,
              extraFilesStored: model.extraFilesStored,
            },
            events: events.map(({ type, text }) => ({ type, text })),
            audio: await capture({ audio: true }),
            video: await capture({ video: true }),
          };
        });
        expect(dictation.support).toEqual({ supported: true });
        expect(dictation.microphone).toBe('granted');
        expect(dictation.access).toEqual({ microphone: 'granted' });
        expect(dictation.model).toEqual({
          state: 'notInstalled',
          model: DEFAULT_SPEECH_MODEL.id,
          extraFilesStored: true,
        });
        expect(dictation.events.map((event) => event.type)).toEqual([
          'interim',
          'final',
          'stopped',
        ]);
        // 3,200 bytes of PCM reached the helper's stdin, and the helper was
        // pointed at the verified model.
        expect(dictation.events[1].text).toContain('3200 bytes');
        expect(dictation.events[1].text).toContain(
          `--model-dir ${modelDir} --model-arch ${speechModel.architecture}`,
        );
        expect(dictation.audio).toBe('granted');
        expect(dictation.video).toBe('NotAllowedError');
      } finally {
        // Restore DICTATE_EXECUTABLE in the process where it was set.
        const restoreDictateExecutable = () => {
          const original = globalThis.__restoreDictateExecutable;
          if (original === undefined) delete process.env.DICTATE_EXECUTABLE;
          else process.env.DICTATE_EXECUTABLE = original;
          delete globalThis.__restoreDictateExecutable;
        };
        await electronApp.evaluate(restoreDictateExecutable);
      }
    }
    // Exercise w5-recovery:status and w5-recovery:prepare through the real
    // preload/main boundary. A healthy daemon-owned root has nothing to recover:
    // preparation must not quiesce the app or persist restart intent.
    const recovery = await window.evaluate(async () => ({
      status: await window.api.w5Recovery.getStatus(),
      prepared: await window.api.w5Recovery.prepare(),
    }));
    const hiddenRecovery = { state: 'hidden', canRecover: false, entries: [] };
    expect(recovery).toEqual({
      status: hiddenRecovery,
      prepared: hiddenRecovery,
    });
    // getCanopyDataDir projects the harness-owned CANOPY_DATA_DIR here.
    expect(
      existsSync(path.join(userDataDir, 'runtime/w5-recovery-request.json')),
    ).toBe(false);
    // Main/B2 startup has called startCloudProjectBinding. Signed out,
    // cloud-projects:find-link and cloud-projects:link fail closed through
    // the real preload/main boundary without a Cloud request, and an invalid
    // workspace ID is refused before the binding reaches its transport.
    // Patch globalThis.fetch in BOTH shell (`electronApp.evaluate`) and B2
    // (`b2Evaluate`, where cloud-projects IPC handlers run — CAN-9874), and
    // prove each patch counts matching URLs with an aborted canary fetch
    // before asserting 0 requests in both processes.
    const installAndVerifyCloudProjectFetchProbe = async () => {
      if (!globalThis.__cloudProjectFetchPatchInstalled) {
        const original = globalThis.fetch;
        const requests = [];
        globalThis.fetch = (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes('/api/v1/projects')) requests.push(url);
          return original(input, init);
        };
        globalThis.__cloudProjectRequests = requests;
        globalThis.__cloudProjectFetchPatchInstalled = true;
        globalThis.__restoreCloudProjectFetch = () => {
          globalThis.fetch = original;
          delete globalThis.__cloudProjectRequests;
          delete globalThis.__cloudProjectFetchPatchInstalled;
          delete globalThis.__restoreCloudProjectFetch;
        };
      }
      const canaryUrl = 'https://canary.invalid/api/v1/projects/canary';
      const requests = globalThis.__cloudProjectRequests;
      const before = requests.length;
      try {
        await globalThis.fetch(canaryUrl, {
          signal: AbortSignal.abort(),
        });
      } catch {
        // Expected AbortError — proves the wrapper intercepted and counted
        // the request without touching the network.
      }
      let observed = 0;
      for (let i = requests.length - 1; i >= before; i -= 1) {
        if (requests[i] === canaryUrl) {
          requests.splice(i, 1);
          observed += 1;
        }
      }
      return observed;
    };
    const restoreCloudProjectFetchProbe = () => {
      globalThis.__restoreCloudProjectFetch?.();
    };
    const readCloudProjectRequests = () =>
      globalThis.__cloudProjectRequests?.length ?? -1;
    const shellCloudProjectRequests = () =>
      electronApp.evaluate(readCloudProjectRequests);
    try {
      expect(
        await electronApp.evaluate(installAndVerifyCloudProjectFetchProbe),
        'Shell cloud-projects fetch probe must count a canary request.',
      ).toBe(1);
      const invalid = await window.evaluate(() =>
        window.api.cloudProjects.findLink('../workspace').then(
          () => 'resolved',
          () => 'rejected',
        ),
      );
      expect(invalid).toBe('rejected');
      expect(await shellCloudProjectRequests()).toBe(0);
      const signedOut = await window.evaluate(async () => ({
        found: await window.api.cloudProjects.findLink('workspace-1'),
        linked: await window.api.cloudProjects.link({
          workspaceId: 'workspace-1',
          target: { kind: 'new' },
        }),
      }));
      expect(signedOut).toEqual({
        found: { status: 'unavailable', reason: 'signed-out' },
        linked: { ok: false, code: 'unavailable' },
      });
      expect(await shellCloudProjectRequests()).toBe(0);
      // Main startup has also called startCloudProjectSetupSweep. Signed out,
      // cloud-projects:setup-catalog, cloud-projects:setup-options and
      // cloud-projects:start-setup answer unavailable without a Cloud request
      // and nothing arrives on cloud-projects:setup-progress; an invalid
      // project ID is refused at the handler.
      const setup = await window.evaluate(
        async ({ projectId, destinationRoot }) => {
          const pushed = [];
          const stop = window.api.cloudProjects.onSetupProgress((progress) =>
            pushed.push(progress),
          );
          try {
            return {
              invalid: await window.api.cloudProjects
                .setupOptions('../project')
                .then(
                  () => 'resolved',
                  () => 'rejected',
                ),
              catalog: await window.api.cloudProjects.setupCatalog(),
              options: await window.api.cloudProjects.setupOptions(projectId),
              started: await window.api.cloudProjects.startSetup({
                projectId,
                repositoryIds: [projectId],
                destinationRoot,
              }),
              pushed: pushed.length,
            };
          } finally {
            stop();
          }
        },
        {
          projectId: '00000000-0000-4000-8000-000000000001',
          destinationRoot: userDataDir,
        },
      );
      expect(setup).toEqual({
        invalid: 'rejected',
        catalog: { status: 'unavailable', reason: 'signed-out' },
        options: { status: 'unavailable', reason: 'unavailable' },
        started: { ok: false, code: 'unavailable' },
        pushed: 0,
      });
      expect(await shellCloudProjectRequests()).toBe(0);
    } finally {
      await electronApp.evaluate(restoreCloudProjectFetchProbe);
    }
    // A fresh launch (no lastActiveContext MRU, no legacy last-selected
    // worktree) lands on the standalone Home page — the chat-centric surface
    // that replaced the old welcome empty state.
    const homePage = window.getByTestId('page-home');
    await expect(homePage).toBeVisible();
    // The window drags from the shell's title-bar strip on macOS, Home's own
    // strip on Windows, and the native frame on Linux. Home starts 46px down,
    // so on macOS its own strip would only cover the top notification corner
    // (CAN-5711), and the corner stays no-drag for the Windows strip.
    const homeDragRegion = homePage.getByTestId('home-titlebar-drag-region');
    const shellDragRegion = window.getByTestId('app-main-titlebar-drag-region');
    if (process.platform === 'win32') {
      await expect(homeDragRegion).toBeVisible();
      await expect(homeDragRegion).toHaveCSS('-webkit-app-region', 'drag');
    } else {
      await expect(homeDragRegion).toHaveCount(0);
    }
    if (process.platform === 'darwin') {
      await expect(shellDragRegion).toBeVisible();
      await expect(shellDragRegion).toHaveCSS('-webkit-app-region', 'drag');
    } else {
      await expect(shellDragRegion).toHaveCount(0);
    }
    await expect(window.getByTestId('in-app-notification-corner')).toHaveCSS(
      '-webkit-app-region',
      'no-drag',
    );
    // Scope to page-home: the always-mounted (hidden) MainPage hosts a
    // second embedded HomeSurface.
    await expect(homePage.getByTestId('home-composer')).toBeVisible();
    // The heading is picked at random from a 50-phrase pool per mount
    // (see homeHeadings.ts) — assert the stable testid + non-empty text
    // rather than a specific phrase. Scope to page-home: the always-mounted
    // (hidden) MainPage hosts a second embedded HomeSurface heading.
    const heading = homePage.getByTestId('home-heading');
    await expect(heading).toBeVisible();
    await expect(heading).not.toHaveText('');
    // Main startup has called startMemorySync. Signed out, no account
    // carries memory-sync-v1, so no engine made a replica. The memory merge
    // runner's Worker entry, built beside main, merges disjoint edits in
    // Electron's runtime and answers a malformed request with a too_costly
    // conflict.
    expect(existsSync(path.join(userDataDir, 'memory-replicas'))).toBe(false);
    const memoryMerges = await electronApp.evaluate(
      async (_electron, workerPath) => {
        const { Worker } = process.getBuiltinModule('node:worker_threads');
        const merge = (workerData) =>
          new Promise((resolve, reject) => {
            const worker = new Worker(workerPath, { workerData });
            worker.once('message', resolve);
            worker.once('error', reject);
          });
        return {
          merged: await merge({
            base: 'a\nb\nc\n',
            ours: 'A\nb\nc\n',
            theirs: 'a\nb\nC\n',
          }),
          refused: await merge({ base: null, ours: 1, theirs: '' }),
        };
      },
      path.join(
        path.dirname(productMainEntryPath),
        'memory-sync-merge-worker.js',
      ),
    );
    expect(memoryMerges).toEqual({
      merged: { merge: { kind: 'merged', content: 'A\nb\nC\n' } },
      refused: { merge: { kind: 'conflict', reason: 'too_costly' } },
    });
    // The Memory settings read memory-sync:get-state; signed out it answers
    // signed_out with no project memory, and memory-sync:preview-merge and
    // memory-sync:set-project-memory refuse with no engine.
    const signedOutMemorySync = {
      availability: 'signed_out',
      connection: null,
      settings: null,
      user: null,
      projects: [],
      deviceLabel: null,
    };
    const memorySync = await window.evaluate(async () => ({
      state: await window.api.getMemorySyncState(),
      preview: await window.api.previewMemorySyncMerge(),
      project: await window.api.setMemorySyncProjectMemory({
        workspaceId: 'workspace-never-bound',
        keepOnThisComputer: true,
      }),
    }));
    expect(memorySync).toEqual({
      state: signedOutMemorySync,
      preview: { ok: false, code: 'not_running' },
      project: { ok: false, code: 'off', state: signedOutMemorySync },
    });
    // Hidden BrowserWindows still render and support visual evidence.
    await window.screenshot({ path: testInfo.outputPath('app-launch.png') });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
  expect(existsSync(userDataDir)).toBe(false);
  expect(existsSync(secureDir)).toBe(false);
});

// Names a launch must never pass to the app or to anything it starts
// (ENV_PROBE_CANARY_NAMES, shared with the probe). The test sets each one on
// its own environment first, so a launch that copies the test process
// environment fails here. The values are canaries, not credentials.
const ENV_PROBE_CANARY = 'env-probe-canary-not-a-credential';

/** Checks one probe record's facts; every message names a fact, no value. */
function expectIsolatedEnvironment(facts, where) {
  // A receipt that inspected fewer names proves nothing: require the full
  // fixed list before the absence checks.
  expect(facts.inspectedNames, `${where}: inspected names`).toEqual([
    ...ENV_PROBE_CANARY_NAMES,
  ]);
  // The OAuth case first: a fake CLAUDE_CODE_OAUTH_TOKEN set in the test
  // process must not reach this process.
  expect(
    facts.presentNames.includes('CLAUDE_CODE_OAUTH_TOKEN'),
    `${where}: fake CLAUDE_CODE_OAUTH_TOKEN present`,
  ).toBe(false);
  expect(facts.presentNames, `${where}: inherited names`).toEqual([]);
  expect(facts.claudeConfigState, `${where}: CLAUDE_CONFIG_DIR`).toBe('inside');
  if (process.platform === 'linux') {
    // Linux keeps the harness session's HOME (docs/ui-automation.md).
    expect(facts.homeIsSession, `${where}: session HOME`).toBe(true);
    return;
  }
  expect(facts.homeState, `${where}: HOME`).toBe('inside');
  if (process.platform === 'darwin') {
    expect(facts.xdgConfigState, `${where}: XDG_CONFIG_HOME`).toBe('inside');
    expect(facts.securityStubFirst, `${where}: security stub`).toBe(true);
  }
  if (process.platform === 'win32') {
    expect(facts.userProfileState, `${where}: USERPROFILE`).toBe('inside');
    expect(facts.appDataState, `${where}: APPDATA`).toBe('inside');
    expect(facts.localAppDataState, `${where}: LOCALAPPDATA`).toBe('inside');
  }
}

test('a fake CLAUDE_CODE_OAUTH_TOKEN and every other inherited credential stay out of the app, its utility fork and its Claude CLI, which get an isolated home', async () => {
  test.setTimeout(180_000);
  const probe = path.join(
    import.meta.dirname,
    'fixtures',
    'env-probe-claude.mjs',
  );
  // A config root outside the run root that a launch must not keep.
  const outside = path.join(os.tmpdir(), 'env-probe-outside-run-root');
  const canaries = {
    ...Object.fromEntries(
      ENV_PROBE_CANARY_NAMES.map((name) => [name, ENV_PROBE_CANARY]),
    ),
    CLAUDE_CONFIG_DIR: outside,
    ...(process.platform === 'darwin' ? { XDG_CONFIG_HOME: outside } : {}),
  };
  const saved = Object.keys(canaries).map((name) => [name, process.env[name]]);
  let launched;
  try {
    Object.assign(process.env, canaries);
    // The launcher owns the run root, so a failed launch gets its own
    // failure cleanup and keeps its original error.
    launched = await launchCanopy({
      seedDemoWorkspaces: true,
      demoWorkspaceApps: ['ts-pnpm-vite'],
      env: {
        CLAUDE_CODE_EXECUTABLE: probe,
        ...(process.platform === 'linux'
          ? { CANOPY_E2E_ENV_PROBE_SESSION_HOME: process.env.HOME }
          : {}),
      },
    });
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  const { electronApp, demoSeed, userDataDir } = launched;
  // The probe writes here: CANOPY_DATA_DIR, the run root.
  const root = path.resolve(userDataDir);
  const record = path.join(userDataDir, 'env-probe.ndjson');
  try {
    // 1. The app: main's own environment.
    const app = await electronApp.evaluate(
      (_electron, input) => {
        const path = process.getBuiltinModule('node:path');
        const fs = process.getBuiltinModule('node:fs');
        const env = process.env;
        const inside = (value) => {
          if (typeof value !== 'string' || value.length === 0) return false;
          const relative = path.relative(input.root, path.resolve(value));
          return (
            relative.length > 0 &&
            !relative.startsWith('..') &&
            !path.isAbsolute(relative)
          );
        };
        const firstSecurity = (env.PATH ?? '')
          .split(path.delimiter)
          .filter((directory) => directory.length > 0)
          .map((directory) => path.join(directory, 'security'))
          .find((candidate) => {
            try {
              fs.accessSync(candidate, fs.constants.X_OK);
              return true;
            } catch {
              return false;
            }
          });
        const state = (value) =>
          typeof value !== 'string' || value.length === 0
            ? 'unset'
            : inside(value)
              ? 'inside'
              : 'outside';
        return {
          environReadable: true,
          homeState: state(env.HOME),
          claudeConfigState: state(env.CLAUDE_CONFIG_DIR),
          xdgConfigState: state(env.XDG_CONFIG_HOME),
          userProfileState: state(env.USERPROFILE),
          appDataState: state(env.APPDATA),
          localAppDataState: state(env.LOCALAPPDATA),
          homeIsSession:
            input.sessionHome !== undefined && env.HOME === input.sessionHome,
          securityStubFirst: inside(firstSecurity),
          inspectedNames: [...input.names],
          presentNames: input.names.filter((name) => env[name] !== undefined),
        };
      },
      {
        root,
        names: ENV_PROBE_CANARY_NAMES,
        sessionHome:
          process.platform === 'linux' ? process.env.HOME : undefined,
      },
    );
    expectIsolatedEnvironment(app, 'app');

    // 2. A utility fork with no `env` option, as the execution host starts
    // the Claude process host: it inherits main's environment.
    const forkExit = await electronApp.evaluate(
      ({ utilityProcess }, probePath) =>
        new Promise((resolve) => {
          const child = utilityProcess.fork(probePath, [], {
            serviceName: 'env-probe',
            stdio: 'ignore',
          });
          child.once('exit', resolve);
        }),
      probe,
    );
    expect(forkExit).toBe(0);

    // 3. The daemon starts the discovery CLI. The probe also checks its
    // parent against the published daemon and reads its environment.
    const window = await electronApp.firstWindow();
    await window.waitForFunction(
      () => typeof window.api?.discoverWorktreeEnv === 'function',
    );
    const workspaceId = demoSeed.workspaces[0].id;
    const worktree = seededWorktreeIdentity(
      userDataDir,
      workspaceId,
      'demo-main',
    );
    await window.evaluate(
      (request) => window.api.discoverWorktreeEnv(request),
      {
        projectId: workspaceId,
        worktreeId: worktree.id,
        providerType: 'claude',
      },
    );
    const readRecords = () =>
      existsSync(record)
        ? readFileSync(record, 'utf8')
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line))
        : [];
    await expect
      .poll(
        () =>
          readRecords().filter((entry) => entry.role === 'claude-child').length,
        { timeout: 60_000 },
      )
      .toBeGreaterThan(0);
    const records = readRecords();
    const forks = records.filter((entry) => entry.role === 'utility-fork');
    const children = records.filter((entry) => entry.role === 'claude-child');
    expect(forks).toHaveLength(1);
    expectIsolatedEnvironment(forks[0].self, 'utility fork');
    for (const child of children) {
      expectIsolatedEnvironment(child.self, 'claude child');
      // Named limit (docs/ui-automation.md): on Windows the host process is
      // not inspected; reading another process's environment needs native
      // code the probe does not have.
      if (process.platform === 'win32') continue;
      // The real discovery host, read from the CLI's parent.
      const host = child.parent;
      expect(host, 'claude child: parent readable').not.toBeNull();
      expect(host.isCoreDaemon, 'parent: core daemon').toBe(true);
      // macOS must read the host (fails closed). Linux: a readable block gets
      // the strong checks; an unreadable one is named limit 5 and must be
      // asserted explicitly (Chromium keeps the process title in that block).
      if (checkHostReceipt(host, process.platform) === 'linux-limit') {
        expect(host.environReadable, 'Claude process host: readable').toBe(
          false,
        );
        test.info().annotations.push({
          type: 'named limit 5',
          description:
            'Linux: the Claude process host environment is not readable from outside; covered by the utility-fork receipt.',
        });
        continue;
      }
      expectIsolatedEnvironment(host, 'Claude process host');
    }
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
  expect(existsSync(userDataDir)).toBe(false);
});

test('can skip applying the default viewport size', async () => {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-electron-viewport-'),
  );
  writeFileSync(
    path.join(userDataDir, 'preferences.json'),
    JSON.stringify(
      {
        version: 1,
        preferences: {
          onboardingCompleted: ['v1'],
          windowBounds: { x: 100, y: 100, width: 900, height: 600 },
          windowMaximized: false,
          windowFullScreen: false,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  const { electronApp } = await launchCanopy({
    userDataDir,
    viewportSize: null,
  });

  try {
    const window = await electronApp.firstWindow();
    // Electron 45 can expose the window before its first commit (blank URL).
    await expect
      .poll(() => window.url(), { timeout: 30_000 })
      .not.toMatch(/^(about:blank)?$/);
    await window.waitForLoadState('domcontentloaded');
    await expect
      .poll(() => getWindowViewportSize(window))
      .not.toEqual({
        width: 1400,
        height: 900,
      });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('rejects invalid viewport size options', async () => {
  await expect(launchCanopy({ viewportSize: {} })).rejects.toThrow(
    'viewportSize must be null or an object with positive integer width and height',
  );
  await expect(
    launchCanopy({ viewportSize: { width: '100%', height: 900 } }),
  ).rejects.toThrow(
    'viewportSize must be null or an object with positive integer width and height',
  );
  await expect(launchCanopy({ viewportSize: false })).rejects.toThrow(
    'viewportSize must be null or an object with positive integer width and height',
  );
});

/**
 * Every control in the worktree top bar's window-drag strip takes the
 * pointer (CAN-10561): on macOS a control without `-webkit-app-region:
 * no-drag` inside a drag region drags the window instead of clicking, which
 * left Share dead. A synthetic click doesn't reproduce that hit test, so the
 * test reads each control's region the way Chromium resolves it. The strip
 * runs pins, presence and Share, Open in, Launch, then the menus, and Share
 * opens its dialog by pointer and by keyboard.
 */
test('the worktree top bar takes clicks through its drag strip, Share included', async () => {
  const { seedDemoWorkspaces } = await import('./demoWorkspaces.mjs');
  const { CanopyAppDriver } = await import('./canopyApp.mjs');
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-top-bar-'));
  const seed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  const workspace = seed.workspaces[0];
  const configPath = path.join(
    userDataDir,
    'workspaces',
    workspace.id,
    'workspace.json',
  );
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.scripts = { ...config.scripts, launch: { command: 'echo launch' } };
  writeFileSync(configPath, JSON.stringify(config));
  const { electronApp } = await launchCanopy({
    userDataDir,
    env: {
      CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
        'canopy-live-share': true,
      }),
    },
  });
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    // Main's owner service answered here: four people are here now, by
    // their registered names (CAN-10562), one from outside the
    // organization; a fifth is still a pending invite.
    const avatar =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await electronApp.evaluate(({ BrowserWindow, ipcMain }, avatar) => {
      const people = [
        ['sergii', 'Sergii Iurevych', true],
        ['priya', 'Priya Patel', false],
        ['sam', 'Sam Lee', false],
        ['lee', 'Lee Park', false],
      ].map(([name, display, external], index) => ({
        viewerId: `00000000-0000-4000-8000-00000000000${index + 1}`,
        email: `${name}@example.com`,
        name: display,
        ...(name === 'priya' && { image: avatar }),
        external,
        addedAt: '2026-12-18T00:00:00.000Z',
        invited: false,
        viewing: true,
      }));
      people.push({
        viewerId: '00000000-0000-4000-8000-000000000005',
        email: 'nobody@example.com',
        addedAt: '2026-12-18T00:00:00.000Z',
        invited: true,
        viewing: false,
      });
      ipcMain.removeHandler('live-share:owner');
      ipcMain.handle('live-share:owner', (_event, request) =>
        request?.type === 'viewing' || request?.type === 'state'
          ? {
              ok: true,
              state: {
                canShare: true,
                shareId: '11111111-1111-4111-8111-111111111111',
                people,
                maxViewers: 10,
              },
            }
          : request?.type === 'titles'
            ? { ok: true, updated: 0 }
            : { ok: false, reason: 'unavailable' },
      );
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send('live-share:event', {
          type: 'ownerPresenceChanged',
        });
    }, avatar);
    await app.openMainPage();
    await app.selectWorktree('demo-main');

    const bar = window.getByTestId('worktree-top-bar');
    const share = bar.getByTestId('live-share-header-button');
    await expect(share).toBeVisible({ timeout: 30_000 });
    await expect(
      share.getByTestId('live-share-header-viewing'),
    ).toHaveAttribute('data-count', '4');
    const launch = bar.getByTestId('worktree-top-launch');
    await expect(launch).toBeVisible();

    // No control in a drag region is left without its own no-drag.
    const dragged = await bar.evaluate((root) => {
      const region = (node) => {
        const style = getComputedStyle(node);
        return (
          style.getPropertyValue('-webkit-app-region') ||
          style.getPropertyValue('app-region')
        );
      };
      const controls = root.querySelectorAll(
        'button, a[href], [role="button"], input, select, textarea',
      );
      const offenders = [];
      for (const control of controls) {
        if (control.getClientRects().length === 0) continue;
        for (let node = control; node && root.contains(node); ) {
          const value = region(node);
          if (value === 'no-drag') break;
          if (value === 'drag') {
            offenders.push(
              control.getAttribute('data-testid') ??
                control.getAttribute('aria-label') ??
                control.outerHTML.slice(0, 80),
            );
            break;
          }
          node = node.parentElement;
        }
      }
      return offenders;
    });
    expect(dragged).toEqual([]);

    // Secondary actions first, Launch last, then the menus.
    const order = await bar.evaluate((root) => {
      const at = (selector) => root.querySelector(selector);
      const before = (a, b) =>
        a !== null &&
        b !== null &&
        Boolean(
          a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
      const share = at('[data-testid="live-share-header-button"]');
      const open = at('[data-testid="worktree-open-trigger"]');
      const launch = at('[data-testid="worktree-top-launch"]');
      const menu = at('[data-testid^="workspace-layout-"]');
      return {
        shareBeforeOpen: before(share, open),
        openBeforeLaunch: before(open, launch),
        launchBeforeMenus: before(launch, menu),
      };
    });
    expect(order).toEqual({
      shareBeforeOpen: true,
      openBeforeLaunch: true,
      launchBeforeMenus: true,
    });

    // Share opens its dialog, by pointer and by keyboard.
    const dialog = window.getByTestId('live-share-dialog');
    await share.click();
    await expect(dialog).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await share.focus();
    await window.keyboard.press('Enter');
    await expect(dialog).toBeVisible();

    // The dialog names people as they registered (CAN-10562): a member by
    // name and avatar, someone outside by name, email and External, and a
    // pending invite by the email alone.
    const person = (index) =>
      dialog.getByTestId(
        `live-share-person-00000000-0000-4000-8000-00000000000${index}`,
      );
    await expect(person(2)).toContainText('Priya Patel');
    await expect(person(2)).not.toContainText('priya@example.com');
    await expect(person(2).locator('img')).toHaveAttribute('src', avatar);
    await expect(person(2).getByTestId('live-share-external')).toHaveCount(0);
    await expect(person(1)).toContainText('Sergii Iurevych');
    await expect(person(1)).toContainText('sergii@example.com');
    await expect(person(1).getByTestId('live-share-external')).toHaveText(
      'External',
    );
    // No avatar: initials from the name, never the email.
    await expect(person(1)).toContainText('SI');
    await expect(person(5)).toContainText('nobody@example.com');
    await expect(person(5)).toContainText('Invited');
    await expect(person(5).getByTestId('live-share-external')).toHaveCount(0);
    await window.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // The Share control's presence list names the same people.
    await share.hover();
    const presence = window.getByTestId('live-share-presence-list');
    // The sentence is the control's accessible name now; the card lists
    // each person.
    await expect(share).toContainText(
      'Sergii Iurevych, Priya Patel and 2 others are here',
    );
    await expect(presence).toContainText('Here now');
    for (const name of [
      'Sergii Iurevych',
      'Priya Patel',
      'Sam Lee',
      'Lee Park',
    ])
      await expect(presence).toContainText(name);
    await expect(presence.getByTestId('live-share-external')).toHaveCount(1);

    // The owner hears who joins and leaves (CAN-10740), wherever they are
    // in the app: main's notice becomes a toast in the chat's own words.
    const notice = (joined, left) =>
      electronApp.evaluate(
        ({ BrowserWindow }, payload) => {
          for (const window of BrowserWindow.getAllWindows())
            window.webContents.send('live-share:event', {
              type: 'ownerPresenceNotice',
              ...payload,
            });
        },
        { projectId: workspace.id, entryId: 'demo-main', joined, left },
      );
    const sergii = {
      viewerId: '00000000-0000-4000-8000-000000000001',
      email: 'sergii@example.com',
      name: 'Sergii Iurevych',
    };
    const toasts = window.getByTestId('toast-stack-host');
    await notice([sergii], []);
    await expect(toasts).toContainText('Sergii Iurevych joined');
    await notice([], [sergii]);
    await expect(toasts).toContainText('Sergii Iurevych left');
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

/**
 * A viewer notices what's new in "Shared with you" (CAN-10740): a share
 * with activity since they last had it open shows the unread dot, as an
 * owned entry does, and a new invite shows it until opened. While the person
 * has hidden the section in Customize sidebar, More carries the dot, so a new
 * invite is never out of sight. The owner's computer is faked behind
 * `live-share:viewer` in main; the host golden covers the wire.
 */
test('a shared entry with something new shows the unread dot, and More shows it while Shared with you is hidden', async () => {
  const { installFakeViewerHost, LIVE_SHARE_TEST_GRANT } =
    await import('./fixtures/live-share-viewer-host.mjs');
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-news-'));
  const { electronApp } = await launchCanopy({ userDataDir });
  try {
    const window = await electronApp.firstWindow();
    const { CanopyAppDriver } = await import('./canopyApp.mjs');
    await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
    await installFakeViewerHost(electronApp, { row: { unread: true } });
    const sendRow = (fields) =>
      electronApp.evaluate(
        (_electron, fields) => globalThis.__canopyLiveShareTest.sendRow(fields),
        fields,
      );
    const row = window.getByTestId(
      `live-share-shared-row-${LIVE_SHARE_TEST_GRANT}`,
    );
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(
      row.getByTestId('live-share-shared-row-unread'),
    ).toHaveAttribute('aria-label', 'Unread');
    const more = window.getByTestId('sidebar-more');
    // Shown section: the row says it, More doesn't.
    await expect(window.getByTestId('sidebar-more-attention')).toHaveCount(0);

    // Hide the section in Customize sidebar.
    await more.click();
    await window.getByTestId('sidebar-more-item-customize').click();
    await window.getByTestId('customize-sidebar-section-shared-shown').click();
    await window.getByTestId('customize-sidebar-save').click();
    await expect(row).toHaveCount(0);
    const dot = window.getByTestId('sidebar-more-attention');
    await expect(dot).toHaveAttribute('aria-label', 'New in Shared with you');

    // Nothing new: the dot goes. A new invite brings it back.
    await sendRow({});
    await expect(dot).toHaveCount(0);
    await sendRow({ invited: true });
    await expect(dot).toBeVisible();

    // Shown again, the invite's row carries the dot and More doesn't.
    await more.click();
    await window.getByTestId('sidebar-more-item-customize').click();
    await window.getByTestId('customize-sidebar-section-shared-shown').click();
    await window.getByTestId('customize-sidebar-save').click();
    await expect(row.getByTestId('live-share-shared-row-new')).toHaveAttribute(
      'aria-label',
      'New',
    );
    await expect(dot).toHaveCount(0);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

/**
 * The owner's computer sends viewers only the groups on its screen
 * (CAN-10739): in the second trial a file the owner had open for another
 * chat, folded away on the owner's screen, showed as a third column for the
 * viewer. A file opened beside the chat is sent; a new chat folds that
 * file's group and the next layout sends only the chat's; going back to the
 * first chat brings the file back. Main's owner channel is faked to record
 * what the owner's window publishes.
 */
test("the owner's computer sends viewers only the groups on its screen", async () => {
  const { seedDemoWorkspaces } = await import('./demoWorkspaces.mjs');
  const { CanopyAppDriver } = await import('./canopyApp.mjs');
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'cnp-ol-'));
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  const { electronApp } = await launchCanopy({
    userDataDir,
    env: {
      CANOPY_E2E_CLIENT_FEATURE_FLAGS: JSON.stringify({
        'canopy-live-share': true,
      }),
    },
  });
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    // Sergii views the share; main records each layout the window sends.
    await electronApp.evaluate(({ ipcMain }) => {
      const state = { entry: null, layouts: [] };
      globalThis.__canopyOwnerLayoutTest = state;
      ipcMain.removeHandler('live-share:owner');
      ipcMain.handle('live-share:owner', (_event, request) => {
        switch (request?.type) {
          case 'viewing':
          case 'state':
            if (request.entry) state.entry = request.entry;
            return {
              ok: true,
              state: {
                canShare: true,
                shareId: '11111111-1111-4111-8111-111111111111',
                people: [
                  {
                    viewerId: '00000000-0000-4000-8000-000000000001',
                    email: 'sergii@example.com',
                    name: 'Sergii Iurevych',
                    external: false,
                    addedAt: '2026-12-21T00:00:00.000Z',
                    invited: false,
                    viewing: true,
                  },
                ],
                maxViewers: 10,
              },
            };
          case 'titles':
            return { ok: true, updated: 0 };
          case 'layoutWanted':
            return { ok: true, entries: state.entry ? [state.entry] : [] };
          case 'layout':
            state.layouts.push(request.layout);
            return { ok: true, published: true };
          default:
            return { ok: false, reason: 'unavailable' };
        }
      });
    });
    await app.openMainPage();
    await app.selectWorktree('demo-main');
    await expect(
      window
        .getByTestId('worktree-top-bar')
        .getByTestId('live-share-header-button'),
    ).toBeVisible({ timeout: 30_000 });
    const state = () =>
      electronApp.evaluate(() => globalThis.__canopyOwnerLayoutTest);
    await expect.poll(async () => (await state()).entry).not.toBeNull();
    await electronApp.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send('live-share:event', {
          type: 'ownerPresenceChanged',
        });
    });
    // The groups the latest layout sends tabs for, each as its tabs' kinds.
    const shownGroups = async () => {
      const layout = (await state()).layouts.at(-1);
      if (!layout) return null;
      const groups = [];
      const walk = (node) => {
        if (node.type === 'branch') node.children.forEach(walk);
        else if (node.tabs.length > 0)
          groups.push(node.tabs.map((tab) => tab.kind));
      };
      walk(layout.root);
      return groups;
    };
    await expect.poll(shownGroups, { timeout: 15_000 }).toEqual([['chat']]);

    // The owner opens a file beside the chat: viewers get both.
    const { entry, layouts } = await state();
    const chatTabId = layouts[0].root.children[0].tabs[0].chatId;
    const opened = await window.evaluate(
      (request) => window.__canopyPanelTestApi.showFiles(request),
      {
        intent: 'user',
        files: [{ path: 'README.md' }],
        target: { projectId: entry.projectId, worktreeId: entry.entryId },
        origin: {
          projectId: entry.projectId,
          worktreeId: entry.entryId,
          chatTabId,
        },
      },
    );
    expect(opened.opened).toBe(1);
    await expect.poll(shownGroups).toEqual([['chat'], ['file']]);

    // A new chat: the file belongs to the first, so its group folds away on
    // the owner's screen, and viewers get only the chats.
    await window.keyboard.press('ControlOrMeta+t');
    await expect.poll(shownGroups).toEqual([['chat', 'chat']]);

    // Back to the first chat: its file shows again, for viewers too.
    await window.getByTestId(`panel-tab-panel-chat-${chatTabId}`).click();
    await expect.poll(shownGroups).toEqual([['chat', 'chat'], ['file']]);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

/**
 * A live share viewer follows the owner (CAN-10565): the share opens on the
 * real panel grid in the owner's layout, each layout the owner's computer
 * sends replaces it, and a file with unsaved edits shows the saved file
 * with the owner's notice. Resizing keeps following; selecting a tab stops
 * it, tells the owner, and shows "Follow Aaron", which brings the owner's
 * latest layout back. The viewer sees what the owner sees (CAN-10739): file
 * tabs with their type's icon, the file's path from its root, and the
 * owner's sidebar context row; the follow control says "Following Aaron"
 * and offers "Stop following". The owner's computer is faked behind
 * `live-share:viewer` in main; the wire is the host golden's.
 */
test('a live share viewer follows the owner, breaks away by changing the layout, and follows again', async () => {
  const { installFakeViewerHost } =
    await import('./fixtures/live-share-viewer-host.mjs');
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-follow-'));
  const { electronApp } = await launchCanopy({ userDataDir });
  try {
    const window = await electronApp.firstWindow();
    const { CanopyAppDriver } = await import('./canopyApp.mjs');
    await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
    await installFakeViewerHost(electronApp, {
      serves: ['layout', 'context'],
    });
    const leaf = (groupId, tabs, activeTabId, size) => ({
      type: 'leaf',
      groupId,
      tabs,
      activeTabId,
      size,
    });
    const chat = { tabId: 't-chat', kind: 'chat', chatId: 'chat-1' };
    const file = (tabId, relativePath, dirty = false) => ({
      tabId,
      kind: 'file',
      fileRootId: 'project',
      relativePath,
      dirty,
    });
    const layout = (revision, files, activeTabId) => ({
      revision,
      orientation: 1,
      activeGroupId: 'g-chat',
      maximizedGroupId: null,
      context: {
        pullRequest: {
          label: 'PR #15268',
          state: 'open',
          checkStatus: 'passing',
          ciStatus: 'passing',
        },
        diff: { insertions: 42, deletions: 7 },
      },
      root: {
        type: 'branch',
        size: 900,
        children: [
          leaf('g-chat', [chat], 't-chat', 700),
          leaf('g-files', files, activeTabId, 700),
        ],
      },
    });
    const sendLayout = (value) =>
      electronApp.evaluate(
        (_electron, value) =>
          globalThis.__canopyLiveShareTest.sendLayout(value),
        value,
      );
    const follows = () =>
      electronApp.evaluate(
        () => globalThis.__canopyLiveShareTest.state.follows,
      );
    await sendLayout(
      layout(1, [file('t-retry', 'src/retry.ts', true)], 't-retry'),
    );

    await window
      .getByTestId('live-share-shared-row-22222222-2222-4222-8222-222222222222')
      .click();
    const grid = window.getByTestId('live-share-follow-grid');
    await expect(grid).toHaveAttribute('data-following', 'true', {
      timeout: 30_000,
    });
    await expect(window.getByTestId('panel-tab-t-chat')).toBeVisible();
    await expect(window.getByTestId('panel-tab-t-retry')).toBeVisible();
    await expect(window.getByTestId('live-share-file-unsaved')).toContainText(
      'Aaron has unsaved changes',
    );
    await expect.poll(follows).toEqual([true]);
    // The owner's file tab and path: the type's icon, and the root it lives
    // under before its folders.
    await expect(
      window.getByTestId('panel-tab-t-retry').locator('[data-file-type-icon]'),
    ).toHaveCount(1);
    await expect(window.getByTestId('live-share-file-path')).toHaveAttribute(
      'aria-label',
      'tarsier / src / retry.ts',
    );
    // The owner's sidebar context row: the PR and the lines changed.
    const contextRow = window.getByTestId('live-share-context-row');
    await expect(contextRow).toContainText('PR #15268');
    await expect(contextRow).toContainText('+42');
    // Following says so, and offers to stop.
    await expect(window.getByTestId('live-share-following')).toHaveText(
      'Following Aaron',
    );
    await expect(
      window.getByRole('button', { name: 'Stop following' }),
    ).toBeVisible();

    // Resizing the panes keeps following.
    const sash = grid.locator('.canopy-sash').first();
    const box = await sash.boundingBox();
    if (box === null) throw new Error('No sash between the groups.');
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await window.mouse.down();
    await window.mouse.move(
      box.x + box.width / 2 - 120,
      box.y + box.height / 2,
      {
        steps: 6,
      },
    );
    await window.mouse.up();
    await expect(grid).toHaveAttribute('data-following', 'true');

    // The owner closes the file and opens two others: the viewer follows.
    await sendLayout(
      layout(
        2,
        [file('t-notes', 'notes.md'), file('t-readme', 'README.md')],
        't-notes',
      ),
    );
    await expect(window.getByTestId('panel-tab-t-retry')).toHaveCount(0);
    await expect(window.getByTestId('panel-tab-t-notes')).toHaveAttribute(
      'data-active',
      'true',
    );

    // Selecting another tab is the viewer's own change: following stops.
    await window.getByTestId('panel-tab-t-readme').click();
    await expect(grid).toHaveAttribute('data-following', 'false');
    const pill = window.getByTestId('live-share-follow-pill');
    await expect(pill).toHaveText('Follow Aaron');
    await expect.poll(follows).toEqual([true, false]);
    // The owner's next layout waits.
    await sendLayout(layout(3, [file('t-retry', 'src/retry.ts')], 't-retry'));
    await expect(window.getByTestId('panel-tab-t-readme')).toHaveAttribute(
      'data-active',
      'true',
    );
    await expect(window.getByTestId('panel-tab-t-retry')).toHaveCount(0);

    // Not following: no state to report, and the button offers to follow.
    await expect(window.getByTestId('live-share-following')).toHaveText('');

    // Follow Aaron: the owner's latest layout, and following again.
    await pill.click();
    await expect(grid).toHaveAttribute('data-following', 'true');
    await expect(window.getByTestId('panel-tab-t-retry')).toBeVisible();
    await expect(window.getByTestId('panel-tab-t-readme')).toHaveCount(0);
    await expect(pill).toHaveCount(0);
    await expect.poll(follows).toEqual([true, false, true]);

    // Stop following: the viewer keeps the view and tells the owner.
    const stop = window.getByRole('button', { name: 'Stop following' });
    await stop.focus();
    await stop.click();
    await expect(grid).toHaveAttribute('data-following', 'false');
    await expect(pill).toHaveText('Follow Aaron');
    // The same button: keyboard focus stays on it.
    await expect(pill).toBeFocused();
    await expect.poll(follows).toEqual([true, false, true, false]);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});
