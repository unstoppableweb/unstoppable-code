import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from '@playwright/test';
import electronPath from 'electron';
import {
  LOGIN_SHELL_PATH_ENV,
  allowlistedInheritedEnvironment,
  isolatedHomeEnvironment,
  prepareIsolatedHome,
} from '../helpers/launchEnvironment.mjs';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');

const CLOSE_TIMEOUT_MS = 20_000;

export function resolveRuntimeRoot(env = process.env) {
  return path.resolve(env.CANOPY_E2E_LANE_RUNTIME_ROOT?.trim() || REPO_ROOT);
}

export function resolveMainEntry(env = process.env) {
  const runtimeRoot = resolveRuntimeRoot(env);
  const outDir = env.CANOPY_E2E_OUT_DIR?.trim() || 'out-e2e';
  const mainEntry = path.resolve(runtimeRoot, outDir, 'main', 'index.js');
  if (!existsSync(mainEntry)) {
    const shown =
      runtimeRoot === REPO_ROOT
        ? path.relative(REPO_ROOT, mainEntry)
        : mainEntry;
    throw new Error(
      `No desktop build at ${shown}. Build a local-only app first (in this repository: pnpm run build:e2e; in the public export: pnpm run build:local, then pnpm run smoke:local).`,
    );
  }
  return mainEntry;
}

export function isProductionLocalOnlyBuild(env = process.env) {
  const appDir = path.dirname(path.dirname(resolveMainEntry(env)));
  return existsSync(path.join(appDir, '.local-only-build.json'));
}

export function extraElectronArgs(env = process.env) {
  return (env.CANOPY_LOCAL_SMOKE_ELECTRON_ARGS ?? '')
    .split(/\s+/)
    .filter((arg) => arg.length > 0);
}

export function createTempRoots() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'clo-')));
  const roots = {
    root,
    data: path.join(root, 'd'),
    secure: path.join(root, 's'),
    claude: path.join(root, 'p', 'claude'),
    codex: path.join(root, 'p', 'codex'),
    providerHome: path.join(root, 'p', 'home'),
    providerBin: path.join(root, 'p', 'bin'),
    fixtures: path.join(root, 'f'),
  };
  try {
    for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
    prepareIsolatedHome({
      home: roots.providerHome,
      stubBinDir: roots.providerBin,
      keychainRefusalLog: path.join(root, 'p', 'keychain-refusals.log'),
    });
    return roots;
  } catch (error) {
    removeTempRoots(roots);
    throw error;
  }
}

export function removeTempRoots(roots) {
  if (!roots) return;
  rmSync(roots.root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}

function seedFirstRunState(dataDir, { freshFirstRun = false } = {}) {
  const at = '2026-01-01T00:00:00.000Z';
  const mcpProxyPort = 20000 + Math.floor(Math.random() * 15000);
  const preferences = freshFirstRun
    ? { mcpProxyPort }
    : {
        onboardingCompleted: ['v1'],
        initializedCuratedPluginDefaults: [],
        legalConsentAcceptedAt: '2026-07-06T00:00:00.000Z',
        legalConsentTosVersion: '2026-07-06',
        mcpProxyPort,
        onboardingTipsDismissed: {
          workflows: at,
          'worktree-chat': at,
          'workflows-schedule': at,
        },
      };
  writeFileSync(
    path.join(dataDir, 'preferences.json'),
    `${JSON.stringify({ version: 1, preferences }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(dataDir, 'migrations.json'),
    `${JSON.stringify({ version: 1, approval_defaults_full_access: true }, null, 2)}\n`,
  );
}

const DROPPED_ENV = [
  /^CANOPY_/,
  /^ANTHROPIC_/,
  /^OPENAI_/,
  /^CLAUDE/,
  /^CODEX_/,
  /^LAUNCHDARKLY_/,
  /^GH_/,
  /^(?:GITHUB|GITHUB_ENTERPRISE)_TOKEN$/,
  /^(?:HTTPS?|ALL|NO)_PROXY$/i,
  /^(?:BASH_ENV|ENV|LD_PRELOAD|DYLD_INSERT_LIBRARIES|NODE_OPTIONS)$/,
  /^(?:BLACKSMITH_|OTEL_|DD_|GIT_)/,
  /^ELECTRON_RUN_AS_NODE$/,
  /^CHROME_CRASHPAD_PIPE_NAME$/,
];

const BINARY_PATH_OVERRIDE = /_BINARY_PATH$/;

export function buildLocalOnlyEnv({ roots, proxyUrl, noProxy, extraEnv = {} }) {
  const env = {};
  for (const [key, value] of Object.entries(
    allowlistedInheritedEnvironment(process.env),
  )) {
    if (DROPPED_ENV.some((pattern) => pattern.test(key))) continue;
    if (BINARY_PATH_OVERRIDE.test(key)) continue;
    env[key] = value;
  }
  if (
    env.HOME &&
    (env.HOME.includes('__codex-homes__') ||
      env.HOME.includes(`${path.sep}codex-home${path.sep}`))
  ) {
    env.HOME = os.userInfo().homedir;
  }
  Object.assign(
    env,
    isolatedHomeEnvironment({
      home: roots.providerHome,
      stubBinDir: roots.providerBin,
      inheritedPath: env.PATH,
    }),
  );
  if (process.platform === 'darwin' && typeof env.PATH === 'string')
    env[LOGIN_SHELL_PATH_ENV] = env.PATH;
  return {
    ...env,
    TZ: 'UTC',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    GIT_AUTHOR_NAME: 'Local Smoke',
    GIT_AUTHOR_EMAIL: 'local-smoke@example.invalid',
    GIT_COMMITTER_NAME: 'Local Smoke',
    GIT_COMMITTER_EMAIL: 'local-smoke@example.invalid',
    CANOPY_DATA_DIR: roots.data,
    CANOPY_SECURE_DATA_DIR: roots.secure,
    CLAUDE_CONFIG_DIR: roots.claude,
    CODEX_HOME: roots.codex,
    CODEX_EXECUTABLE: path.join(roots.providerHome, 'uninstalled-codex'),
    GH_CONFIG_DIR: path.join(roots.providerHome, 'gh'),
    CANOPY_CURSOR_USER_HOME: roots.providerHome,
    CANOPY_CLAUDE_DESKTOP_DATA_DIR: path.join(roots.claude, 'desktop'),
    T3CODE_HOME: path.join(roots.providerHome, '.t3'),
    OPENCODE_DB: path.join(
      roots.providerHome,
      '.local',
      'share',
      'opencode',
      'opencode.db',
    ),
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    CANOPY_E2E_SHOW_WINDOW: '0',
    CANOPY_E2E_ISOLATED_LOGGING: '1',
    CANOPY_E2E_LOCAL_ONLY: '1',
    ...extraEnv,
  };
}

function platformElectronArgs(dataDir) {
  const extra = extraElectronArgs();
  const ownProfile = extra.some((arg) => arg.startsWith('--user-data-dir='));
  const profile =
    process.platform === 'linux'
      ? path.join(dataDir, 'electron-profile')
      : dataDir;
  return [
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    ...(process.platform === 'linux' &&
    !extra.some((arg) => arg.startsWith('--ozone-platform'))
      ? ['--ozone-platform=x11']
      : []),
    ...(ownProfile ? [] : [`--user-data-dir=${profile}`]),
    ...extra,
  ];
}

export async function launchLocalOnlyApp({
  roots,
  proxyUrl,
  noProxy,
  extraEnv,
  freshFirstRun = false,
}) {
  const mainEntry = resolveMainEntry();
  const runtimeRoot = resolveRuntimeRoot();
  seedFirstRunState(roots.data, { freshFirstRun });
  const extra = extraElectronArgs();
  const electronApp = await electron.launch({
    executablePath: electronPath,
    cwd: runtimeRoot,
    args: [...platformElectronArgs(roots.data), mainEntry],
    env: buildLocalOnlyEnv({
      roots,
      proxyUrl,
      noProxy,
      extraEnv: { ...extraEnv, CANOPY_E2E_LANE_RUNTIME_ROOT: runtimeRoot },
    }),
    chromiumSandbox: !extra.includes('--no-sandbox'),
  });
  const child = electronApp.process();
  const pid = child.pid;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    const hasExited = () =>
      child.exitCode !== null || child.signalCode !== null;
    const exited = new Promise((resolve) => {
      if (hasExited()) resolve();
      else child.once('exit', resolve);
    });
    await Promise.race([
      electronApp.close().catch(() => undefined),
      delay(CLOSE_TIMEOUT_MS, undefined, { ref: false }),
    ]);
    if (!hasExited()) {
      child.kill('SIGKILL');
    }
    await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
    if (process.platform !== 'win32' && pid) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
    }
  }
  try {
    return { electronApp, window: await electronApp.firstWindow(), close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
