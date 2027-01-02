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

export async function getProviderPlatformInDaemon(
  params: WorkerAgentProviderPlatformGetParams,
  inProcess: () => Promise<WorkerAgentProviderPlatformGetResult>,
): Promise<WorkerAgentProviderPlatformGetResult> {
  const platform = resolveReadRoutePlatform();
  if (platform === null || DAEMON_AGENT_PROVIDERS_PLATFORMS[platform] !== true)
    return inProcess();

  const outage = (): never => {
    throw canopyUnavailableError();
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
