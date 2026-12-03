import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { lstat } from 'node:fs/promises';
import {
  getAntigravityRuntimeRootDir,
  getEnhancedEnv,
  resolveInstalledBinaryPath,
} from '@canopy/desktop-shared/pipelines/config-paths';

import { verifyManagedExecutable } from '../managed-runtime/verification';
import {
  getAntigravityRuntimeArtifact,
  isAntigravityPlatformSupported,
  managedAntigravityExecutable,
} from './runtime-artifacts';
import { verifyAntigravityExecutable } from './runtime-integrity';
import { ANTIGRAVITY_RUNTIME_VERSION } from './runtime-metadata';

// Kept apart from runtime.ts so status readers can resolve the executable
// without loading the ESM-only ACP client that runtime.ts imports.

/** Host-routed MCP server names for this native process, one per line. */
const MCP_SERVERS_ENV = brandEnvName('ANTIGRAVITY_MCP_SERVERS');

/** Variables a launch's supplied environment may never set. */
const HOST_OWNED_VARIABLES = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
  'ANTIGRAVITY_EXECUTABLE',
];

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
];

const REMOVED_VARIABLES = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI',
  // Neither the launching host nor workflow inputs may inject startup code
  // into the native process or its force_ask approval hook.
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
];

/**
 * Windows names match in any letter case, so the values the host sets itself
 * are removed in every spelling first. The remainder load code into the
 * PowerShell that runs the approval hook.
 */
const WINDOWS_REMOVED_VARIABLES = [
  'ELECTRON_RUN_AS_NODE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  MCP_SERVERS_ENV,
  'DOTNET_STARTUP_HOOKS',
];

const REMOVED_PREFIXES = /^(LD_|DYLD_|BASH_FUNC_)/;
/** Adds the .NET runtime's profiler and configuration variables. */
const WINDOWS_REMOVED_PREFIXES =
  /^(LD_|DYLD_|BASH_FUNC_|COR_|CORECLR_|COMPLUS_)/;

export function antigravityEnvironment(
  environment: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const windows = hostPlatformOperatingSystem() === 'win32';
  const hostOwned = new Set([
    ...HOST_OWNED_VARIABLES,
    ...(windows ? WINDOWS_HOST_OWNED_VARIABLES : []),
  ]);
  const env = {
    ...getEnhancedEnv({
      environment: false,
      includeCanopySecrets: false,
    }),
    ...Object.fromEntries(
      Object.entries(environment).filter(
        ([key]) => !hostOwned.has(key.toUpperCase()),
      ),
    ),
  };
  const removed = new Set([
    ...REMOVED_VARIABLES,
    ...(windows ? WINDOWS_REMOVED_VARIABLES : []),
  ]);
  const prefixes = windows ? WINDOWS_REMOVED_PREFIXES : REMOVED_PREFIXES;
  for (const key of Object.keys(env)) {
    const name = windows ? key.toUpperCase() : key;
    if (
      key === '' ||
      /[=\0]/.test(key) ||
      removed.has(name) ||
      prefixes.test(name)
    ) {
      delete env[key];
    } else if (name === 'ANTIGRAVITY_EXECUTABLE' && key !== name) {
      // The copied Windows environment no longer has case-insensitive keys.
      env[name] ??= env[key];
      delete env[key];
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
 * The managed copy Canopy installed, when present and its bytes still match
 * the pinned executableSha256. A tampered or partial copy is skipped with a
 * warning so the override or PATH can still launch; cancellation propagates.
 * On Linux the launch check is this same pinned-digest check, so resolution
 * runs it through verifyAntigravityExecutable and shares its verdict per file
 * identity: the file is hashed once, not once here and again before spawn,
 * and an unchanged file is not hashed again on the next turn.
 */
async function resolveManagedAntigravityExecutable(
  rootDir: string,
  signal: AbortSignal | undefined,
): Promise<string | Error | undefined> {
  const artifact = getAntigravityRuntimeArtifact();
  if (!artifact) return undefined;
  const executable = managedAntigravityExecutable(rootDir, artifact);
  try {
    const entry = await lstat(executable);
    if (!entry.isFile() && hostPlatformOperatingSystem() === 'win32')
      return new Error(
        'The managed Antigravity CLI must be a regular file. Install it again from Settings.',
      );
  } catch {
    return undefined;
  }
  try {
    if (hostPlatformOperatingSystem() !== 'darwin')
      await verifyAntigravityExecutable(executable, signal);
    else
      await verifyManagedExecutable(
        executable,
        artifact.executableSha256,
        signal ?? new AbortController().signal,
        'Antigravity',
      );
    return executable;
  } catch (error) {
    signal?.throwIfAborted();
    const reason = error instanceof Error ? error : new Error(String(error));
    process.emitWarning(reason.message, {
      code: 'ANTIGRAVITY_MANAGED_RUNTIME_SKIPPED',
      detail: executable,
    });
    return reason;
  }
}

/**
 * Launch order: the verified managed copy, then ANTIGRAVITY_EXECUTABLE, then
 * a PATH `agy`/`antigravity`. verifyAntigravityExecutable still checks the
 * signature (macOS) or pinned digest (Linux) and the version of whichever file
 * this returns. Hosts without a pinned artifact are
 * refused here, before any lookup.
 */
export async function resolveAntigravityExecutable(
  options: { managedRootDir?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const os = hostPlatformOperatingSystem();
  if (!isAntigravityPlatformSupported())
    throw new Error(
      'Google subscription chats are available on macOS and Linux (x64 and arm64) and Windows x64.',
    );
  options.signal?.throwIfAborted();
  const managed = await resolveManagedAntigravityExecutable(
    options.managedRootDir ?? getAntigravityRuntimeRootDir(),
    options.signal,
  );
  if (typeof managed === 'string') return managed;
  const env = antigravityEnvironment();
  const override = env.ANTIGRAVITY_EXECUTABLE?.trim();
  const executable = await resolveInstalledBinaryPath(
    // Windows names the executable itself, so a same-named script shim on
    // PATH is never selected.
    os === 'win32' ? ['agy.exe', 'antigravity.exe'] : ['agy', 'antigravity'],
    env,
    override,
  );
  if (executable) return executable;
  if (os === 'win32' && managed instanceof Error) throw managed;
  if (override)
    throw new Error(
      'The selected Antigravity executable is unavailable. Choose an installed Antigravity CLI.',
    );
  throw new Error(
    `Install Antigravity CLI ${ANTIGRAVITY_RUNTIME_VERSION} from Settings, then refresh Google models.`,
  );
}
