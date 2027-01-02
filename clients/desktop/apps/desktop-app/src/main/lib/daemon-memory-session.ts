import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { BackgroundServiceConsumer } from '@canopy/desktop-shared/lib/background-service-status';
import {
  CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION,
  MEMORY_ROUTING_UNSETTLED_REASON,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { markUnreachable } from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

export type DaemonMemoryRoutePlatforms = Readonly<
  Record<PlatformOperatingSystem, boolean>
>;

export function memoryRouteHostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonMemoryRoute(
  platforms: DaemonMemoryRoutePlatforms,
): boolean {
  const platform = memoryRouteHostPlatform();
  return (
    platform !== null &&
    platforms[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

export function toMemoryOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

export function createDaemonMemorySession(
  consumer: BackgroundServiceConsumer,
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
): <T>(call: (session: ElectronDaemonClient) => Promise<T>) => Promise<T> {
  const owner = new AbortController();
  return async (call) => {
    getElectronDaemonHealth().setConsumerEnabled(consumer, true);
    let authorityId: string;
    try {
      ({ authorityId } = await getElectronDaemonFilesContext());
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId,
      authorityId,
      interfaceKind: 'desktop',
      grants,
    };
    const session = (
      await getElectronDaemonConnections().get(caller, owner.signal)
    ).client;
    try {
      return await call(session);
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  };
}

export function isMemoryRoutingRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  const details = payload?.details;
  return (
    payload?.kind === 'capability_unavailable' &&
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    details.reason === MEMORY_ROUTING_UNSETTLED_REASON
  );
}

export function explorerInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (!payload || isMemoryRoutingRefusal(error)) return false;
  if (payload.kind === 'capability_unavailable') return true;
  if (payload.kind === 'not_found') {
    if (typeof payload.code !== 'string') return true;
    if (!payload.code.startsWith('core.memory.')) return true;
    if (payload.code === 'core.memory.workspace.notFound') return true;
    return false;
  }
  return false;
}

export function explorerWriteInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload?.retry?.kind === 'same_idempotency_key') return false;
  return explorerInProcess(error);
}

export function isLapsedLease(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found' && payload.code === undefined;
}

export function servesReplicaRuns(
  session: Pick<ElectronDaemonClient, 'manifest'>,
  operation: string,
): boolean {
  return (
    (session.manifest?.schemaRevisions?.get(operation) ?? 1) >=
    CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION
  );
}
