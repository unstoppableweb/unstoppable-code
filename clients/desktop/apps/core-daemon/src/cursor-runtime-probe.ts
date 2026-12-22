import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, readFileSync } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, win32 as win32Path } from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { cursorStatusHidesExpiredLogin } from '@canopy/core-platform/cursor-credentials';
import {
  applyDaemonGuardedChildEnv,
  createDaemonEgressPolicy,
  type DaemonEgressPolicy,
} from './egress-policy';

/*
 * Daemon-side runtime install inspection and Cursor CLI account probe
 * (CAN-9909). Self-contained on Node built-ins so `apps/core-daemon` stays
 * free of new `@canopy/desktop-shared` closure additions. `runtimeStatus.get`
 * is strictly read-only; `account.get` isolates HOME, XDG_CACHE_HOME,
 * CURSOR_CONFIG_DIR, CURSOR_DATA_DIR, and NODE_COMPILE_CACHE in a throwaway
 * scratch directory while pointing XDG_CONFIG_HOME/XDG_DATA_HOME (and win32
 * APPDATA/LOCALAPPDATA) at `<data>/cursor-runtime-state/home` when present so
 * the vendor CLI can read and, if needed, refresh its sign-in store.
 */

export interface CursorPinnedArtifact {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly archiveBytes: number;
  readonly filesSha256: string;
}

interface CursorPinnedManifest {
  readonly version?: unknown;
  readonly artifacts?: Readonly<Record<string, unknown>>;
}

declare const __CANOPY_CURSOR_CLI__: CursorPinnedManifest | undefined;

interface CursorTargetSpec {
  readonly key: string;
  readonly launch: readonly string[];
  readonly executables: readonly string[];
  readonly required: readonly string[];
}

const DARWIN_EXECUTABLES: readonly string[] = [
  'cursor-agent',
  'node',
  'cursor-agent-sea',
  'cursor-agent-worker-sea',
  'spawn-helper',
  'cursorsandbox',
  'rg',
  'crepectl',
  'cursor-askpass',
];

const LINUX_EXECUTABLES: readonly string[] = [
  'cursor-agent',
  'node',
  'cursor-agent-sea',
  'cursor-agent-worker-sea',
  'cursorsandbox',
  'rg',
  'crepectl',
  'cursor-askpass',
];

const WINDOWS_LAUNCH: readonly string[] = ['node.exe', 'index.js'];

const TARGETS: readonly CursorTargetSpec[] = [
  {
    key: 'darwin-arm64',
    launch: ['cursor-agent'],
    executables: DARWIN_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'darwin-x64',
    launch: ['cursor-agent'],
    executables: DARWIN_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'linux-arm64',
    launch: ['cursor-agent'],
    executables: LINUX_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'linux-x64',
    launch: ['cursor-agent'],
    executables: LINUX_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'win32-x64',
    launch: WINDOWS_LAUNCH,
    executables: [],
    required: WINDOWS_LAUNCH,
  },
  {
    key: 'win32-arm64',
    launch: WINDOWS_LAUNCH,
    executables: [],
    required: WINDOWS_LAUNCH,
  },
];

const CURSOR_RUNTIME_DIR_NAME = 'cursor-runtime';
const CURSOR_RUNTIME_STATE_DIR_NAME = 'cursor-runtime-state';
const MAX_RUNTIME_ENTRIES = 2_000;
const MAX_UNPACKED_BYTES = 800 * 1024 * 1024;
const MAX_RETAINED_BYTES = 32 * 1024;

export const CURSOR_RUNTIME_PROBE_TARGETS: readonly CursorTargetSpec[] =
  TARGETS;

export const CURSOR_RUNTIME_PROBE_LIMITS: Readonly<{
  maxRuntimeEntries: number;
  maxUnpackedBytes: number;
}> = Object.freeze({
  maxRuntimeEntries: MAX_RUNTIME_ENTRIES,
  maxUnpackedBytes: MAX_UNPACKED_BYTES,
});
const STATUS_COMMAND_TIMEOUT_MS = 20_000;
const MAX_ACCOUNT_EMAIL_LENGTH = 254;
const ACCOUNT_EMAIL_PATTERN = new RegExp(
  '^[^\\s@\\p{C}]+@[^\\s@\\p{C}]+\\.[^\\s@\\p{C}]+$',
  'u',
);

const REFUSED_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'GH_TOKEN',
  'GITHUB_TOKEN',
]);

const WINDOWS_SHELL_SELECTION_NAMES: ReadonlySet<string> = new Set([
  'SHELL',
  'MSYSTEM',
]);

let cachedManifest:
  | {
      version: string;
      artifacts: Readonly<Record<string, CursorPinnedArtifact>>;
    }
  | undefined;

/** One full-tree runtime verification at a time bounds disk and CPU pressure. */
let verificationQueue: Promise<void> = Promise.resolve();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'EEXIST'
  );
}

function parseManifest(raw: unknown): {
  version: string;
  artifacts: Readonly<Record<string, CursorPinnedArtifact>>;
} {
  if (
    !isRecord(raw) ||
    typeof raw.version !== 'string' ||
    !raw.version.trim() ||
    !isRecord(raw.artifacts)
  ) {
    throw new Error('Cursor runtime metadata is missing.');
  }
  const version = raw.version;
  const artifacts: Record<string, CursorPinnedArtifact> = {};
  for (const [key, entry] of Object.entries(raw.artifacts)) {
    if (
      isRecord(entry) &&
      typeof entry.url === 'string' &&
      typeof entry.sha256 === 'string' &&
      typeof entry.archiveBytes === 'number' &&
      typeof entry.filesSha256 === 'string'
    ) {
      artifacts[key] = {
        version,
        url: entry.url,
        sha256: entry.sha256,
        archiveBytes: entry.archiveBytes,
        filesSha256: entry.filesSha256,
      };
    }
  }
  return { version, artifacts };
}

function loadCursorManifest(): {
  version: string;
  artifacts: Readonly<Record<string, CursorPinnedArtifact>>;
} {
  if (cachedManifest !== undefined) return cachedManifest;
  if (typeof __CANOPY_CURSOR_CLI__ !== 'undefined') {
    cachedManifest = parseManifest(__CANOPY_CURSOR_CLI__);
    return cachedManifest;
  }
  const baseDir =
    typeof __dirname === 'string' ? __dirname : import.meta.dirname;
  const manifestPath = resolve(baseDir, '../../..', 'package.json');
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = isRecord(parsed) ? parsed['cursor-cli'] : undefined;
  cachedManifest = parseManifest(entry);
  return cachedManifest;
}

function resolveTarget(
  platform: PlatformOperatingSystem,
  arch: string,
): { target: CursorTargetSpec; artifact: CursorPinnedArtifact } | null {
  const manifest = loadCursorManifest();
  const key = `${platform}-${arch}`;
  const target = TARGETS.find((candidate) => candidate.key === key);
  if (!target) return null;
  const artifact = manifest.artifacts[key];
  if (!artifact) return null;
  return { target, artifact };
}

export interface CursorRuntimeInstallInspection {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly version: string;
  readonly archiveBytes?: number;
}

/** Cheap file presence check for the pinned Cursor runtime under `dataRoot`. */
export async function inspectCursorRuntimeInstalled(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
}): Promise<CursorRuntimeInstallInspection> {
  const manifest = loadCursorManifest();
  const resolved = resolveTarget(options.os, options.arch);
  if (!resolved) {
    return {
      supported: false,
      installed: false,
      version: manifest.version,
    };
  }
  const { target, artifact } = resolved;
  const versionDir = join(
    options.dataRoot,
    CURSOR_RUNTIME_DIR_NAME,
    artifact.version,
  );
  try {
    for (const name of target.required) {
      const filePath = join(versionDir, name);
      const entry = await lstat(filePath);
      if (!entry.isFile() || entry.isSymbolicLink()) {
        return {
          supported: true,
          installed: false,
          version: artifact.version,
          archiveBytes: artifact.archiveBytes,
        };
      }
      if (target.executables.includes(name)) {
        await access(filePath, constants.X_OK);
      }
    }
    return {
      supported: true,
      installed: true,
      version: artifact.version,
      archiveBytes: artifact.archiveBytes,
    };
  } catch {
    return {
      supported: true,
      installed: false,
      version: artifact.version,
      archiveBytes: artifact.archiveBytes,
    };
  }
}

export async function fingerprintRuntimeDirectory(
  directory: string,
  executables: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const scheduled = verificationQueue.then(() =>
    computeDirectoryFingerprint(directory, executables, signal),
  );
  verificationQueue = scheduled.then(
    () => undefined,
    () => undefined,
  );
  return scheduled;
}

async function computeDirectoryFingerprint(
  directory: string,
  executables: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const executableSet = new Set(executables);
  const files = new Map<string, string>();
  let bytes = 0;
  let entries = 0;

  const hashFile = async (filePath: string): Promise<string> => {
    const digest = createHash('sha256');
    const stream = createReadStream(filePath);
    const stop = (): void => {
      stream.destroy();
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const chunks: AsyncIterable<Buffer> = stream;
      for await (const chunk of chunks) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > MAX_UNPACKED_BYTES) {
          throw new Error('Runtime exceeds verification limit');
        }
        digest.update(chunk);
      }
    } finally {
      signal.removeEventListener('abort', stop);
    }
    signal.throwIfAborted();
    return digest.digest('hex');
  };

  const visit = async (relative: string): Promise<void> => {
    signal.throwIfAborted();
    if (++entries > MAX_RUNTIME_ENTRIES) {
      throw new Error('Too many runtime entries');
    }
    const full = join(directory, relative);
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      throw new Error('Runtime links are not supported');
    }
    if (info.isDirectory()) {
      for (const name of await readdir(full)) {
        await visit(relative ? `${relative}/${name}` : name);
      }
    } else if (info.isFile()) {
      if (executableSet.has(relative)) await access(full, constants.X_OK);
      files.set(relative, await hashFile(full));
    } else {
      throw new Error('Unsupported runtime entry');
    }
  };

  await visit('');
  const sorted = Object.fromEntries(
    Array.from(files.keys())
      .sort()
      .map((name): [string, string] => [name, files.get(name) ?? '']),
  );
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function readWindowsProgramData(
  env: Readonly<Record<string, string | undefined>>,
): string {
  for (const [key, value] of Object.entries(env)) {
    if (
      key.toUpperCase() === 'PROGRAMDATA' &&
      typeof value === 'string' &&
      value.trim().length > 0
    ) {
      return value;
    }
  }
  return 'C:\\ProgramData';
}

async function rejectSystemHooks(
  os: PlatformOperatingSystem,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const file =
    os === 'darwin'
      ? '/Library/Application Support/Cursor/hooks.json'
      : os === 'win32'
        ? join(readWindowsProgramData(environment), 'Cursor', 'hooks.json')
        : '/etc/cursor/hooks.json';
  try {
    await lstat(file);
  } catch (error) {
    if (isMissingError(error)) return;
  }
  throw new Error(
    'Cursor setup is unavailable while system-wide Cursor hooks are configured or cannot be checked.',
  );
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Cursor private environment is invalid.');
  }
}

async function assertExistingDirectoryOrAbsent(
  directory: string,
): Promise<boolean> {
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('Cursor private environment is invalid.');
    }
    return true;
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
}

async function bridgeDarwinKeychains(home: string): Promise<void> {
  const target = await realpath(join(homedir(), 'Library', 'Keychains'));
  const library = join(home, 'Library');
  await ensurePrivateDirectory(library);
  const link = join(library, 'Keychains');
  try {
    await symlink(target, link, 'dir');
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error;
    let existing: string;
    try {
      existing = await readlink(link);
    } catch {
      throw new Error('Cursor credential storage link is invalid.');
    }
    if (existing === target) return;
    const same = (await realpath(link).catch(() => '')) === target;
    if (!same) throw new Error('Cursor credential storage link is invalid.');
  }
}

function refusesEnvironmentName(
  name: string,
  os: PlatformOperatingSystem,
): boolean {
  return (
    name.startsWith('CURSOR_') ||
    name.startsWith('AGENT_CLI_') ||
    name.startsWith('GIT_CONFIG_') ||
    REFUSED_ENVIRONMENT_NAMES.has(name) ||
    (os === 'win32' && WINDOWS_SHELL_SELECTION_NAMES.has(name))
  );
}

export function resolveWindowsTaskkillPath(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  for (const [key, value] of Object.entries(environment)) {
    if (
      key.toUpperCase() === 'SYSTEMROOT' &&
      typeof value === 'string' &&
      value.trim().length > 0
    ) {
      return win32Path.join(value.trim(), 'System32', 'taskkill.exe');
    }
  }
  return 'C:\\Windows\\System32\\taskkill.exe';
}

export async function cleanupScratchDirectory(
  scratchDir: string,
  remove: (path: string) => Promise<void> = (path: string): Promise<void> =>
    rm(path, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    }),
): Promise<void> {
  await remove(scratchDir).catch(() => undefined);
}

export async function buildAccountProbeEnvironment(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly scratchDir: string;
  readonly egressPolicy?: DaemonEgressPolicy;
}): Promise<NodeJS.ProcessEnv> {
  await rejectSystemHooks(options.os, options.environment);
  const stateRoot = join(options.dataRoot, CURSOR_RUNTIME_STATE_DIR_NAME);
  const hasStateRoot = await assertExistingDirectoryOrAbsent(stateRoot);
  const sharedHomeCandidate = join(stateRoot, 'home');
  const hasSharedHome =
    hasStateRoot &&
    (await assertExistingDirectoryOrAbsent(sharedHomeCandidate));

  const homeOverlay = join(options.scratchDir, 'home');
  const stateOverlay = join(options.scratchDir, 'state');
  const configDir = join(stateOverlay, 'config');
  const dataDir = join(stateOverlay, 'data');
  const cacheDir = join(stateOverlay, 'compile-cache');
  const xdgCache = join(stateOverlay, 'xdg-cache');
  for (const directory of [
    homeOverlay,
    stateOverlay,
    configDir,
    dataDir,
    cacheDir,
    xdgCache,
  ]) {
    await ensurePrivateDirectory(directory);
  }
  if (options.os === 'darwin') {
    await bridgeDarwinKeychains(homeOverlay);
  }

  // Point XDG_CONFIG_HOME/XDG_DATA_HOME (and win32 APPDATA/LOCALAPPDATA) at
  // `<dataRoot>/cursor-runtime-state/home` when present so Linux and Windows
  // sign-in reads and any vendor token refresh stay coherent with Electron
  // main's managed profile (declared on `cursor_runtime_state` in
  // storage-ownership.yaml; main stands daemon probes down before logout/login
  // via `accountChange.reserve`). Caches (`XDG_CACHE_HOME`,
  // `NODE_COMPILE_CACHE`) and CLI config/data stay inside `scratchDir`.
  const profileBase = hasSharedHome ? sharedHomeCandidate : homeOverlay;
  const xdgConfig = join(profileBase, '.config');
  const xdgData = join(profileBase, '.local', 'share');
  const roamingAppData = join(profileBase, 'AppData', 'Roaming');
  const localAppData = join(profileBase, 'AppData', 'Local');
  if (!hasSharedHome) {
    for (const directory of [
      xdgConfig,
      dirname(xdgData),
      xdgData,
      ...(options.os === 'win32'
        ? [dirname(roamingAppData), roamingAppData, localAppData]
        : []),
    ]) {
      await ensurePrivateDirectory(directory);
    }
  }

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(options.environment)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      refusesEnvironmentName(upper, options.os) ||
      (options.os === 'win32' && upper === 'PROGRAMDATA')
    ) {
      continue;
    }
    env[key] = value;
  }
  if (options.os !== 'win32' && (!env.PATH || env.PATH.trim().length === 0)) {
    env.PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(options.os === 'win32'
      ? {
          ProgramData: readWindowsProgramData(options.environment),
          USERPROFILE: homeOverlay,
          APPDATA: roamingAppData,
          LOCALAPPDATA: localAppData,
        }
      : {}),
    HOME: homeOverlay,
    ZDOTDIR: homeOverlay,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    CURSOR_CONFIG_DIR: configDir,
    CURSOR_DATA_DIR: dataDir,
    NODE_COMPILE_CACHE: cacheDir,
    NO_OPEN_BROWSER: '1',
  };
  return applyDaemonGuardedChildEnv(
    childEnv,
    options.egressPolicy ?? createDaemonEgressPolicy(),
  );
}

function terminateChildTree(
  pid: number | undefined,
  os: PlatformOperatingSystem,
  signal: NodeJS.Signals,
  environment: Readonly<Record<string, string | undefined>>,
): void {
  if (!pid || pid <= 0) return;
  if (os === 'win32') {
    try {
      const killer = spawn(
        resolveWindowsTaskkillPath(environment),
        ['/pid', String(pid), '/T', '/F'],
        {
          windowsHide: true,
          stdio: 'ignore',
        },
      );
      killer.once('error', () => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      });
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited.
    }
  }
}

function runStatusCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  os: PlatformOperatingSystem,
  environment: Readonly<Record<string, string | undefined>>,
  signal: AbortSignal,
): Promise<{ code: number | null; stdout: string }> {
  signal.throwIfAborted();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args], {
      env,
      detached: os !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let retainedBytes = 0;
    let stdout = '';
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      if (!child.pid) return;
      terminateChildTree(child.pid, os, 'SIGTERM', environment);
      killTimer ??= setTimeout(() => {
        terminateChildTree(child.pid, os, 'SIGKILL', environment);
      }, 1_000);
      killTimer.unref?.();
    };
    const abort = (): void => {
      failure = new Error('Cursor setup stopped.');
      stop();
    };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', (error) => {
      failure = error;
      if (!child.pid) finish(null);
    });
    child.stdout.on('data', (data: Buffer) => {
      chunks.push(data);
      retainedBytes += data.length;
      while (retainedBytes > MAX_RETAINED_BYTES) {
        const oldest = chunks[0];
        if (!oldest) break;
        const excess = retainedBytes - MAX_RETAINED_BYTES;
        if (oldest.length <= excess) {
          chunks.shift();
          retainedBytes -= oldest.length;
        } else {
          chunks[0] = oldest.subarray(excess);
          retainedBytes -= excess;
        }
      }
      stdout = Buffer.concat(chunks).toString('utf8');
    });
    child.stderr.resume();
    let settled = false;
    function finish(code: number | null): void {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      if (killTimer) {
        clearTimeout(killTimer);
        terminateChildTree(child.pid, os, 'SIGKILL', environment);
      }
      if (failure || signal.aborted) {
        reject(failure ?? new Error('Cursor setup stopped.'));
      } else {
        resolvePromise({ code, stdout });
      }
    }
    child.once('close', (code) => finish(code));
    if (signal.aborted) abort();
  });
}

export function parseCursorSignInOutput(result: {
  readonly code: number | null;
  readonly stdout: string;
}):
  | {
      readonly state: 'signed-in';
      readonly account: { readonly email: string };
    }
  | { readonly state: 'signed-out'; readonly account: null }
  | { readonly state: 'unknown'; readonly account: null } {
  if (result.code !== 0) return { state: 'unknown', account: null };
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    return { state: 'unknown', account: null };
  }
  if (!isRecord(value) || typeof value.isAuthenticated !== 'boolean') {
    return { state: 'unknown', account: null };
  }
  if (!value.isAuthenticated) return { state: 'signed-out', account: null };
  const info: unknown = value.userInfo;
  const raw =
    isRecord(info) && typeof info.email === 'string' ? info.email.trim() : '';
  const email =
    raw.length <= MAX_ACCOUNT_EMAIL_LENGTH && ACCOUNT_EMAIL_PATTERN.test(raw)
      ? raw
      : '';
  return { state: 'signed-in', account: { email } };
}

/**
 * The sign-in a `status --format json` answer reports, signed out when it
 * hides an expired browser login (CAN-9418): the pinned CLI reports such a
 * login as authenticated, but every ACP session then fails to authenticate.
 */
export async function resolveCursorSignInProbe(
  output: { readonly code: number | null; readonly stdout: string },
  env: NodeJS.ProcessEnv,
  os: PlatformOperatingSystem,
  signal: AbortSignal,
): Promise<ReturnType<typeof parseCursorSignInOutput>> {
  const parsed = parseCursorSignInOutput(output);
  if (parsed.state !== 'signed-in') return parsed;
  const status: unknown = JSON.parse(output.stdout);
  return isRecord(status) &&
    (await cursorStatusHidesExpiredLogin(status, env, signal, os))
    ? { state: 'signed-out', account: null }
    : parsed;
}

/**
 * Verifies the installed pinned Cursor runtime under `dataRoot` and queries
 * `status --format json` using a throwaway scratch overlay for HOME, caches,
 * and CLI config/data while sharing `<dataRoot>/cursor-runtime-state/home` for
 * sign-in reads and any vendor token refresh.
 */
export async function probeCursorAccount(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly egressPolicy?: DaemonEgressPolicy;
  readonly signal: AbortSignal;
}): Promise<{ readonly email: string } | null> {
  options.signal.throwIfAborted();
  const resolved = resolveTarget(options.os, options.arch);
  if (!resolved) {
    throw new Error('Cursor setup is not available on this device.');
  }
  const { target, artifact } = resolved;
  const versionDir = join(
    options.dataRoot,
    CURSOR_RUNTIME_DIR_NAME,
    artifact.version,
  );
  const digest = await fingerprintRuntimeDirectory(
    versionDir,
    target.executables,
    options.signal,
  ).catch(() => {
    options.signal.throwIfAborted();
    throw new Error(
      'Cursor runtime verification failed. Reconnect Cursor in Settings.',
    );
  });
  if (digest !== artifact.filesSha256) {
    throw new Error(
      'Cursor runtime verification failed. Reconnect Cursor in Settings.',
    );
  }
  const launchParts = target.launch.map((name) => join(versionDir, name));
  const [command, ...prefix] = launchParts;
  if (!command) {
    throw new Error('Cursor runtime target has no launcher.');
  }
  const scratchDir = await mkdtemp(join(tmpdir(), 'canopy-cursor-account-'));
  try {
    const env = await buildAccountProbeEnvironment({
      dataRoot: options.dataRoot,
      os: options.os,
      environment: options.environment,
      scratchDir,
      egressPolicy: options.egressPolicy,
    });
    const output = await runStatusCommand(
      command,
      [...prefix, '--disable-auto-update', 'status', '--format', 'json'],
      env,
      options.os,
      options.environment,
      AbortSignal.any([
        options.signal,
        AbortSignal.timeout(STATUS_COMMAND_TIMEOUT_MS),
      ]),
    );
    const parsed = await resolveCursorSignInProbe(
      output,
      env,
      options.os,
      options.signal,
    );
    if (parsed.state === 'unknown') {
      throw new Error('Could not check the Cursor sign-in.');
    }
    return parsed.account;
  } finally {
    await cleanupScratchDirectory(scratchDir);
  }
}
