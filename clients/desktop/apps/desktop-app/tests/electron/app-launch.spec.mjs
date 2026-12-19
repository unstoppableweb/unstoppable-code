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

    // 3. The Claude CLI that SDK discovery starts through the real Claude
    // process host. The probe stands in for the CLI and also reads its
    // parent, the host's utility process, where the platform allows it.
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
      // The real Claude process host: read from the CLI's parent.
      const host = child.parent;
      expect(host, 'claude child: parent readable').not.toBeNull();
      expect(host.isUtilityProcess, 'parent: utility process').toBe(true);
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
