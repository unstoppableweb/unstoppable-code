import { constants as fsConstants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';

/** Documented Antigravity CLI executable names on POSIX hosts, in preference order. */
export const ANTIGRAVITY_EXECUTABLE_NAMES_POSIX = [
  'agy',
  'antigravity',
] as const;

/**
 * Documented Antigravity CLI executable names on Windows, in preference order.
 * Names the executable itself so a same-named script shim on PATH is never selected.
 */
export const ANTIGRAVITY_EXECUTABLE_NAMES_WIN32 = [
  'agy.exe',
  'antigravity.exe',
] as const;

export function antigravityExecutableNames(
  platform: string,
): readonly string[] {
  return platform === 'win32'
    ? ANTIGRAVITY_EXECUTABLE_NAMES_WIN32
    : ANTIGRAVITY_EXECUTABLE_NAMES_POSIX;
}

/** Variables a launch's supplied environment may never set. */
const HOST_OWNED_VARIABLES = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
  'ANTIGRAVITY_EXECUTABLE',
] as const;

/**
 * On Windows a supplied environment also may not move the runtime's account
 * storage, or choose the shell and system directory that run the approval
 * hook.
 */
const WINDOWS_HOST_OWNED_VARIABLES = [
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
] as const;

const REMOVED_VARIABLES = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI',
  // Neither the launching host nor workflow inputs may inject startup code
  // into the native process or its approval/deny hook.
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
] as const;

/**
 * Windows names match in any letter case, so the values the host sets itself
 * are removed in every spelling first. The remainder load code into the
 * PowerShell that runs the approval/deny hook.
 */
const WINDOWS_REMOVED_VARIABLES = [
  'ELECTRON_RUN_AS_NODE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'DOTNET_STARTUP_HOOKS',
] as const;

const REMOVED_PREFIXES = /^(LD_|DYLD_|BASH_FUNC_)/;
/** Adds the .NET runtime's profiler and configuration variables. */
const WINDOWS_REMOVED_PREFIXES =
  /^(LD_|DYLD_|BASH_FUNC_|COR_|CORECLR_|COMPLUS_)/;

export interface BuildAntigravityEnvironmentOptions {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly environment?: Readonly<Record<string, string>>;
  readonly platform: string;
  /** Additional variable names to strip before forcing host launch controls. */
  readonly extraRemovedVariables?: readonly string[];
}

/**
 * Shared qualified environment builder for Antigravity CLI launches and model
 * catalog discovery. Strips host-owned overrides, dangerous loader/auth
 * variables (including Windows case variants), deduplicates Windows
 * case-colliding keys, and always forces `ELECTRON_RUN_AS_NODE=1` and
 * `AGY_CLI_DISABLE_AUTO_UPDATE=true`.
 */
export function buildAntigravityEnvironment(
  options: BuildAntigravityEnvironmentOptions,
): Record<string, string> {
  const { platform } = options;
  const windows = platform === 'win32';
  const baseEnv = options.baseEnv ?? process.env;
  const overrides = options.environment ?? {};

  const hostOwned = new Set<string>([
    ...HOST_OWNED_VARIABLES,
    ...(windows ? WINDOWS_HOST_OWNED_VARIABLES : []),
  ]);
  const removed = new Set<string>([
    ...REMOVED_VARIABLES,
    ...(windows ? WINDOWS_REMOVED_VARIABLES : []),
    ...(options.extraRemovedVariables ?? []).map((key) =>
      windows ? key.toUpperCase() : key,
    ),
  ]);
  const prefixes = windows ? WINDOWS_REMOVED_PREFIXES : REMOVED_PREFIXES;

  const merged: Record<string, string | undefined> = {
    ...baseEnv,
    ...Object.fromEntries(
      Object.entries(overrides).filter(
        ([key]) => !hostOwned.has(key.toUpperCase()),
      ),
    ),
  };

  const env: Record<string, string> = {};
  const seenWindowsKeys = new Map<string, string>();

  for (const [rawKey, value] of Object.entries(merged)) {
    if (
      value === undefined ||
      rawKey === '' ||
      /[=\0]/.test(rawKey) ||
      value.includes('\0')
    ) {
      continue;
    }
    const normalized = windows ? rawKey.toUpperCase() : rawKey;
    if (removed.has(normalized) || prefixes.test(normalized)) {
      continue;
    }
    if (windows) {
      let targetKey = rawKey;
      if (normalized === 'ANTIGRAVITY_EXECUTABLE') {
        targetKey = 'ANTIGRAVITY_EXECUTABLE';
        // Preserve the first seen canonical spelling if already set.
        if (seenWindowsKeys.has(normalized)) continue;
      } else {
        const existingKey = seenWindowsKeys.get(normalized);
        if (existingKey !== undefined && existingKey !== targetKey) {
          // Prefer uppercase PATH if both Path and PATH exist; otherwise the
          // later entry supersedes the earlier spelling.
          if (normalized === 'PATH' && existingKey === 'PATH') {
            continue;
          }
          delete env[existingKey];
        }
      }
      seenWindowsKeys.set(normalized, targetKey);
      env[targetKey] = value;
    } else {
      env[rawKey] = value;
    }
  }

  // Vendor CLI mode, not Canopy's Electron; unaffected by Canopy's fuse.
  env.ELECTRON_RUN_AS_NODE = '1';
  // The pinned runtime must not replace itself outside Canopy's qualification.
  // Neither the host nor workflow inputs may re-enable Google's self-update.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return env;
}

/**
 * Merges narrowly scoped trusted discovery inputs (`PATH` and
 * `ANTIGRAVITY_EXECUTABLE`) from the launching desktop peer onto the daemon's
 * own environment without accepting any other variables.
 */
export function mergeTrustedAntigravityDiscoveryEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  executionEnv: Readonly<Record<string, string>> | undefined,
  platform: string,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...baseEnv };
  if (!executionEnv) return merged;
  const windows = platform === 'win32';

  let trustedPath: string | undefined;
  let trustedOverride: string | undefined;

  for (const [key, value] of Object.entries(executionEnv)) {
    if (typeof value !== 'string' || value.includes('\0')) continue;
    const normalized = windows ? key.toUpperCase() : key;
    if (normalized === 'PATH' && value.length > 0) {
      if (trustedPath === undefined || key === 'PATH') {
        trustedPath = value;
      }
    } else if (
      normalized === 'ANTIGRAVITY_EXECUTABLE' &&
      value.trim().length > 0
    ) {
      if (trustedOverride === undefined || key === 'ANTIGRAVITY_EXECUTABLE') {
        trustedOverride = value.trim();
      }
    }
  }

  if (trustedPath !== undefined) {
    if (windows) {
      for (const key of Object.keys(merged)) {
        if (key.toUpperCase() === 'PATH') delete merged[key];
      }
    }
    merged.PATH = trustedPath;
  }
  if (trustedOverride !== undefined) {
    if (windows) {
      for (const key of Object.keys(merged)) {
        if (key.toUpperCase() === 'ANTIGRAVITY_EXECUTABLE') delete merged[key];
      }
    }
    merged.ANTIGRAVITY_EXECUTABLE = trustedOverride;
  }

  return merged;
}

async function isRegularExecutableFile(
  filePath: string,
  platform: string,
): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(
      filePath,
      platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Shared binary lookup matching `resolveInstalledBinaryPath`:
 * - When `override` is set, resolves ONLY that absolute executable (via
 *   `realpath` + regular-file + executable check) and never falls back to PATH.
 * - Otherwise searches `PATH` (in `names` preference order, then PATH entry
 *   order) for a regular executable file.
 */
export async function findAntigravityBinaryOnPath(
  names: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  override: string | undefined,
  platform: string,
): Promise<string | undefined> {
  const pathOps = platform === 'win32' ? win32 : posix;
  const trimmedOverride = override?.trim();
  if (trimmedOverride) {
    if (!pathOps.isAbsolute(trimmedOverride)) return undefined;
    try {
      const resolved = await realpath(trimmedOverride);
      if (!(await isRegularExecutableFile(resolved, platform))) {
        return undefined;
      }
      return resolved;
    } catch {
      return undefined;
    }
  }

  const pathEnv =
    platform === 'win32' ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? '');
  const delimiter = platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(delimiter).filter((dir) => dir.length > 0);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = pathOps.join(dir, name);
      if (await isRegularExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return undefined;
}

export interface ResolveAntigravityExecutablePolicyOptions {
  readonly platform: string;
  readonly version: string;
  readonly platformSupported: boolean;
  readonly signal?: AbortSignal;
  /**
   * Resolves the managed copy first. Returns the verified executable path, an
   * `Error` if a present managed copy failed integrity/type checks, or
   * `undefined` if no managed copy is installed.
   */
  readonly resolveManaged: (
    signal: AbortSignal | undefined,
  ) => Promise<string | Error | undefined>;
  /** Sanitized environment used to read `ANTIGRAVITY_EXECUTABLE` and `PATH`. */
  readonly searchEnv: () => Readonly<Record<string, string | undefined>>;
  readonly findBinary?: (
    names: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    override: string | undefined,
    platform: string,
  ) => Promise<string | undefined>;
}

/**
 * Shared Antigravity executable resolution policy:
 * 1. Verified managed copy first.
 * 2. `ANTIGRAVITY_EXECUTABLE` override (never falls back to PATH if set and invalid).
 * 3. PATH lookup for `agy` / `antigravity` (`agy.exe` / `antigravity.exe` on Windows).
 */
export async function resolveAntigravityExecutablePolicy(
  options: ResolveAntigravityExecutablePolicyOptions,
): Promise<string> {
  if (!options.platformSupported) {
    throw new Error(
      'Google subscription chats are available on macOS and Linux (x64 and arm64) and Windows x64.',
    );
  }
  options.signal?.throwIfAborted();
  const managed = await options.resolveManaged(options.signal);
  if (typeof managed === 'string') return managed;
  options.signal?.throwIfAborted();

  const env = options.searchEnv();
  const override = env.ANTIGRAVITY_EXECUTABLE?.trim();
  const findBinary = options.findBinary ?? findAntigravityBinaryOnPath;
  const executable = await findBinary(
    antigravityExecutableNames(options.platform),
    env,
    override,
    options.platform,
  );
  if (executable) return executable;
  if (options.platform === 'win32' && managed instanceof Error) {
    throw managed;
  }
  if (override) {
    throw new Error(
      'The selected Antigravity executable is unavailable. Choose an installed Antigravity CLI.',
    );
  }
  throw new Error(
    `Install Antigravity CLI ${options.version} from Settings, then refresh Google models.`,
  );
}
