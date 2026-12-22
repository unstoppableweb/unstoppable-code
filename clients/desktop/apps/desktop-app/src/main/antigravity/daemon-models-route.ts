import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  ANTIGRAVITY_RUNTIME_GRANT,
  CanopyHostExecutionSchema,
  type CanopyHostExecution,
  type WorkerAntigravityModelsDiscoverResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { getEnhancedEnv } from '../pipelines/config-paths';

export const DAEMON_ANTIGRAVITY_MODELS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const DISCOVERY_TIMEOUT_MS = 60_000;
const lifetime = new AbortController();

function unavailableError(): Error {
  return new Error(
    "The background service couldn't discover Antigravity models. Try again.",
  );
}

/**
 * Narrowly scoped trusted discovery inputs from desktop's own launch
 * environment: login-shell `PATH` and `ANTIGRAVITY_EXECUTABLE` only. Never
 * forwards secrets or saved workflow variables; the daemon still verifies
 * the selected binary before launching it.
 */
export function buildAntigravityDiscoveryExecution(
  os: PlatformOperatingSystem,
  sourceEnv?: Readonly<Record<string, string | undefined>>,
): CanopyHostExecution | undefined {
  const enhanced =
    sourceEnv ??
    getEnhancedEnv({
      environment: false,
      includeCanopySecrets: false,
    });
  const childEnvironment: Record<string, string> = {};
  const windows = os === 'win32';
  let pathValue: string | undefined;
  let overrideValue: string | undefined;
  for (const [key, value] of Object.entries(enhanced)) {
    if (typeof value !== 'string' || value.includes('\0')) continue;
    const normalized = windows ? key.toUpperCase() : key;
    if (normalized === 'PATH' && value.length > 0) {
      if (pathValue === undefined || key === 'PATH') {
        pathValue = value;
      }
    } else if (
      normalized === 'ANTIGRAVITY_EXECUTABLE' &&
      value.trim().length > 0
    ) {
      if (overrideValue === undefined || key === 'ANTIGRAVITY_EXECUTABLE') {
        overrideValue = value.trim();
      }
    }
  }
  if (pathValue !== undefined) childEnvironment.PATH = pathValue;
  if (overrideValue !== undefined) {
    childEnvironment.ANTIGRAVITY_EXECUTABLE = overrideValue;
  }
  if (Object.keys(childEnvironment).length === 0) return undefined;
  const parsed = CanopyHostExecutionSchema.safeParse({ childEnvironment });
  return parsed.success ? parsed.data : undefined;
}

export interface AntigravityModelsDaemonRouteDeps {
  readonly os?: () => PlatformOperatingSystem;
  readonly isLatched?: () => boolean;
  readonly markConsumerEnabled?: () => void;
  readonly getClient?: (
    signal: AbortSignal,
  ) => Promise<Pick<ElectronDaemonClient, 'instruction'>>;
  readonly discoveryExecution?: (
    os: PlatformOperatingSystem,
  ) => CanopyHostExecution | undefined;
  readonly now?: () => number;
  readonly createOperationId?: () => string;
}

async function connectDefault(
  signal: AbortSignal,
): Promise<ElectronDaemonClient> {
  const health = getElectronDaemonHealth();
  if (health.isLatched()) throw unavailableError();
  health.setConsumerEnabled('antigravity_runtime', true);
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw unavailableError();
  }
  const connection = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:antigravity-runtime',
      interfaceKind: 'desktop',
      authorityId: context.authorityId,
      grants: [ANTIGRAVITY_RUNTIME_GRANT],
    },
    signal,
  );
  return connection.client;
}

export async function discoverAntigravityModelsInDaemon(
  options: {
    readonly recheck?: boolean;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  } = {},
  deps: AntigravityModelsDaemonRouteDeps = {},
): Promise<WorkerAntigravityModelsDiscoverResult> {
  const os = (deps.os ?? hostPlatformOperatingSystem)();
  if (!DAEMON_ANTIGRAVITY_MODELS_PLATFORMS[os]) {
    throw unavailableError();
  }
  if (deps.isLatched?.() === true) {
    throw unavailableError();
  }
  deps.markConsumerEnabled?.();
  const now = deps.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? DISCOVERY_TIMEOUT_MS;
  const deadlineAt = new Date(now() + deadlineMs).toISOString();
  const operationId = (deps.createOperationId ?? randomUUID)();
  const execution = (
    deps.discoveryExecution ?? buildAntigravityDiscoveryExecution
  )(os);

  const signal = options.signal
    ? AbortSignal.any([
        lifetime.signal,
        options.signal,
        AbortSignal.timeout(deadlineMs),
      ])
    : AbortSignal.any([lifetime.signal, AbortSignal.timeout(deadlineMs)]);

  const client = await (deps.getClient ?? connectDefault)(signal);

  let settled = false;
  let cancelSent = false;
  const sendRemoteCancel = (): void => {
    if (settled || cancelSent) return;
    cancelSent = true;
    void client
      .instruction('worker.agent.provider.antigravityRuntime.cancel', {
        operationId,
      })
      .catch(() => undefined);
  };

  signal.addEventListener('abort', sendRemoteCancel, { once: true });
  if (signal.aborted) {
    sendRemoteCancel();
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  try {
    return await client.instruction(
      'worker.agent.provider.antigravityRuntime.discoverModels',
      {
        ...(options.recheck ? { recheck: true } : {}),
        operationId,
      },
      {
        signal,
        metadata: { deadlineAt },
        ...(execution ? { execution } : {}),
      },
    );
  } finally {
    settled = true;
    signal.removeEventListener('abort', sendRemoteCancel);
  }
}
