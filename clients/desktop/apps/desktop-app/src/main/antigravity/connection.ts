import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { verifyAntigravityExecutable } from '@canopy/desktop-shared/node/antigravity/runtime-integrity';
import { randomUUID } from 'node:crypto';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  ANTIGRAVITY_RUNTIME_GRANT,
  type WorkerAntigravityRuntimeStatus,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { allowsAutomaticCall } from '../local-only/policy';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import type { AntigravityRuntimeStatus } from '@canopy/desktop-shared/types/antigravity-runtime';
import {
  getAntigravityRuntimeArtifact,
  managedAntigravityExecutable,
} from '@canopy/desktop-shared/node/antigravity/runtime-artifacts';
import { ANTIGRAVITY_RUNTIME_VERSION } from '@canopy/desktop-shared/node/antigravity/runtime-metadata';
import { resolveAntigravityExecutable } from '@canopy/desktop-shared/node/antigravity/runtime-resolution';
import { verifyManagedExecutable } from '@canopy/desktop-shared/node/managed-runtime/verification';
import { getAntigravityRuntimeRootDir } from '@canopy/execution-engine/pipelines/config-paths';
import { readPreferencesFileDetailed } from '../lib/preferences-store';

/** Undefined when the local connection preference could not be read. */
export async function readAntigravityConnectionEnabled(): Promise<
  boolean | undefined
> {
  const { authority, preferences } = await readPreferencesFileDetailed();
  if (authority === 'unreadable') return undefined;
  return preferences.googleSubscriptionDisconnected !== true;
}

/** App-local consent only. Google's credential store is never changed here. */
export async function isAntigravityConnectionEnabled(): Promise<boolean> {
  return (await readAntigravityConnectionEnabled()) === true;
}

const VERIFY_TIMEOUT_MS = 60_000;
type Progress = (status: AntigravityRuntimeStatus) => void;
export const DAEMON_ANTIGRAVITY_RUNTIME_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};
const lifetime = new AbortController();

function unavailable(): Error {
  return new Error(
    "The background service couldn't confirm Antigravity setup. Try again.",
  );
}

// The connection belongs to main. Abandon only this request's wait when
// its window or sign-in goes away, leaving other sessions undisturbed.
async function waitForSetup<T>(
  task: Promise<T>,
  signal: AbortSignal,
  release?: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(unavailable());
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    void task.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) release?.(value);
        else resolve(value);
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        reject(unavailable());
      },
    );
  });
}

async function connect(): Promise<ElectronDaemonClient> {
  try {
    const health = getElectronDaemonHealth();
    if (
      !DAEMON_ANTIGRAVITY_RUNTIME_PLATFORMS[hostPlatformOperatingSystem()] ||
      health.isLatched()
    )
      throw unavailable();
    health.setConsumerEnabled('antigravity_runtime', true);
    const context = await getElectronDaemonFilesContext();
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
      throw unavailable();
    return (
      await getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:antigravity-runtime',
          interfaceKind: 'desktop',
          authorityId: context.authorityId,
          grants: [ANTIGRAVITY_RUNTIME_GRANT],
        },
        lifetime.signal,
      )
    ).client;
  } catch {
    throw unavailable();
  }
}

function describeFailure(
  problem: WorkerAntigravityRuntimeStatus['problem'],
): string | undefined {
  switch (problem) {
    case 'integrity':
      return `The managed Antigravity CLI ${ANTIGRAVITY_RUNTIME_VERSION} could not be verified. Install it again.`;
    case 'unsupported':
      return 'The managed Antigravity CLI is available on macOS and Linux (x64 and arm64) and Windows x64.';
    case 'disabled':
      return "The Antigravity CLI isn't installed, and this build doesn't download it.";
    case 'install':
      return 'Antigravity CLI install failed. Try again.';
    case undefined:
      return undefined;
  }
}

// Only desktop knows the launch environment and the local spelling of the
// root. PATH and overrides still need the launch verifier before sign-in.
async function project({
  problem,
  ...status
}: WorkerAntigravityRuntimeStatus): Promise<AntigravityRuntimeStatus> {
  const error = describeFailure(problem);
  const base = {
    ...status,
    installed: status.managed,
    ...(error ? { error } : {}),
  };
  if (status.detached || !status.supported) return base;
  const artifact = getAntigravityRuntimeArtifact();
  if (!artifact || artifact.version !== status.version) throw unavailable();
  if (status.managed)
    return {
      ...base,
      executable: managedAntigravityExecutable(
        getAntigravityRuntimeRootDir(),
        artifact,
      ),
    };
  try {
    const executable = await resolveAntigravityExecutable();
    if (hostPlatformOperatingSystem() === 'win32') {
      try {
        await verifyAntigravityExecutable(executable);
      } catch {
        return {
          ...base,
          phase: 'failed',
          error:
            "Couldn't verify this Antigravity CLI. Install it again from Settings.",
        };
      }
    }
    return {
      ...base,
      installed: true,
      executable,
      phase:
        status.phase === 'idle' || problem === 'integrity'
          ? 'installed'
          : status.phase,
    };
  } catch {
    return base;
  }
}

export async function antigravityRuntimeStatus(
  signal: AbortSignal = lifetime.signal,
): Promise<AntigravityRuntimeStatus> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const client = await waitForSetup(connect(), deadline);
  try {
    const status = await waitForSetup(
      client.query(
        'worker.agent.provider.antigravityRuntime.status',
        {},
        { signal: deadline },
      ),
      deadline,
    );
    return await waitForSetup(project(status), deadline);
  } catch {
    throw unavailable();
  }
}

/** An explicit sign-in can repair the CLI on the computer running the login. */
export async function prepareAntigravitySignInRuntime(
  sessionId: string,
  signal: AbortSignal,
  onInstall: () => void,
  onProgress: Progress = () => {},
): Promise<void> {
  signal.throwIfAborted();
  const status = await antigravityRuntimeStatus(signal).catch(() => undefined);
  signal.throwIfAborted();
  if (status?.managed) return;
  const artifact = getAntigravityRuntimeArtifact();
  if (!artifact)
    throw new Error('Antigravity sign-in is unavailable on this computer.');
  // A failed status read must not prevent login with an existing verified
  // launch candidate. Only the worker may repair a missing or invalid one.
  const executable = status
    ? status.executable
    : await resolveAntigravityExecutable({ signal }).catch(() => undefined);
  signal.throwIfAborted();
  if (executable) {
    // Status reports PATH and overrides by presence. Check their bytes before
    // deciding to use one, including when this build cannot download a CLI.
    try {
      if (!status && hostPlatformOperatingSystem() === 'win32')
        await verifyAntigravityExecutable(executable, signal);
      await verifyManagedExecutable(
        executable,
        artifact.executableSha256,
        AbortSignal.any([signal, AbortSignal.timeout(VERIFY_TIMEOUT_MS)]),
        'Antigravity',
      );
      return;
    } catch {
      signal.throwIfAborted();
    }
  }
  if (!status) throw unavailable();
  onInstall();
  signal.throwIfAborted();
  const cancel = (): void => {
    void cancelAntigravityRuntimeInstall(sessionId, signal);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const installed = await installAntigravityRuntime(
      sessionId,
      signal,
      onProgress,
    );
    signal.throwIfAborted();
    if (installed.phase !== 'installed' || !installed.managed)
      // Installer errors can contain host paths; this line also reaches Remote Control.
      throw new Error(
        `Couldn't install Antigravity CLI ${artifact.version}. Try again or install this version yourself.`,
      );
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// Keep window identity out of the protocol. A fresh worker id prevents a late
// cancel from reaching a subsequent install that reused a renderer id.
interface Request {
  owner: object;
  setup: AbortController;
  cancel?: () => Promise<void>;
}
const requests = new Map<string, Request>();

export async function installAntigravityRuntime(
  operationId: string,
  owner: object,
  progress: Progress,
): Promise<AntigravityRuntimeStatus> {
  if (requests.has(operationId))
    throw new Error('Antigravity operation id is already in use.');
  const request: Request = { owner, setup: new AbortController() };
  requests.set(operationId, request);
  const wire = { operationId: randomUUID() };
  const emit = (status: AntigravityRuntimeStatus): void => {
    try {
      progress(status);
    } catch {
      // A closing window cannot turn a completed install into a failure.
    }
  };
  try {
    const { signal } = request.setup;
    // A daemon left running by another build can have a different profile.
    // Restricted desktops only query the worker, even for sign-in repair.
    if (!allowsAutomaticCall('runtime.npm-download')) {
      const current = await antigravityRuntimeStatus(signal);
      return current.managed
        ? current
        : { ...current, phase: 'failed', error: describeFailure('disabled') };
    }
    const client = await waitForSetup(connect(), signal);
    signal.throwIfAborted();
    const stream = await waitForSetup(
      client.openStream(
        'worker.agent.provider.antigravityRuntime.progress',
        wire,
        { signal },
      ),
      signal,
      (late) => late.close(),
    );
    const off = stream.onFrame((frame) => {
      if (
        !signal.aborted &&
        frame.kind === 'item' &&
        frame.item.operationId === wire.operationId
      ) {
        emit({
          version: ANTIGRAVITY_RUNTIME_VERSION,
          supported: true,
          managed: false,
          installed: false,
          phase: frame.item.phase,
        });
      }
    });
    try {
      signal.throwIfAborted();
      const installing = client.instruction(
        'worker.agent.provider.antigravityRuntime.install',
        wire,
      );
      request.cancel = async (): Promise<void> => {
        await client.instruction(
          'worker.agent.provider.antigravityRuntime.cancel',
          wire,
        );
      };
      const result = await project(await installing);
      if (!result.detached) emit(result);
      return result;
    } finally {
      off();
      stream.close();
    }
  } catch {
    if (request.setup.signal.aborted && !request.cancel)
      return {
        supported: !!getAntigravityRuntimeArtifact(),
        version: ANTIGRAVITY_RUNTIME_VERSION,
        installed: false,
        managed: false,
        phase: 'idle',
      };
    throw unavailable();
  } finally {
    requests.delete(operationId);
  }
}

export async function cancelAntigravityRuntimeInstall(
  operationId: string,
  owner: object,
): Promise<void> {
  const request = requests.get(operationId);
  if (!request || request.owner !== owner) return;
  request.setup.abort();
  await request.cancel?.().catch(() => undefined);
}

export const releaseAntigravityRuntimeInstall = cancelAntigravityRuntimeInstall;

export async function shutdownAntigravityRuntimeInstall(): Promise<void> {
  await Promise.all(
    [...requests].map(([id, { owner }]) =>
      cancelAntigravityRuntimeInstall(id, owner),
    ),
  );
  lifetime.abort();
}
