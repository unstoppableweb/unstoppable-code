import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { loadBrand } from '../../../../scripts/brand/load-brand.mjs';

const BRAND_SCHEME = loadBrand(
  process.env.CANOPY_BRAND || 'canopy',
).internalName;

async function getWindowViewportSize(window) {
  return window.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
}

function linuxDescendantExecutables(rootPid) {
  const parents = new Map();
  const names = new Map();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const argv0 = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split(
        '\0',
      )[0];
      parents.set(Number(entry), ppid);
      names.set(Number(entry), path.basename(argv0));
    } catch {}
  }
  const descendants = [];
  for (const [pid, name] of names) {
    for (
      let at = parents.get(pid);
      at !== undefined && at > 1;
      at = parents.get(at)
    ) {
      if (at === rootPid) {
        descendants.push(name);
        break;
      }
    }
  }
  return descendants;
}

function seedRetiredDictationModel(userDataDir) {
  const legacyModelId = 'moonshine-medium-streaming-en-quantized_26_11_02';
  const modelDir = path.join(userDataDir, 'dictation', 'models', legacyModelId);
  mkdirSync(modelDir, { recursive: true });
  const legacyFiles = ['encoder.ort', 'decoder_kv.ort'].map((name) => {
    const target = path.join(modelDir, name);
    writeFileSync(target, '');
    truncateSync(target, 1024 * 1024);
    return {
      path: `medium-streaming-en/quantized_26_11_02/${name}`,
      sizeBytes: 1024 * 1024,
      sha256: '0'.repeat(64),
    };
  });
  writeFileSync(
    path.join(modelDir, '.verified.json'),
    JSON.stringify({
      id: legacyModelId,
      files: legacyFiles,
      verifiedAt: new Date().toISOString(),
    }),
  );
  return modelDir;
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
  const { electronApp, userDataDir, productMainEntryPath } = await launchCanopy(
    process.platform === 'linux'
      ? { electronArgs: ['--use-fake-device-for-media-stream'] }
      : undefined,
  );
  const secureDir = `${userDataDir}-secure`;
  mkdirSync(secureDir, { recursive: true });
  const retiredModelDir =
    process.platform === 'linux'
      ? seedRetiredDictationModel(userDataDir)
      : null;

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
    await expect
      .poll(() => window.url(), { timeout: 30_000 })
      .not.toMatch(/^(about:blank)?$/);
    await window.waitForLoadState('domcontentloaded');
    if (retiredModelDir) {
      await window.evaluate(() =>
        window.api.savePreferences({ voiceDictationEnabled: false }),
      );
    }
    await expect
      .poll(() => getWindowViewportSize(window))
      .toEqual({
        width: 1400,
        height: 900,
      });
    await expect(window.getByTestId('app-sidebar')).toBeVisible();
    if (process.platform === 'darwin') {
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
      const { DEFAULT_SPEECH_MODEL } = tsRequire(
        '../../../../packages/core-runtime/src/dictation/manifest.ts',
        import.meta.url,
      );
      const dictation = await window.evaluate(async () => {
        const voice = window.api.voice;
        const support = await voice.recheckSupported();
        const microphone = await voice.getMicrophoneAccess();
        const access = await voice.requestSystemAccess();
        const model = await voice.speechModel.status();
        let start = 'started';
        try {
          await voice.start({ sessionId: 'linux-dictation-e2e' });
        } catch (error) {
          start = error instanceof Error ? error.message : String(error);
        }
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
          start,
          model: {
            state: model.state,
            model: model.model?.id ?? null,
            extraFilesStored: model.extraFilesStored,
          },
          audio: await capture({ audio: true }),
          video: await capture({ video: true }),
        };
      });
      expect(dictation.support).toEqual({
        supported: false,
        reason: 'Download the speech model to use dictation.',
        code: 'model-missing',
      });
      expect(dictation.start).toContain('Download the speech model');
      expect(dictation.microphone).toBe('granted');
      expect(dictation.access).toEqual({ microphone: 'granted' });
      expect(dictation.model).toMatchObject({
        state: 'notInstalled',
        model: DEFAULT_SPEECH_MODEL.id,
      });
      expect(dictation.audio).toBe('granted');
      expect(dictation.video).toBe('NotAllowedError');
      expect(
        linuxDescendantExecutables(electronApp.process().pid).filter((name) =>
          /^(canopy|unstoppable-code)-dictate$/.test(name),
        ),
      ).toEqual([]);
    }
    const recovery = await window.evaluate(async () => ({
      status: await window.api.w5Recovery.getStatus(),
      prepared: await window.api.w5Recovery.prepare(),
    }));
    const hiddenRecovery = { state: 'hidden', canRecover: false, entries: [] };
    expect(recovery).toEqual({
      status: hiddenRecovery,
      prepared: hiddenRecovery,
    });
    expect(
      existsSync(path.join(userDataDir, 'runtime/w5-recovery-request.json')),
    ).toBe(false);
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
      } catch {}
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
    const homePage = window.getByTestId('page-home');
    await expect(homePage).toBeVisible();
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
    await expect(homePage.getByTestId('home-composer')).toBeVisible();
    const heading = homePage.getByTestId('home-heading');
    await expect(heading).toBeVisible();
    await expect(heading).not.toHaveText('');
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
    const signedOutMemorySync = {
      accountId: null,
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
        accountId: null,
      }),
    }));
    expect(memorySync).toEqual({
      state: signedOutMemorySync,
      preview: { ok: false, code: 'not_running' },
      project: { ok: false, code: 'off', state: signedOutMemorySync },
    });
    if (retiredModelDir) {
      await expect
        .poll(() => existsSync(retiredModelDir), { timeout: 60_000 })
        .toBe(false);
      const model = await window.evaluate(() =>
        window.api.voice.speechModel.status(),
      );
      expect(model).toMatchObject({
        state: 'notInstalled',
        extraFilesStored: false,
      });
    }
    await window.screenshot({ path: testInfo.outputPath('app-launch.png') });
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
  expect(existsSync(userDataDir)).toBe(false);
  expect(existsSync(secureDir)).toBe(false);
});

const ENV_PROBE_CANARY = 'env-probe-canary-not-a-credential';

function expectIsolatedEnvironment(facts, where) {
  expect(facts.inspectedNames, `${where}: inspected names`).toEqual([
    ...ENV_PROBE_CANARY_NAMES,
  ]);
  expect(
    facts.presentNames.includes('CLAUDE_CODE_OAUTH_TOKEN'),
    `${where}: fake CLAUDE_CODE_OAUTH_TOKEN present`,
  ).toBe(false);
  expect(facts.presentNames, `${where}: inherited names`).toEqual([]);
  expect(facts.claudeConfigState, `${where}: CLAUDE_CONFIG_DIR`).toBe('inside');
  if (process.platform === 'linux') {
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
  const root = path.resolve(userDataDir);
  const record = path.join(userDataDir, 'env-probe.ndjson');
  try {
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
      if (process.platform === 'win32') continue;
      const host = child.parent;
      expect(host, 'claude child: parent readable').not.toBeNull();
      expect(host.isCoreDaemon, 'parent: core daemon').toBe(true);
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

async function openWorktreeActions(window, surface = 'worktree-part') {
  const part = window.getByTestId(surface).filter({ visible: true });
  const activity = part.getByTestId('worktree-activity-card-toggle');
  if ((await activity.getAttribute('aria-expanded')) !== 'true') {
    await activity.click();
  }
  const actions = part.getByTestId('activity-card-row-actions');
  if ((await actions.getAttribute('aria-expanded')) !== 'true') {
    await actions.click();
  }
  return { part, card: part.getByTestId('activity-card-content') };
}

test('the worktree controls take clicks through the drag strip and Activity, Share included', async () => {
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

    const { part, card } = await openWorktreeActions(window);
    const share = card.getByTestId('live-share-header-button');
    await expect(share).toBeVisible({ timeout: 30_000 });
    await expect(
      share.getByTestId('live-share-header-viewing'),
    ).toHaveAttribute('data-count', '4');
    const launch = card.getByTestId('worktree-top-launch');
    await expect(launch).toBeVisible();

    const dragged = await part.evaluate((root) => {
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
        for (let node = control; node && root.contains(node);) {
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

    const strip = window.getByTestId('panel-group-title-group-chat');
    await expect(
      strip.getByTestId('worktree-activity-card-toggle'),
    ).toBeVisible();
    await expect(
      strip.getByTestId('workspace-layout-side-panel-toggle'),
    ).toBeVisible();
    const editor = card.getByTestId('worktree-open-trigger');
    const terminal = card.getByRole('button', {
      name: 'Open terminal',
      exact: true,
    });
    const commands = editor.or(terminal).or(launch).or(share);
    await expect(commands).toHaveCount(4);
    await expect(commands.nth(0)).toHaveAttribute(
      'data-testid',
      'worktree-open-trigger',
    );
    await expect(commands.nth(1)).toHaveAccessibleName('Open terminal');
    await expect(commands.nth(2)).toHaveAttribute(
      'data-testid',
      'worktree-top-launch',
    );
    await expect(commands.nth(3)).toHaveAttribute(
      'data-testid',
      'live-share-header-button',
    );

    const worktreeRow = window
      .locator('[data-testid="worktree-row"][data-worktree-name="demo-main"]')
      .first();
    const worktreeId = await worktreeRow.getAttribute('data-worktree-id');
    expect(worktreeId).toBeTruthy();
    await worktreeRow.click({ button: 'right' });
    await expect(
      window.getByRole('menuitem', { name: 'Collaborate live…' }),
    ).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(share).toHaveAccessibleName(
      /^Collaborate live Sergii Iurevych, Priya Patel and 2 others are here/,
    );

    const dialog = window.getByTestId('live-share-dialog');
    await share.click();
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole('heading', { name: 'Collaborate live' }),
    ).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await share.focus();
    await window.keyboard.press('Enter');
    await expect(dialog).toBeVisible();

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
    await expect(person(1)).toContainText('SI');
    await expect(person(5)).toContainText('nobody@example.com');
    await expect(person(5)).toContainText('Invited');
    await expect(person(5).getByTestId('live-share-external')).toHaveCount(0);
    await window.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await share.hover();
    const presence = window.getByTestId('live-share-presence-list');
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

    const notice = (joined, left) =>
      electronApp.evaluate(
        ({ BrowserWindow }, payload) => {
          for (const window of BrowserWindow.getAllWindows())
            window.webContents.send('live-share:event', {
              type: 'ownerPresenceNotice',
              ...payload,
            });
        },
        { projectId: workspace.id, entryId: worktreeId, joined, left },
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

test('a shared entry with something new shows the unread dot, More shows it while Collaborating with you is hidden, and the invite email opens it', async () => {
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
      window.getByTestId('live-share-shared-with-you'),
    ).toContainText('Collaborating with you');
    await expect(
      row.getByTestId('live-share-shared-row-unread'),
    ).toHaveAttribute('aria-label', 'Unread');
    const more = window.getByTestId('sidebar-more');
    await expect(window.getByTestId('sidebar-more-attention')).toHaveCount(0);

    await more.click();
    await window.getByTestId('sidebar-more-item-customize').click();
    await window.getByTestId('customize-sidebar-section-shared-shown').click();
    await window.getByTestId('customize-sidebar-save').click();
    await expect(row).toHaveCount(0);
    const dot = window.getByTestId('sidebar-more-attention');
    await expect(dot).toHaveAttribute(
      'aria-label',
      'New in Collaborating with you',
    );

    await sendRow({ unread: false });
    await expect(dot).toHaveCount(0);
    await sendRow({ unread: false, invited: true });
    await expect(dot).toBeVisible();

    await more.click();
    await window.getByTestId('sidebar-more-item-customize').click();
    await window.getByTestId('customize-sidebar-section-shared-shown').click();
    await window.getByTestId('customize-sidebar-save').click();
    await expect(row.getByTestId('live-share-shared-row-new')).toHaveAttribute(
      'aria-label',
      'New',
    );
    await expect(dot).toHaveCount(0);

    const page = window.getByTestId('live-share-page');
    const join = (shareId) =>
      electronApp.evaluate(({ app }, url) => {
        app.emit('open-url', { preventDefault: () => undefined }, url);
      }, `${BRAND_SCHEME}://live-collaboration/${shareId}`);
    await join('99999999-9999-4999-8999-999999999999');
    await sendRow({ unread: true });
    await expect(row.getByTestId('live-share-shared-row-unread')).toBeVisible();
    await expect(page).toHaveCount(0);
    await join('11111111-1111-4111-8111-111111111111');
    await expect(page).toBeVisible();
    await expect(row).toHaveAttribute('aria-current', 'page');
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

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
    const { card } = await openWorktreeActions(window);
    await expect(card.getByTestId('live-share-header-button')).toBeVisible({
      timeout: 30_000,
    });
    const state = () =>
      electronApp.evaluate(() => globalThis.__canopyOwnerLayoutTest);
    await expect.poll(async () => (await state()).entry).not.toBeNull();
    await electronApp.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.send('live-share:event', {
          type: 'ownerPresenceChanged',
        });
    });
    const publishedGroups = async () => {
      const layout = (await state()).layouts.at(-1);
      const groups = [];
      const walk = (node) => {
        if (node.type === 'branch') node.children.forEach(walk);
        else if (node.tabs.length > 0) groups.push(node);
      };
      if (layout) walk(layout.root);
      return groups;
    };
    const shownGroups = async () =>
      (await publishedGroups()).map((group) =>
        group.tabs.map((tab) => tab.kind),
      );
    const selectedChat = async () => {
      const [group] = await publishedGroups();
      return group?.tabs.find((tab) => tab.panelId === group.activePanelId)
        ?.chatId;
    };
    await expect.poll(shownGroups, { timeout: 15_000 }).toEqual([['chat']]);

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

    await window.keyboard.press('ControlOrMeta+t');
    await expect.poll(shownGroups).toEqual([['chat', 'chat'], ['file']]);

    const [chatGroup] = await publishedGroups();
    const newChat = chatGroup.tabs.find((tab) => tab.chatId !== chatTabId);
    expect(newChat?.chatId).toBeTruthy();
    await expect.poll(selectedChat).toBe(newChat.chatId);

    const side = window.getByTestId('workspace-layout-side-panel-toggle');
    await expect(side).toHaveAttribute('aria-pressed', 'true');
    await side.click();
    await expect.poll(shownGroups).toEqual([['chat', 'chat']]);
    await window.getByTestId(`panel-tab-panel-chat-${chatTabId}`).click();
    await expect(side).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(selectedChat).toBe(chatTabId);
    await expect.poll(shownGroups).toEqual([['chat', 'chat']]);
    await side.click();
    await expect.poll(shownGroups).toEqual([['chat', 'chat'], ['file']]);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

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
    await expect(window.getByTestId('live-share-viewer')).toContainText(
      'Viewing live',
    );
    await expect(window.getByTestId('panel-tab-t-chat')).toBeVisible();
    await expect(window.getByTestId('panel-tab-t-retry')).toBeVisible();
    await expect(window.getByTestId('live-share-file-unsaved')).toContainText(
      'Aaron has unsaved changes',
    );
    await expect.poll(follows).toEqual([true]);
    await expect(
      window.getByTestId('panel-tab-t-retry').locator('[data-file-type-icon]'),
    ).toHaveCount(1);
    await expect(window.getByTestId('live-share-file-path')).toHaveAttribute(
      'aria-label',
      'tarsier / src / retry.ts',
    );
    const contextRow = window.getByTestId('live-share-context-row');
    await expect(contextRow).toContainText('PR #15268');
    await expect(contextRow).toContainText('+42');
    await expect(window.getByTestId('live-share-following')).toHaveText(
      'Following Aaron',
    );
    await expect(
      window.getByRole('button', { name: 'Stop following' }),
    ).toBeVisible();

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

    await window.getByTestId('panel-tab-t-readme').click();
    await expect(grid).toHaveAttribute('data-following', 'false');
    const pill = window.getByTestId('live-share-follow-pill');
    await expect(pill).toHaveText('Follow Aaron');
    await expect.poll(follows).toEqual([true, false]);
    await sendLayout(layout(3, [file('t-retry', 'src/retry.ts')], 't-retry'));
    await expect(window.getByTestId('panel-tab-t-readme')).toHaveAttribute(
      'data-active',
      'true',
    );
    await expect(window.getByTestId('panel-tab-t-retry')).toHaveCount(0);

    await expect(window.getByTestId('live-share-following')).toHaveText('');

    await pill.click();
    await expect(grid).toHaveAttribute('data-following', 'true');
    await expect(window.getByTestId('panel-tab-t-retry')).toBeVisible();
    await expect(window.getByTestId('panel-tab-t-readme')).toHaveCount(0);
    await expect(pill).toHaveCount(0);
    await expect.poll(follows).toEqual([true, false, true]);

    const page = {
      kind: 'browser',
      tabId: 't-page',
      target: {
        kind: 'file',
        fileRootId: 'project',
        relativePath: 'report.html',
      },
    };
    await sendLayout({
      ...layout(4, [], null),
      root: leaf('g-chat', [page], 't-page', 700),
    });
    await expect(window.getByTestId('panel-tab-t-page')).toBeVisible();
    await sendLayout({
      ...layout(5, [], null),
      root: null,
      activeGroupId: null,
    });
    await expect(window.getByTestId('panel-tab-t-page')).toHaveCount(0);
    await expect(window.getByTestId('panel-tab-fallback-chat')).toBeVisible();
    await expect(grid).toHaveAttribute('data-following', 'true');

    const stop = window.getByRole('button', { name: 'Stop following' });
    await stop.focus();
    await stop.click();
    await expect(grid).toHaveAttribute('data-following', 'false');
    await expect(pill).toHaveText('Follow Aaron');
    await expect(pill).toBeFocused();
    await expect.poll(follows).toEqual([true, false, true, false]);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('a Cowork entry offers Collaborate live from its row menu and Activity, titled as its row', async () => {
  const { CanopyAppDriver } = await import('./canopyApp.mjs');
  const {
    ENTRY_ID,
    WORKSPACE_ID,
    expandCoworkWorkspace,
    openWorkEntryMenu,
    seedDeliveryCoworkWorkspace,
  } = await import('./coworkWorkEntryDoneFixture.mjs');
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'cnp-cw-ls-'));
  seedDeliveryCoworkWorkspace(userDataDir);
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
    await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
    await electronApp.evaluate(({ ipcMain }) => {
      const state = { entries: [], titles: [] };
      globalThis.__canopyCoworkShareTest = state;
      ipcMain.removeHandler('live-share:owner');
      ipcMain.handle('live-share:owner', (_event, request) => {
        switch (request?.type) {
          case 'viewing':
          case 'state':
            if (request.entry) state.entries.push(request.entry);
            return {
              ok: true,
              state: {
                canShare: true,
                shareId: null,
                people: [],
                maxViewers: 10,
              },
            };
          case 'titles':
            state.titles.push(...request.entries);
            return { ok: true, updated: 0 };
          case 'layoutWanted':
            return { ok: true, entries: [] };
          default:
            return { ok: false, reason: 'unavailable' };
        }
      });
    });
    const recorded = () =>
      electronApp.evaluate(() => globalThis.__canopyCoworkShareTest);
    const entry = {
      kind: 'coworkEntry',
      projectId: WORKSPACE_ID,
      entryId: ENTRY_ID,
      title: 'SUP-1234 Refund flow',
    };
    await expandCoworkWorkspace(window, WORKSPACE_ID);
    await window.getByTestId(`sidebar-work-entry-${ENTRY_ID}`).click();
    const strip = window
      .getByTestId('page-chat')
      .getByTestId('panel-group-title-group-chat');
    await expect(
      strip.getByTestId('worktree-activity-card-toggle'),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      strip.getByRole('tab').filter({ hasText: entry.title }),
    ).toBeVisible();

    const dialog = window.getByTestId('live-share-dialog');
    await openWorkEntryMenu(window, ENTRY_ID);
    await window.getByRole('menuitem', { name: 'Collaborate live…' }).click();
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole('heading', { name: 'Collaborate live' }),
    ).toBeVisible();
    await expect
      .poll(async () => (await recorded()).entries.at(-1))
      .toEqual(entry);
    await expect(dialog).toContainText(
      "every saved file in Support, not just this chat's",
    );
    await window.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    const { card } = await openWorktreeActions(window, 'page-chat');
    const share = card.getByTestId('live-share-header-button');
    await expect(share).toBeVisible();
    await expect(share).toHaveAccessibleName(/^Collaborate live/);
    const before = (await recorded()).entries.length;
    await share.click();
    await expect(dialog).toBeVisible();
    await expect
      .poll(async () => (await recorded()).entries.slice(before).at(-1))
      .toEqual(entry);
    await window.keyboard.press('Escape');

    await expect
      .poll(async () => (await recorded()).titles, { timeout: 30_000 })
      .toContainEqual(entry);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});

test('a viewer opens a shared Cowork entry and follows the owner, with no Git context row', async () => {
  const { installFakeViewerHost, LIVE_SHARE_TEST_GRANT } =
    await import('./fixtures/live-share-viewer-host.mjs');
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'cnp-cw-view-'));
  const { electronApp } = await launchCanopy({ userDataDir });
  try {
    const window = await electronApp.firstWindow();
    const { CanopyAppDriver } = await import('./canopyApp.mjs');
    await new CanopyAppDriver(window).waitForShell({ timeout: 30_000 });
    await installFakeViewerHost(electronApp, {
      serves: ['layout', 'context'],
      row: {
        kind: 'coworkEntry',
        title: 'SUP-1234 Refund flow',
        entryName: 'Support',
      },
      roots: [
        { fileRootId: 'project', name: 'Support', kind: 'workspace-root' },
      ],
    });
    const layout = (revision, activeTabId) => ({
      revision,
      orientation: 1,
      activeGroupId: 'g-chat',
      maximizedGroupId: null,
      context: { pullRequest: null, diff: { insertions: 12, deletions: 3 } },
      root: {
        type: 'branch',
        size: 900,
        children: [
          {
            type: 'leaf',
            groupId: 'g-chat',
            tabs: [{ tabId: 't-chat', kind: 'chat', chatId: 'chat-1' }],
            activeTabId: 't-chat',
            size: 700,
          },
          {
            type: 'leaf',
            groupId: 'g-files',
            tabs: [
              {
                tabId: 't-notes',
                kind: 'file',
                fileRootId: 'project',
                relativePath: 'notes.md',
                dirty: false,
              },
              {
                tabId: 't-retry',
                kind: 'file',
                fileRootId: 'project',
                relativePath: 'src/retry.ts',
                dirty: false,
              },
            ],
            activeTabId,
            size: 700,
          },
        ],
      },
    });
    const sendLayout = (value) =>
      electronApp.evaluate(
        (_electron, value) =>
          globalThis.__canopyLiveShareTest.sendLayout(value),
        value,
      );
    await sendLayout(layout(1, 't-notes'));

    const row = window.getByTestId(
      `live-share-shared-row-${LIVE_SHARE_TEST_GRANT}`,
    );
    await expect(row.getByTestId('live-share-shared-row-title')).toHaveText(
      'SUP-1234 Refund flow',
      { timeout: 30_000 },
    );
    await expect(row.getByTestId('live-share-shared-row-detail')).toHaveText(
      'Aaron · Support',
    );
    await row.click();
    const viewer = window.getByTestId('live-share-viewer');
    const grid = window.getByTestId('live-share-follow-grid');
    await expect(grid).toHaveAttribute('data-following', 'true', {
      timeout: 30_000,
    });
    await expect(viewer).toContainText('SUP-1234 Refund flow');
    await expect(viewer).toContainText('Aaron · Support');
    await expect(viewer).toContainText('Viewing live');
    await expect(window.getByTestId('live-share-following')).toHaveText(
      'Following Aaron',
    );
    await expect(window.getByTestId('panel-tab-t-chat')).toBeVisible();
    const filePath = window
      .getByTestId('live-share-file-path')
      .filter({ visible: true });
    await expect(window.getByTestId('panel-tab-t-notes')).toHaveAttribute(
      'data-active',
      'true',
    );
    await expect(filePath).toHaveAttribute('aria-label', 'Support / notes.md');
    await expect(window.getByTestId('live-share-context-row')).toHaveCount(0);

    await sendLayout(layout(2, 't-retry'));
    await expect(window.getByTestId('panel-tab-t-retry')).toHaveAttribute(
      'data-active',
      'true',
    );
    await expect(filePath).toHaveAttribute(
      'aria-label',
      'Support / src / retry.ts',
    );
    await expect(window.getByTestId('live-share-context-row')).toHaveCount(0);
  } finally {
    await closeCanopy(electronApp, userDataDir);
  }
});
