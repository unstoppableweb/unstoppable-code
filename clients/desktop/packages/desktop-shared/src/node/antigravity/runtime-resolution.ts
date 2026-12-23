import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  buildAntigravityEnvironment,
  resolveAntigravityExecutablePolicy,
} from '@canopy/core-runtime/node/agent/providers/antigravity-resolution';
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

export function antigravityEnvironment(
  environment: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return buildAntigravityEnvironment({
    baseEnv: getEnhancedEnv({
      environment: false,
      includeCanopySecrets: false,
    }),
    environment,
    platform: hostPlatformOperatingSystem(),
    extraRemovedVariables: [MCP_SERVERS_ENV],
  });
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
  return resolveAntigravityExecutablePolicy({
    platform: hostPlatformOperatingSystem(),
    version: ANTIGRAVITY_RUNTIME_VERSION,
    platformSupported: isAntigravityPlatformSupported(),
    signal: options.signal,
    resolveManaged: (signal) =>
      resolveManagedAntigravityExecutable(
        options.managedRootDir ?? getAntigravityRuntimeRootDir(),
        signal,
      ),
    searchEnv: () => antigravityEnvironment(),
    findBinary: (names, env, override) =>
      resolveInstalledBinaryPath(names, env, override),
  });
}
