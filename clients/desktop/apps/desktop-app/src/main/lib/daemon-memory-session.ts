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

/**
 * The session and host selection Electron main's memory daemon routes share
 * (CAN-9910): the Explorer and M2a routes on one read and write session, and
 * the maintenance reads on a read-only one.
 */

export type DaemonMemoryRoutePlatforms = Readonly<
  Record<PlatformOperatingSystem, boolean>
>;

/** This host's platform, or null when it cannot be told. */
export function memoryRouteHostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched. */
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

/** A client refusal as the operation error main's callers expect. */
export function toMemoryOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

/**
 * Runs `call` on main's own daemon session for one memory consumer. A missing
 * trusted host is `host_unavailable`, and a session that closes under the call
 * is `connection_lost`; any other error is the call's.
 */
export function createDaemonMemorySession(
  consumer: BackgroundServiceConsumer,
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
): <T>(call: (session: ElectronDaemonClient) => Promise<T>) => Promise<T> {
  // Electron main's session-lifetime controller; it is never aborted in
  // practice, but only a session closing while it lives is a lost connection.
  const owner = new AbortController();
  return async (call) => {
    getElectronDaemonHealth().setConsumerEnabled(consumer, true);
    let authorityId: string;
    try {
      ({ authorityId } = await getElectronDaemonFilesContext());
    } catch (error) {
      // Without a trusted host no daemon can start.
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

/**
 * core-daemon refused a user or project scope whose replica routing is not
 * settled (CAN-9910 PR1). It is the answer whatever main's projection says:
 * never read or written in process instead.
 */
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

/** A lapsed lease, an unknown project, or a daemon without the operation. */
export function explorerInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (!payload || isMemoryRoutingRefusal(error)) return false;
  if (payload.kind === 'capability_unavailable') return true;
  // Fall back for not_found without a core.memory.* code — that is a lapsed
  // lease or missing session, not a user-visible file or scope error.
  //
  // Also fall back for core.memory.workspace.notFound: Electron main only
  // checks the workspace ID's format, not whether it exists. The in-process
  // path behaves as before for an unknown or just-imported workspace, so the
  // fallback is safe. The daemon will accept the workspace once its index
  // catches up.
  //
  // Surface core.memory.entry.notFound directly — in-process would also fail
  // for a genuinely missing file and re-running wastes a round trip.
  if (payload.kind === 'not_found') {
    if (typeof payload.code !== 'string') return true;
    if (!payload.code.startsWith('core.memory.')) return true;
    if (payload.code === 'core.memory.workspace.notFound') return true;
    return false;
  }
  return false;
}

/**
 * Like explorerInProcess, but never falls back after a write operation that
 * the daemon may already have committed. Write operations are sameKeyFenced:
 * when the control plane fences them at lease end, the refusal carries
 * `retry: { kind: 'same_idempotency_key' }`. That is the signal that the
 * write reached the daemon; surfacing the error is safer than re-running
 * the write in process and hitting a revision conflict on the committed result.
 */
export function explorerWriteInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload?.retry?.kind === 'same_idempotency_key') return false;
  return explorerInProcess(error);
}

/**
 * The control plane's code-free `not_found` for a lapsed lease: refused at
 * admission (lease required) or fenced in flight (lease expired).
 */
export function isLapsedLease(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found' && payload.code === undefined;
}

/**
 * Whether the daemon advertises revision 2 of `operation` (PR2): it serves
 * the account replica and binds a Bot run to a Labs generation.
 */
export function servesReplicaRuns(
  session: Pick<ElectronDaemonClient, 'manifest'>,
  operation: string,
): boolean {
  return (
    (session.manifest?.schemaRevisions?.get(operation) ?? 1) >=
    CORE_MEMORY_CONSOLIDATION_REPLICA_SCHEMA_REVISION
  );
}
