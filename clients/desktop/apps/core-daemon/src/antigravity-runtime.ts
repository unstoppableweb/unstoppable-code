import { lstat } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  PlatformExecutionProcessServices,
  PlatformKillTreeRequest,
  PlatformKillTreeResult,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  buildAntigravityEnvironment,
  createAntigravityModelsDiscoveryHost,
  createAntigravityRuntimeModule,
  mergeTrustedAntigravityDiscoveryEnv,
  resolveAntigravityExecutablePolicy,
} from '@canopy/core-runtime/node/agent/providers';
import type {
  CanopyHostExecution,
  WorkerAntigravityModelsDiscoverResult,
} from '@canopy/protocol/canopy-core';
import {
  ANTIGRAVITY_RUNTIME_VERSION,
  AntigravityRuntimeInstaller,
  getAntigravityRuntimeArtifact,
  verifyAntigravityExecutable,
  verifyManagedExecutable,
} from '@canopy/desktop-shared/node/antigravity/runtime-installer';
import { createDaemonEgressPolicy } from './egress-policy';

export interface DaemonAntigravityRuntimeOptions {
  readonly readConnectionEnabled?: () => Promise<boolean | undefined>;
  readonly probeModels?: (
    signal: AbortSignal,
    execution?: CanopyHostExecution,
  ) => Promise<WorkerAntigravityModelsDiscoverResult>;
  readonly executionProcesses?: PlatformExecutionProcessServices;
  readonly killProcessTree?: (
    request: PlatformKillTreeRequest,
  ) => Promise<PlatformKillTreeResult>;
  readonly onCleanupError?: (error: unknown, profileDir: string) => void;
  /** Test seam for custom executable resolution inside daemon integration tests. */
  readonly resolveExecutable?: (
    signal: AbortSignal,
    execution?: CanopyHostExecution,
  ) => Promise<string>;
}

const PLAIN_WINDOWS_DRIVE_PATH = /^[A-Za-z]:(\\[A-Za-z0-9_.-]+)+$/;

async function resolveManagedForDiscovery(
  installer: () => AntigravityRuntimeInstaller | undefined,
  signal: AbortSignal | undefined,
): Promise<string | Error | undefined> {
  const artifact = getAntigravityRuntimeArtifact();
  const managed = installer();
  if (!artifact || !managed) return undefined;
  const executable = managed.executable;
  const os = hostPlatformOperatingSystem();
  try {
    const entry = await lstat(executable);
    if (!entry.isFile() && os === 'win32') {
      return new Error(
        'The managed Antigravity CLI must be a regular file. Install it again from Settings.',
      );
    }
  } catch {
    return undefined;
  }
  try {
    if (os !== 'darwin') {
      await verifyAntigravityExecutable(executable, signal);
    } else {
      await verifyManagedExecutable(
        executable,
        artifact.executableSha256,
        signal ?? new AbortController().signal,
        'Antigravity',
      );
    }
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

async function resolveAntigravityBinaryForDiscovery(
  installer: () => AntigravityRuntimeInstaller | undefined,
  signal: AbortSignal,
  execution?: CanopyHostExecution,
): Promise<string> {
  const os = hostPlatformOperatingSystem();
  const candidate = await resolveAntigravityExecutablePolicy({
    platform: os,
    version: ANTIGRAVITY_RUNTIME_VERSION,
    platformSupported: getAntigravityRuntimeArtifact() !== undefined,
    signal,
    resolveManaged: (innerSignal) =>
      resolveManagedForDiscovery(installer, innerSignal),
    searchEnv: () =>
      buildAntigravityEnvironment({
        baseEnv: mergeTrustedAntigravityDiscoveryEnv(
          process.env,
          execution?.childEnvironment,
          os,
        ),
        platform: os,
      }),
  });
  return verifyAntigravityExecutable(candidate, signal);
}

function windowsDiscoveryDenyCommand(): string | undefined {
  if (hostPlatformOperatingSystem() !== 'win32') return undefined;
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
  if (!PLAIN_WINDOWS_DRIVE_PATH.test(systemRoot)) return undefined;
  const powershell = win32.join(
    systemRoot,
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
  const script =
    'Write-Output \'{"decision":"deny","reason":"Tools are disabled during model discovery."}\'; exit 0';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return `${powershell} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

export function createDaemonAntigravityRuntime(
  dataRoot: string,
  options: DaemonAntigravityRuntimeOptions = {},
): RuntimeModule {
  const policy = createDaemonEgressPolicy();
  const allowsDownload = (): boolean =>
    policy.allowsAutomaticDaemonCall('runtime.npm-download');
  let cached: AntigravityRuntimeInstaller | undefined;
  function installer(): AntigravityRuntimeInstaller | undefined {
    if (cached) return cached;
    const artifact = getAntigravityRuntimeArtifact();
    if (!artifact) return undefined;
    cached = new AntigravityRuntimeInstaller({
      root: join(dataRoot, 'antigravity-runtime'),
      artifact,
      allowDownload: allowsDownload,
    });
    return cached;
  }
  const version = ANTIGRAVITY_RUNTIME_VERSION;
  const discoverModels = createAntigravityModelsDiscoveryHost({
    dataRoot,
    version,
    platform: hostPlatformOperatingSystem(),
    readConnectionEnabled:
      options.readConnectionEnabled ??
      ((): Promise<boolean | undefined> => Promise.resolve(true)),
    resolveExecutable:
      options.resolveExecutable ??
      ((signal, execution): Promise<string> =>
        resolveAntigravityBinaryForDiscovery(installer, signal, execution)),
    windowsDenyCommand: windowsDiscoveryDenyCommand(),
    ...(options.executionProcesses
      ? { executionProcesses: options.executionProcesses }
      : {}),
    ...(options.killProcessTree
      ? { killProcessTree: options.killProcessTree }
      : {}),
    ...(options.onCleanupError
      ? { onCleanupError: options.onCleanupError }
      : {}),
    ...(options.probeModels ? { probe: options.probeModels } : {}),
  });
  return createAntigravityRuntimeModule({
    version,
    get supported(): boolean {
      return !!installer();
    },
    allowsDownload,
    async read() {
      const runtime = installer();
      const base = { version, supported: !!runtime };
      const state = await runtime?.inspect();
      if (state === 'verified')
        return { ...base, managed: true, phase: 'installed' };
      if (state === 'invalid')
        return {
          ...base,
          managed: false,
          phase: 'failed',
          problem: 'integrity',
        };
      return { ...base, managed: false, phase: 'idle' };
    },
    async install(signal, report) {
      await installer()?.install(signal, (phase) =>
        report(phase === 'downloading' ? 'downloading' : 'verifying'),
      );
    },
    discoverModels,
    async stop() {
      await options.executionProcesses?.shutdown().catch(() => undefined);
    },
  });
}
