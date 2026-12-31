import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hash as bcryptHash } from 'bcryptjs';
import { claimLocalAccountProxy } from '@canopy/core-platform/local-account-proxy-claim';
import { pidOwnsLoopbackListener } from '@canopy/core-platform/loopback-listeners';
import { processCommandLine } from '@canopy/core-platform/process-command-line';
import {
  acquireW5DesktopDeleteGate,
  W5DesktopDeleteAdmissionError,
  type W5DesktopDeleteGate,
} from '@canopy/core-platform/w5-process-file-lock';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { LocalAccountProxyLaunchKeys } from '@canopy/core-runtime/node/account-proxy/local-launch-keys';
import {
  bindLocalAccountProxyHost,
  clearLocalAccountProxyLeftovers,
  getLocalAccountProxyLaunch,
  LocalAccountProxyError,
  LocalAccountProxyInUseError,
  startLocalAccountProxy,
  stopLocalAccountProxy,
  type LocalAccountProxyInstaller,
  type LocalAccountProxyLaunch,
} from '@canopy/core-runtime/node/account-proxy/local-runtime';
import {
  accountProxyExecutableName,
  getAccountProxyRuntimeArtifact,
  type AccountProxyRuntimeArtifact,
} from '@canopy/core-runtime/node/account-proxy/runtime-metadata';
import { verifyManagedExecutable } from '@canopy/desktop-shared/node/managed-runtime/verification';
import { createDaemonEgressPolicy } from './egress-policy';

const APP_CHECK_WAIT_MS = 1_000;
const APP_CHECK_POLL_MS = 50;
const MANAGEMENT_HASH_ROUNDS = 10;

export type DaemonAccountProxyRefusal =
  | 'app_running'
  | 'in_use'
  | 'not_installed'
  | 'unsupported'
  | 'stopping'
  | 'failed';

export type DaemonAccountProxyUse =
  | {
      readonly kind: 'ready';
      readonly port: number;
      readonly keys: LocalAccountProxyLaunchKeys;
      release(): Promise<void>;
    }
  | { readonly kind: 'refused'; readonly reason: DaemonAccountProxyRefusal };

export interface DaemonAccountProxyProcess {
  use(launch: LocalAccountProxyLaunch): Promise<DaemonAccountProxyUse>;
  stop(): Promise<void>;
}

export interface DaemonAccountProxyProcessOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly artifact?: () => AccountProxyRuntimeArtifact | undefined;
}

class DesktopAppRunningError extends LocalAccountProxyError {
  constructor() {
    super('local-failed', 'A desktop app is using this data folder.');
  }
}

async function withAppAbsent<T>(
  dataRoot: string,
  work: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + APP_CHECK_WAIT_MS;
  let gate: W5DesktopDeleteGate | undefined;
  while (!gate) {
    try {
      gate = await acquireW5DesktopDeleteGate(dataRoot, 'delete');
    } catch (error) {
      if (!(error instanceof W5DesktopDeleteAdmissionError)) throw error;
      if (Date.now() >= deadline) throw new DesktopAppRunningError();
      await delay(APP_CHECK_POLL_MS);
    }
  }
  try {
    return await work();
  } finally {
    gate.close();
  }
}

function nothingToForget(): void {}

function refusalOf(error: unknown): DaemonAccountProxyRefusal {
  if (error instanceof DesktopAppRunningError) return 'app_running';
  if (error instanceof LocalAccountProxyInUseError) return 'in_use';
  return error instanceof LocalAccountProxyError &&
    error.code === 'local-unsupported'
    ? 'unsupported'
    : 'failed';
}

export function createDaemonAccountProxyProcess(
  options: DaemonAccountProxyProcessOptions,
): DaemonAccountProxyProcess {
  const { dataRoot, os } = options;
  const directory = join(dataRoot, 'account-proxy-local');
  const egress = createDaemonEgressPolicy();
  let uses = 0;
  let stopped = false;

  const artifact = (): AccountProxyRuntimeArtifact | undefined => {
    if (options.artifact) return options.artifact();
    try {
      return getAccountProxyRuntimeArtifact(os, process.arch);
    } catch {
      return undefined;
    }
  };
  const installer = (
    pinned: AccountProxyRuntimeArtifact,
  ): LocalAccountProxyInstaller => {
    const executable = join(
      directory,
      'runtime',
      pinned.version,
      accountProxyExecutableName(os),
    );
    return {
      isInstalled: () =>
        lstat(executable).then(
          (entry) => entry.isFile(),
          () => false,
        ),
      verify: async (signal) => {
        await verifyManagedExecutable(
          executable,
          pinned.executableSha256,
          signal,
          'Account proxy',
        );
        return executable;
      },
      install: () =>
        Promise.reject(new Error('Only the desktop app installs it.')),
    };
  };
  const refused = (
    reason: DaemonAccountProxyRefusal,
  ): DaemonAccountProxyUse => ({
    kind: 'refused',
    reason: stopped ? 'stopping' : reason,
  });
  const leave = async (): Promise<void> => {
    uses -= 1;
    if (uses === 0) await stopLocalAccountProxy();
  };

  bindLocalAccountProxyHost({
    fetch: (...args) => fetch(...args),
    owner: 'daemon',
    claim: (purpose) =>
      purpose === 'start'
        ? withAppAbsent(dataRoot, () => claimLocalAccountProxy(directory))
        : claimLocalAccountProxy(directory),
    directory: () => directory,
    artifact,
    installer,
    allowsModelCatalog: () =>
      egress.allowsAutomaticDaemonCall('account-proxy.model-catalog'),
    hashManagementKey: (key) => bcryptHash(key, MANAGEMENT_HASH_ROUNDS),
    commandLine: processCommandLine,
    ownsListener: pidOwnsLoopbackListener,
    reservePort: () => nothingToForget,
    registerProcess: () => nothingToForget,
  });
  void clearLocalAccountProxyLeftovers().catch(() => undefined);

  return {
    async use(launch) {
      if (stopped) return refused('stopping');
      uses += 1;
      let ready = false;
      try {
        const pinned = artifact();
        if (!pinned) return refused('unsupported');
        if (!(await installer(pinned).isInstalled()))
          return refused('not_installed');
        await startLocalAccountProxy(launch);
        const running = getLocalAccountProxyLaunch();
        if (stopped || !running) return refused('failed');
        ready = true;
        let released: Promise<void> | undefined;
        return {
          kind: 'ready',
          ...running,
          release: () => (released ??= leave()),
        };
      } catch (error) {
        return refused(refusalOf(error));
      } finally {
        if (!ready) await leave();
      }
    },
    stop: () => {
      stopped = true;
      return stopLocalAccountProxy();
    },
  };
}
