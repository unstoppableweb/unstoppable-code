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

const MCP_SERVERS_ENV = brandEnvName('ANTIGRAVITY_MCP_SERVERS');

export function antigravityEnvironment(
  environment: Record<string, string> = {},
  baseEnvironment?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  return buildAntigravityEnvironment({
    baseEnv:
      baseEnvironment ??
      getEnhancedEnv({
        environment: false,
        includeCanopySecrets: false,
      }),
    environment,
    platform: hostPlatformOperatingSystem(),
    extraRemovedVariables: [MCP_SERVERS_ENV],
  });
}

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
