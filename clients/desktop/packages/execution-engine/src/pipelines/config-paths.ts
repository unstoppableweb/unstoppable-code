import {
  execFileLoginShellProbe,
  type LoginShellProbe,
} from './login-shell-probe';
export type { LoginShellProbe } from './login-shell-probe';
import { constants, existsSync, realpathSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { resolveBundledBinDirectory } from '@canopy/core-platform/packaged-runtime';
import { getGitExecutableDetectionMode } from '@canopy/protocol/git-executable';
import { BRAND } from '@canopy/brand/current';
import { getBrandEnv } from '../brand/env';
import { sanitizeEnvVars } from '../lib/mcp-security';
import {
  PROJECT_ACTIONS_FOLDER,
  PROJECT_PIPELINES_FOLDER,
} from '../lib/project-config-folders';
import { stripHostChildEnvironment } from '@canopy/core-runtime/user-environment';
import { getCanopyDataDir, getCanopyRuntimeMode } from '../canopy-paths';
import { findExecutableOnPath } from '../node/lib/path-lookup';
import { applyLocalOnlyChildEnv } from '../node/local-only-build';
import { applyLoopbackProxyBypass } from '../node/loopback-proxy-bypass';
import type { ResolveEnvironmentRequest } from '../types/user-environment';
import type { SecureStorageFailureCode } from '../types/secure-storage';

const LOGIN_SHELL_PATH_TTL_MS = 5 * 60_000;
const MACOS_DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const LINUX_DEFAULT_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const LINUX_PATH_MARKER = '__CANOPY_LOGIN_PATH__';

export const CANOPY_ENV_ENHANCED_MARKER = 'CANOPY_ENV_ENHANCED';

let cachedLoginShellPath: string | undefined;
let cachedLoginShellPathAt = 0;
let claudeModAdmissionEnabled = false;

type UserEnvironmentInjector = (
  context?: ResolveEnvironmentRequest,
) => Record<string, string>;
let userEnvironmentInjector: UserEnvironmentInjector | null = null;

type SecretsEnvInjector = () => Record<string, string>;
let secretsEnvInjector: SecretsEnvInjector | null = null;

function withExeOnWindows(name: string): string {
  return hostOperatingSystem() === 'win32' ? `${name}.exe` : name;
}

export const BUNDLED_BINARY_MEMBERS = [
  'claude',
  'codex',
  'codex-code-mode-host',
  'gh',
  'rg',
  'rtk',
] as const;

export type BundledBinaryMember = (typeof BUNDLED_BINARY_MEMBERS)[number];

export function getBundledBinaryMember(
  command: string,
): BundledBinaryMember | undefined {
  return BUNDLED_BINARY_MEMBERS.find(
    (member) => command === member || command === withExeOnWindows(member),
  );
}

export type BundledBinaryStatus =
  | 'override'
  | 'bundled'
  | 'missing'
  | 'host-fallback'
  | 'unbundled';

export interface BundledBinaryResolution {
  member: BundledBinaryMember;
  status: BundledBinaryStatus;
  path: string;
}

export async function resolveInstalledBinaryPath(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  override?: string,
): Promise<string | undefined> {
  if (override) {
    if (!path.isAbsolute(override)) return undefined;
    try {
      const executable = await realpath(override);
      if (!(await stat(executable)).isFile()) return undefined;
      await access(executable, constants.X_OK);
      return executable;
    } catch {
      return undefined;
    }
  }
  for (const name of names) {
    const executable = findExecutableOnPath(name, env.PATH ?? '');
    if (executable) return executable;
  }
  return undefined;
}

interface BundledBinaryLocation {
  source: 'override' | 'bundle' | 'host-fallback' | 'unbundled';
  path: string;
}

type OverridableBundledBinaryMember = Exclude<
  BundledBinaryMember,
  'codex-code-mode-host'
>;

const BUNDLED_BINARY_OVERRIDE_ENV: Record<
  OverridableBundledBinaryMember,
  { brandSuffix: string; executableEnv: string }
> = {
  claude: {
    brandSuffix: 'CLAUDE_BINARY_PATH',
    executableEnv: 'CLAUDE_CODE_EXECUTABLE',
  },
  codex: {
    brandSuffix: 'CODEX_BINARY_PATH',
    executableEnv: 'CODEX_EXECUTABLE',
  },
  gh: { brandSuffix: 'GH_BINARY_PATH', executableEnv: 'GH_EXECUTABLE' },
  rg: { brandSuffix: 'RG_BINARY_PATH', executableEnv: 'RG_EXECUTABLE' },
  rtk: { brandSuffix: 'RTK_BINARY_PATH', executableEnv: 'RTK_EXECUTABLE' },
};

export function getBundledBinaryOverride(
  member: OverridableBundledBinaryMember,
): string | undefined {
  const { brandSuffix, executableEnv } = BUNDLED_BINARY_OVERRIDE_ENV[member];
  return (
    getBrandEnv(process.env, brandSuffix) ?? getTrimmedEnvVar(executableEnv)
  );
}

function findDevHostProviderFallback(
  executableName: string,
  bundledPath: string,
  probeOnly: boolean,
): string | undefined {
  if (
    !isDevRuntime() ||
    hostOperatingSystem() === 'linux' ||
    existsSync(bundledPath)
  ) {
    return undefined;
  }
  return (
    findExecutableOnPath(
      executableName,
      probeOnly ? getLoginShellPathSnapshot() : getLoginShellPath(),
      { rejectInvalid: probeOnly },
    ) ?? undefined
  );
}

function locateBundledBinary(
  member: BundledBinaryMember,
  probeOnly = false,
): BundledBinaryLocation {
  if (member === 'codex-code-mode-host') {
    const codex = locateBundledBinary('codex', probeOnly);
    return {
      source: codex.source,
      path: path.join(path.dirname(codex.path), withExeOnWindows(member)),
    };
  }

  const override = getBundledBinaryOverride(member);
  if (override) {
    return { source: 'override', path: override };
  }

  const executableName = withExeOnWindows(member);
  const binDir = getBundledBinDir();
  if (!binDir) {
    return { source: 'unbundled', path: executableName };
  }

  const bundledPath = path.join(binDir, executableName);
  const hostFallback =
    member === 'claude' || member === 'codex'
      ? findDevHostProviderFallback(executableName, bundledPath, probeOnly)
      : undefined;
  return hostFallback
    ? { source: 'host-fallback', path: hostFallback }
    : { source: 'bundle', path: bundledPath };
}

export function resolveBundledBinary(
  member: BundledBinaryMember,
  options?: { probeOnly: boolean },
): BundledBinaryResolution {
  const location = locateBundledBinary(member, options?.probeOnly);
  if (location.source !== 'bundle') {
    return { member, status: location.source, path: location.path };
  }
  return {
    member,
    status: existsSync(location.path) ? 'bundled' : 'missing',
    path: location.path,
  };
}

export function listMissingBundledBinaries(): BundledBinaryResolution[] {
  return BUNDLED_BINARY_MEMBERS.map((member) =>
    resolveBundledBinary(member),
  ).filter(({ status }) => status === 'missing');
}

function getTrimmedEnvVar(name: string): string | undefined {
  const value = process.env[name];
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function getBundledResourcesDirOverride(): string | undefined {
  const overridePath = getBrandEnv(process.env, 'BUNDLED_RESOURCES_DIR');
  if (!overridePath || !path.isAbsolute(overridePath)) {
    return undefined;
  }

  return overridePath;
}

function getPipelineBundledBinDirOverride(): string | undefined {
  const overridePath =
    getBrandEnv(process.env, 'CLAUDE_BINARY_PATH') ??
    getBrandEnv(process.env, 'CODEX_BINARY_PATH') ??
    getBrandEnv(process.env, 'GH_BINARY_PATH') ??
    getBrandEnv(process.env, 'RTK_BINARY_PATH') ??
    getBrandEnv(process.env, 'RG_BINARY_PATH');

  if (!overridePath || !path.isAbsolute(overridePath)) {
    return undefined;
  }

  return path.dirname(overridePath);
}

let loginShellPathRefreshInFlight: Promise<void> | null = null;
let loginShellPathGeneration = 0;

export function isLinuxLoginShellPathSupported(): boolean {
  return (
    getGitExecutableDetectionMode(hostOperatingSystem() ?? '', process.arch) ===
    'linux'
  );
}

function getLoginShellPathFallback(): string {
  return (
    process.env.PATH ||
    (isLinuxLoginShellPathSupported() ? LINUX_DEFAULT_PATH : MACOS_DEFAULT_PATH)
  );
}

export function getLinuxProbeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toUpperCase();
    if (
      value !== undefined &&
      !name.startsWith('LD_') &&
      !name.startsWith('DYLD_') &&
      !name.startsWith('BASH_FUNC_') &&
      ![
        'BASH_ENV',
        'ENV',
        'SHELLOPTS',
        'BASHOPTS',
        'GCONV_PATH',
        'GLIBC_TUNABLES',
      ].includes(name)
    ) {
      env[key] = value;
    }
  }
  return sanitizeEnvVars(env);
}

let loginShellProbe: LoginShellProbe = execFileLoginShellProbe;

export function setLoginShellProbe(probe: LoginShellProbe | undefined): void {
  loginShellProbe = probe ?? execFileLoginShellProbe;
}

function processEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  return env;
}

function runLinuxShellProbe(
  file: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
  maxBuffer: number,
): Promise<string | undefined> {
  return loginShellProbe({ file, args, env, timeoutMs, maxBuffer }).catch(
    () => undefined,
  );
}

async function isExecutableLinuxShell(
  shell: string,
  generation: number,
): Promise<boolean> {
  if (!path.posix.isAbsolute(shell) || /[\0\r\n]/.test(shell)) return false;
  try {
    const shellStat = await stat(shell);
    if (generation !== loginShellPathGeneration || !shellStat.isFile())
      return false;
    await access(shell, constants.X_OK);
    return generation === loginShellPathGeneration;
  } catch {
    return false;
  }
}

async function getLinuxAccountShell(
  env: Record<string, string>,
): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0)
    return undefined;
  const output = await runLinuxShellProbe(
    '/usr/bin/getent',
    ['passwd', String(uid)],
    env,
    1000,
    16 * 1024,
  );
  const records = output?.trim().split('\n');
  if (records?.length !== 1) return undefined;
  const fields = records[0].split(':');
  return fields.length === 7 && fields[2] === String(uid)
    ? fields[6]
    : undefined;
}

export async function resolveLinuxAccountShell(): Promise<string | undefined> {
  if (!isLinuxLoginShellPathSupported()) return undefined;
  try {
    return await getLinuxAccountShell(getLinuxProbeEnv());
  } catch {
    return undefined;
  }
}

async function resolveLinuxLoginShellPath(
  generation: number,
): Promise<string | undefined> {
  const env = getLinuxProbeEnv();
  const shell = process.env.SHELL?.trim() || (await getLinuxAccountShell(env));
  if (generation !== loginShellPathGeneration) return undefined;
  const candidates =
    shell && shell !== '/bin/bash' ? [shell, '/bin/bash'] : ['/bin/bash'];
  for (const candidate of candidates) {
    const executable = await isExecutableLinuxShell(candidate, generation);
    if (generation !== loginShellPathGeneration) return undefined;
    if (!executable) continue;
    const output = await runLinuxShellProbe(
      candidate,
      ['-lic', `exec /usr/bin/printf '${LINUX_PATH_MARKER}%s\\n' "$PATH"`],
      env,
      10_000,
      64 * 1024,
    );
    if (generation !== loginShellPathGeneration) return undefined;
    if (output === undefined) continue;
    const markerAt = output.lastIndexOf(LINUX_PATH_MARKER);
    if (markerAt < 0) continue;
    const value = output
      .slice(markerAt + LINUX_PATH_MARKER.length)
      .split('\n')[0]
      .replace(/\r$/, '');
    if (value.trim().length > 0 && !/[\0\r]/.test(value)) return value;
  }
  return undefined;
}

function startLoginShellPathRefresh(): Promise<void> {
  if (loginShellPathRefreshInFlight) {
    return loginShellPathRefreshInFlight;
  }
  const fallback = getLoginShellPathFallback();
  const generation = loginShellPathGeneration;
  if (isLinuxLoginShellPathSupported()) {
    loginShellPathRefreshInFlight = resolveLinuxLoginShellPath(generation)
      .catch(() => undefined)
      .then((resolved): void => {
        if (generation !== loginShellPathGeneration) return;
        cachedLoginShellPath = resolved ?? cachedLoginShellPath ?? fallback;
        cachedLoginShellPathAt = Date.now();
        loginShellPathRefreshInFlight = null;
      });
    return loginShellPathRefreshInFlight;
  }
  const shell = process.env.SHELL || '/bin/zsh';
  loginShellPathRefreshInFlight = loginShellProbe({
    file: shell,
    args: ['-lic', 'exec /usr/bin/printf \'%s\\n\' "$PATH"'],
    env: processEnvironment(),
    timeoutMs: 10_000,
    maxBuffer: 1024 * 1024,
  })
    .catch(() => undefined)
    .then((stdout): void => {
      if (generation !== loginShellPathGeneration) return;
      loginShellPathRefreshInFlight = null;
      if (stdout === undefined) {
        cachedLoginShellPath = cachedLoginShellPath ?? fallback;
      } else {
        const lines = stdout
          .split('\n')
          .filter((line) => line.trim().length > 0);
        const resolved = lines.length > 0 ? lines[lines.length - 1].trim() : '';
        cachedLoginShellPath =
          resolved.length > 0 ? resolved : (cachedLoginShellPath ?? fallback);
      }
      cachedLoginShellPathAt = Date.now();
    });
  return loginShellPathRefreshInFlight;
}

export function getLoginShellPath(): string {
  if (hostOperatingSystem() !== 'darwin' && !isLinuxLoginShellPathSupported()) {
    return process.env.PATH ?? '';
  }

  const expired =
    cachedLoginShellPath === undefined ||
    Date.now() - cachedLoginShellPathAt >= LOGIN_SHELL_PATH_TTL_MS;
  if (expired) {
    void startLoginShellPathRefresh();
  }
  return getLoginShellPathSnapshot();
}

export function getLoginShellPathSnapshot(): string {
  if (hostOperatingSystem() !== 'darwin' && !isLinuxLoginShellPathSupported()) {
    return process.env.PATH ?? '';
  }
  return cachedLoginShellPath ?? getLoginShellPathFallback();
}

export async function prewarmLoginShellPath(options?: {
  force?: boolean;
}): Promise<void> {
  if (hostOperatingSystem() !== 'darwin' && !isLinuxLoginShellPathSupported()) {
    return;
  }
  if (
    !options?.force &&
    cachedLoginShellPath !== undefined &&
    Date.now() - cachedLoginShellPathAt < LOGIN_SHELL_PATH_TTL_MS
  ) {
    return;
  }
  await startLoginShellPathRefresh();
}

export function resetLoginShellPathCache(): void {
  loginShellPathGeneration += 1;
  cachedLoginShellPath = undefined;
  cachedLoginShellPathAt = 0;
  loginShellPathRefreshInFlight = null;
}

export function registerUserEnvironmentInjector(
  injector: UserEnvironmentInjector | null,
): void {
  userEnvironmentInjector = injector;
  noteSpawnEnvironmentInjectorOutcome('user-environment', false);
}

export type SpawnEnvironmentSource = 'github-pat' | 'user-environment';

export type SpawnEnvironmentFailureCode =
  | Extract<
      SecureStorageFailureCode,
      | 'SECURE_STORAGE_READ_UNAVAILABLE'
      | 'SECURE_STORAGE_PROBE_FAILED'
      | 'SECURE_STORAGE_DECRYPT_FAILED'
    >
  | 'read_failed'
  | 'invalid_data'
  | 'injector_threw';

export interface SpawnEnvironmentFailure {
  readonly source: SpawnEnvironmentSource;
  readonly code: SpawnEnvironmentFailureCode;
  readonly firstAttempt: boolean;
}

export type SpawnEnvironmentFailureReporter = (
  failure: SpawnEnvironmentFailure,
) => boolean;

const SPAWN_ENVIRONMENT_REPORT_RETRY_MS = 60_000;
const SPAWN_ENVIRONMENT_REPORTS_PER_SOURCE_MAX = 10;

interface SpawnEnvironmentFailureState {
  reported: boolean;
  attempted: boolean;
  lastUnrecordedAttemptAt: number | null;
  recordedReports: number;
  injectorThrowing: boolean;
}

function initialSpawnEnvironmentFailureState(): SpawnEnvironmentFailureState {
  return {
    reported: false,
    attempted: false,
    lastUnrecordedAttemptAt: null,
    recordedReports: 0,
    injectorThrowing: false,
  };
}

let spawnEnvironmentFailureReporter: SpawnEnvironmentFailureReporter | null =
  null;
const spawnEnvironmentFailureStates: Record<
  SpawnEnvironmentSource,
  SpawnEnvironmentFailureState
> = {
  'github-pat': initialSpawnEnvironmentFailureState(),
  'user-environment': initialSpawnEnvironmentFailureState(),
};

export function registerSpawnEnvironmentFailureReporter(
  reporter: SpawnEnvironmentFailureReporter | null,
): void {
  spawnEnvironmentFailureReporter = reporter;
}

export function noteSpawnEnvironmentFailure(
  source: SpawnEnvironmentSource,
  code: SpawnEnvironmentFailureCode,
): void {
  const reporter = spawnEnvironmentFailureReporter;
  const state = spawnEnvironmentFailureStates[source];
  if (
    reporter === null ||
    state.reported ||
    state.recordedReports >= SPAWN_ENVIRONMENT_REPORTS_PER_SOURCE_MAX
  )
    return;
  const now = Date.now();
  if (state.lastUnrecordedAttemptAt !== null) {
    const sinceUnrecorded = now - state.lastUnrecordedAttemptAt;
    if (
      sinceUnrecorded >= 0 &&
      sinceUnrecorded < SPAWN_ENVIRONMENT_REPORT_RETRY_MS
    )
      return;
  }
  const firstAttempt = !state.attempted;
  state.attempted = true;
  state.lastUnrecordedAttemptAt = now;
  let recorded = false;
  try {
    recorded = reporter({ source, code, firstAttempt });
  } catch {}
  if (!recorded) return;
  state.lastUnrecordedAttemptAt = null;
  state.reported = true;
  state.recordedReports += 1;
}

export function noteSpawnEnvironmentSuccess(
  source: SpawnEnvironmentSource,
): void {
  const state = spawnEnvironmentFailureStates[source];
  if (state.injectorThrowing) return;
  state.reported = false;
  state.attempted = false;
}

function noteSpawnEnvironmentInjectorOutcome(
  source: SpawnEnvironmentSource,
  threw: boolean,
): void {
  spawnEnvironmentFailureStates[source].injectorThrowing = threw;
  if (threw) noteSpawnEnvironmentFailure(source, 'injector_threw');
}

function getUserEnvironmentForSpawn(
  context?: ResolveEnvironmentRequest,
): Record<string, string> {
  if (!userEnvironmentInjector) {
    return {};
  }
  let environment: Record<string, string>;
  try {
    environment = userEnvironmentInjector(context);
  } catch {
    noteSpawnEnvironmentInjectorOutcome('user-environment', true);
    return {};
  }
  noteSpawnEnvironmentInjectorOutcome('user-environment', false);
  return environment;
}

export function registerSecretsEnvInjector(
  injector: SecretsEnvInjector | null,
): void {
  secretsEnvInjector = injector;
  noteSpawnEnvironmentInjectorOutcome('github-pat', false);
}

function getSecretsForSpawn(): Record<string, string> {
  if (!secretsEnvInjector) {
    return {};
  }
  let secrets: Record<string, string>;
  try {
    secrets = secretsEnvInjector();
  } catch {
    noteSpawnEnvironmentInjectorOutcome('github-pat', true);
    return {};
  }
  noteSpawnEnvironmentInjectorOutcome('github-pat', false);
  return secrets;
}

function isDevRuntime(): boolean {
  return getCanopyRuntimeMode() === 'dev';
}

function findDevResourcesDir(startPath: string): string | undefined {
  let current = path.resolve(startPath);

  while (true) {
    const brandedResourcesDir = path.join(
      current,
      '.cache',
      'brand',
      BRAND.id,
      'resources',
    );
    if (hasBundledResources(brandedResourcesDir)) {
      return brandedResourcesDir;
    }

    const workspaceResourcesDir = path.join(
      current,
      'packages',
      'desktop-shared',
      'resources',
    );
    if (hasBundledResources(workspaceResourcesDir)) {
      return workspaceResourcesDir;
    }

    const packageResourcesDir = path.join(current, 'resources');
    if (hasBundledResources(packageResourcesDir)) {
      return packageResourcesDir;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function getDevResourcesDir(): string {
  const workspaceResourcesDir =
    process.env.JEST_WORKER_ID !== undefined
      ? findWorkspaceResourcesDirFallback(process.cwd())
      : undefined;
  return (
    workspaceResourcesDir ??
    findDevResourcesDir(process.cwd()) ??
    path.resolve(process.cwd(), 'packages', 'desktop-shared', 'resources')
  );
}

function getResolvedExecPath(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

function hasBundledResources(candidateDir: string): boolean {
  return (
    existsSync(path.join(candidateDir, 'pipelines')) ||
    existsSync(path.join(candidateDir, 'actions')) ||
    existsSync(path.join(candidateDir, 'skills')) ||
    existsSync(path.join(candidateDir, 'plugins'))
  );
}

function findWorkspaceResourcesDirFallback(
  startPath: string,
): string | undefined {
  let current = path.resolve(startPath);

  while (true) {
    const workspaceResourcesDir = path.join(
      current,
      'packages',
      'desktop-shared',
      'resources',
    );
    if (hasBundledResources(workspaceResourcesDir)) {
      return workspaceResourcesDir;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function getBundledResourcesDir(): string {
  const overridePath = getBundledResourcesDirOverride();
  if (overridePath) {
    return overridePath;
  }

  if (isDevRuntime()) {
    return getDevResourcesDir();
  }

  if (typeof process.resourcesPath === 'string') {
    return process.resourcesPath;
  }

  const execDir = path.dirname(getResolvedExecPath());
  const parentDir = path.resolve(execDir, '..');
  if (
    path.basename(execDir) === 'cli' &&
    path.basename(parentDir) === 'Resources' &&
    hasBundledResources(parentDir)
  ) {
    return parentDir;
  }

  if (process.env.JEST_WORKER_ID !== undefined) {
    const workspaceResourcesDir = findWorkspaceResourcesDirFallback(
      process.cwd(),
    );
    if (workspaceResourcesDir) {
      return workspaceResourcesDir;
    }
  }

  return path.resolve(execDir, 'resources');
}

export function getUserPipelinesDir(): string {
  return path.join(getCanopyDataDir(), 'pipelines');
}

export function getUserPipelineIndexPath(): string {
  return path.join(getUserPipelinesDir(), 'index.json');
}

export function getBundledPipelinesDir(): string {
  return path.join(getBundledResourcesDir(), 'pipelines');
}

function getCliStagedCodeGraphDir(): string | undefined {
  if (isDevRuntime() || typeof process.resourcesPath === 'string') {
    return undefined;
  }

  const execDir = path.dirname(getResolvedExecPath());
  const siblingCandidate = path.join(execDir, 'resources', 'code-graph');
  if (existsSync(siblingCandidate)) {
    return siblingCandidate;
  }

  return undefined;
}

export function getBundledCodeGraphDir(): string {
  const cliStagedDir = getCliStagedCodeGraphDir();
  if (cliStagedDir) {
    return cliStagedDir;
  }
  return path.join(getBundledResourcesDir(), 'code-graph');
}

let packagedActionsDirResolver: (() => string | undefined) | undefined;

export function installPackagedActionsDirResolver(
  resolver: () => string | undefined,
): void {
  packagedActionsDirResolver = resolver;
}

export function getBundledActionsDir(): string {
  const isSettled =
    getBundledResourcesDirOverride() !== undefined ||
    isDevRuntime() ||
    typeof process.resourcesPath === 'string';
  return (
    (isSettled ? undefined : packagedActionsDirResolver?.()) ??
    path.join(getBundledResourcesDir(), 'actions')
  );
}

export function getBundledPluginsDir(): string {
  return path.join(getBundledResourcesDir(), 'plugins');
}

export function getBundledClaudePluginMarketplaceManifestPath(): string {
  return path.join(
    getBundledPluginsDir(),
    '.claude-plugin',
    'marketplace.json',
  );
}

export function getBundledCodexPluginMarketplaceManifestPath(): string {
  return path.join(
    getBundledPluginsDir(),
    '.agents',
    'plugins',
    'marketplace.json',
  );
}

export function hasBundledPlugins(): boolean {
  return (
    existsSync(getBundledClaudePluginMarketplaceManifestPath()) ||
    existsSync(getBundledCodexPluginMarketplaceManifestPath())
  );
}

export function getBundledBinDir(): string {
  const pipelineOverride = getPipelineBundledBinDirOverride();
  if (pipelineOverride) {
    return pipelineOverride;
  }

  const operatingSystem = hostOperatingSystem();
  if (!operatingSystem) {
    return '';
  }

  return resolveBundledBinDirectory({
    platform: operatingSystem,
    arch: process.arch,
    isDev: isDevRuntime(),
    resourcesPath:
      typeof process.resourcesPath === 'string'
        ? process.resourcesPath
        : undefined,
    execPath: getResolvedExecPath(),
    cwd: process.cwd(),
    siblingBinDirExists: (candidate) => existsSync(candidate),
  });
}

export function getBundledCanopyCliPath(): string {
  if (isDevRuntime()) {
    return path.resolve(
      process.cwd(),
      'dist',
      'cli',
      withExeOnWindows(BRAND.cliName),
    );
  }

  if (typeof process.resourcesPath === 'string') {
    return path.join(
      process.resourcesPath,
      'cli',
      withExeOnWindows(BRAND.cliName),
    );
  }

  return getResolvedExecPath();
}

export interface GetEnhancedEnvOptions {
  includeCanopySecrets?: boolean;
  environment?: ResolveEnvironmentRequest | false;
}

export function filterChildEnvironment(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  stripHostChildEnvironment(
    env,
    BRAND.environment.prefixes,
    claudeModAdmissionEnabled,
    hostOperatingSystem() === 'win32',
  );
  return env;
}

export function setClaudeModAdmissionEnabled(enabled: boolean): void {
  claudeModAdmissionEnabled = enabled;
}

const STARTUP_ENVIRONMENT_SLOT = Symbol.for('canopy.startupEnvironment');

const LIBRARY_INJECTED_ENV_NAMES = ['NoDefaultCurrentDirectoryInExePath'];

let startupLibraryInjectedEnvironment:
  | { recorded: object; environment: Readonly<Record<string, string>> }
  | undefined;

function readStartupLibraryInjectedEnvironment():
  | Readonly<Record<string, string>>
  | undefined {
  const recorded: unknown = Reflect.get(globalThis, STARTUP_ENVIRONMENT_SLOT);
  if (typeof recorded !== 'object' || recorded === null) return undefined;
  if (startupLibraryInjectedEnvironment?.recorded === recorded) {
    return startupLibraryInjectedEnvironment.environment;
  }
  const names = new Set(
    LIBRARY_INJECTED_ENV_NAMES.map((name) => name.toLowerCase()),
  );
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(recorded)) {
    if (typeof value === 'string' && names.has(key.toLowerCase())) {
      environment[key] = value;
    }
  }
  if (Object.isFrozen(recorded)) {
    startupLibraryInjectedEnvironment = { recorded, environment };
  }
  return environment;
}

function envKeysNamed(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string[] {
  if (process.platform !== 'win32') {
    return Object.prototype.hasOwnProperty.call(env, name) ? [name] : [];
  }
  const lowerName = name.toLowerCase();
  return Object.keys(env).filter((key) => key.toLowerCase() === lowerName);
}

function restoreLibraryInjectedEnvironment(
  env: Record<string, string | undefined>,
  configured: Readonly<Record<string, string>> = {},
): Record<string, string | undefined> {
  const startup = readStartupLibraryInjectedEnvironment();
  if (!startup) return env;
  for (const name of LIBRARY_INJECTED_ENV_NAMES) {
    if (envKeysNamed(configured, name).length > 0) continue;
    for (const key of envKeysNamed(env, name)) delete env[key];
    for (const key of envKeysNamed(startup, name)) env[key] = startup[key];
  }
  return env;
}

export function restoreStartupEnvironmentForRelaunch(): void {
  restoreLibraryInjectedEnvironment(process.env);
}

const ENVIRONMENT_WRITES_SLOT = Symbol.for('canopy.environmentWrites');

let processEnvironmentCopy:
  | {
      tracker: object;
      writes: number;
      environment: Readonly<Record<string, string | undefined>>;
    }
  | undefined;

function currentProcessEnvironment(): Readonly<
  Record<string, string | undefined>
> {
  const tracker: unknown = Reflect.get(globalThis, ENVIRONMENT_WRITES_SLOT);
  if (
    typeof tracker !== 'object' ||
    tracker === null ||
    !('environment' in tracker) ||
    tracker.environment !== process.env ||
    !('writes' in tracker) ||
    typeof tracker.writes !== 'number'
  ) {
    return process.env;
  }
  if (
    processEnvironmentCopy?.tracker !== tracker ||
    processEnvironmentCopy.writes !== tracker.writes
  ) {
    processEnvironmentCopy = {
      tracker,
      writes: tracker.writes,
      environment: { ...process.env },
    };
  }
  return processEnvironmentCopy.environment;
}

export function getEnhancedEnv(
  options: GetEnhancedEnvOptions = {},
): Record<string, string | undefined> {
  const includeCanopySecrets = options.includeCanopySecrets !== false;
  const binDir = getBundledBinDir();
  const basePath = getLoginShellPath();
  const pathValue = binDir
    ? basePath
      ? `${binDir}${path.delimiter}${basePath}`
      : binDir
    : basePath;

  const hasLocalInjectors =
    userEnvironmentInjector !== null || secretsEnvInjector !== null;

  if (process.env[CANOPY_ENV_ENHANCED_MARKER] === '1' && !hasLocalInjectors) {
    return applyLoopbackProxyBypass(
      applyLocalOnlyChildEnv(
        filterChildEnvironment(
          restoreLibraryInjectedEnvironment({
            ...currentProcessEnvironment(),
            PATH: pathValue,
          }),
        ),
      ),
    );
  }

  const userEnvironment =
    options.environment === false
      ? {}
      : getUserEnvironmentForSpawn(options.environment);
  const secrets = includeCanopySecrets ? getSecretsForSpawn() : {};
  return applyLoopbackProxyBypass(
    applyLocalOnlyChildEnv(
      filterChildEnvironment(
        restoreLibraryInjectedEnvironment(
          {
            ...currentProcessEnvironment(),
            ...userEnvironment,
            ...secrets,
            [CANOPY_ENV_ENHANCED_MARKER]: '1',
            PATH: pathValue,
          },
          userEnvironment,
        ),
      ),
    ),
  );
}

export function getBundledClaudeBinaryPath(): string {
  return locateBundledBinary('claude').path;
}

export function getBundledCodexBinaryPath(): string {
  return locateBundledBinary('codex').path;
}

export function getBundledCodexCodeModeHostPath(): string {
  return locateBundledBinary('codex-code-mode-host').path;
}

export function getBundledGhBinaryPath(): string {
  return locateBundledBinary('gh').path;
}

export function getBundledRgBinaryPath(): string {
  return locateBundledBinary('rg').path;
}

export function getBundledRtkBinaryPath(): string {
  return locateBundledBinary('rtk').path;
}

export function getRtkDataDir(): string {
  return path.join(getCanopyDataDir(), 'rtk');
}

export function getRtkDbPath(): string {
  return path.join(getRtkDataDir(), 'history.db');
}

export function getRtkTeeDir(): string {
  return path.join(getRtkDataDir(), 'tee');
}

export function getRtkManagedEnv(): Record<string, string> {
  return {
    RTK_TELEMETRY_DISABLED: '1',
    RTK_DB_PATH: getRtkDbPath(),
    RTK_TEE_DIR: getRtkTeeDir(),
  };
}

export function getCursorRuntimeRootDir(): string {
  return path.join(getCanopyDataDir(), 'cursor-runtime');
}

export function getCursorRuntimeStateDir(): string {
  return path.join(getCanopyDataDir(), 'cursor-runtime-state');
}

export function getCopilotRuntimeReceiptsDir(): string {
  return path.join(getCanopyDataDir(), 'copilot-runtime-receipts');
}

export function getCopilotRuntimeRootDir(): string {
  return path.join(getCanopyDataDir(), 'copilot-runtime');
}

export function getOpenCodeRuntimeRootDir(): string {
  return path.join(getCanopyDataDir(), 'opencode-runtime');
}

export function getAntigravityRuntimeRootDir(): string {
  return path.join(getCanopyDataDir(), 'antigravity-runtime');
}

export function getOpenCodeRuntimeStateDir(): string {
  return path.join(getCanopyDataDir(), 'opencode-runtime-state');
}

export function getCopilotRuntimeStateDir(): string {
  return path.join(getCanopyDataDir(), 'copilot-runtime-state');
}

export function getProjectActionsDirCandidates(repoPath: string): string[] {
  return BRAND.storage.projectConfigDirNames.map((dirName) =>
    path.join(repoPath, dirName, PROJECT_ACTIONS_FOLDER),
  );
}

export function getProjectPipelinesDirCandidates(repoPath: string): string[] {
  return BRAND.storage.projectConfigDirNames.map((dirName) =>
    path.join(repoPath, dirName, PROJECT_PIPELINES_FOLDER),
  );
}

export function getProjectActionsDir(repoPath: string): string {
  return getProjectActionsDirCandidates(repoPath)[0];
}

export function getProjectPipelinesDir(repoPath: string): string {
  return getProjectPipelinesDirCandidates(repoPath)[0];
}

export function getBundledSkillsDir(): string {
  return path.join(getBundledResourcesDir(), 'skills');
}

export function getBundledSkillDir(skillName: string): string {
  return path.join(getBundledSkillsDir(), skillName);
}
