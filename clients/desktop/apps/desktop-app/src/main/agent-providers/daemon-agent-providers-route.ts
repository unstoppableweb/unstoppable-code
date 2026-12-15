import { CanopyClientError } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_AGENT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerAgentProviderPlatformGetParams,
  type WorkerAgentProviderPlatformGetResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';

/*
 * Core-daemon route for native worker-plane provider platform support
 * (`worker.agent.provider.platform.get`, CAN-9909) on darwin, linux, and
 * win32. Requires the launching desktop's proven peer (`worker.agent.read`).
 */

export const DAEMON_AGENT_PROVIDERS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const owner = new AbortController();
const consumer = 'model_harness_overrides';

async function queryPlatform(
  params: WorkerAgentProviderPlatformGetParams,
): Promise<WorkerAgentProviderPlatformGetResult> {
  getElectronDaemonHealth().setConsumerEnabled(consumer, true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:agent-providers',
    authorityId,
    interfaceKind: 'desktop',
    grants: [WORKER_AGENT_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await session.query('worker.agent.provider.platform.get', params);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/**
 * Only main's own windows fail closed on an outage. A bridge or a caller
 * without a window keeps the existing fallback, even on a selected host.
 */
export async function getProviderPlatformInDaemon(
  params: WorkerAgentProviderPlatformGetParams,
  inProcess: () => Promise<WorkerAgentProviderPlatformGetResult>,
  options?: { readonly caller?: CanopyCallerDescriptor },
): Promise<WorkerAgentProviderPlatformGetResult> {
  const platform = resolveReadRoutePlatform();
  if (platform === null || DAEMON_AGENT_PROVIDERS_PLATFORMS[platform] !== true)
    return inProcess();

  const outage = (): Promise<WorkerAgentProviderPlatformGetResult> => {
    if (isDaemonRoutableWindowCaller(options?.caller))
      throw canopyUnavailableError();
    return inProcess();
  };
  const health = getElectronDaemonHealth();
  if (health.isLatched()) return outage();
  try {
    return await queryPlatform(params);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      health.noteFallback(consumer, reason);
      return outage();
    }
    const payload =
      error instanceof CanopyClientError ||
      error instanceof CanopyOperationError
        ? error.payload
        : undefined;
    if (payload?.kind === 'capability_unavailable') return inProcess();
    if (
      payload?.kind === 'not_found' &&
      payload.code === undefined &&
      payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
    )
      return outage();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
