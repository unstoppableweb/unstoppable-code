import type {
  CanopyCallerDescriptor,
  CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getWorkspaceType } from '../lib/workspace-registry';
import {
  createDaemonEntryRoute,
  type DaemonEntryRouteOptions,
} from './daemon-entry-route';
import type {
  CapableDaemonEntryRoute,
  OwnedDaemonEntryCapabilityCheck,
} from './daemon-entry-selection';
import { DAEMON_FILES_EXCLUDED_WORKSPACE_IDS } from './daemon-files-route';
import { evaluateLocalRouteTarget } from './daemon-read-route-guard';
import {
  getElectronDaemonCallerLifetime,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  setElectronDaemonFilesConsumerEnabled,
} from './electron-daemon-access';
import { daemonUnreachableReason } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

let filesConsumerEnabled = false;

/**
 * The production delete, copy and move route (CAN-4730 E2-4) for one
 * selected file-tree mutation, over the runtime's own mutation host, with
 * that mutation's failure callback, and the capability check it is asked
 * before any dispatch. The route holds no state of its own; the first one
 * enables the daemon's Files consumer.
 */
export function getDesktopDaemonEntryRoute(
  host: DaemonEntryRouteOptions['host'],
  onFailure: NonNullable<DaemonEntryRouteOptions['onFailure']>,
): CapableDaemonEntryRoute {
  if (!filesConsumerEnabled) {
    setElectronDaemonFilesConsumerEnabled(true);
    filesConsumerEnabled = true;
  }
  const lifetime = getElectronDaemonCallerLifetime();
  const route = createDaemonEntryRoute({
    host,
    lifetime,
    connections: getElectronDaemonConnections,
    hostContext: getElectronDaemonFilesContext,
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    onFailure,
  });
  return {
    mutate: (request, context) => route.mutate(request, context),
    capability: createDaemonEntryCapability({
      lifetime,
      connections: getElectronDaemonConnections,
      hostContext: getElectronDaemonFilesContext,
    }),
  };
}

/** The session pieces the capability check shares with the entry route. */
export interface DaemonEntryCapabilityOptions extends Pick<
  DaemonEntryRouteOptions,
  'lifetime' | 'hostContext'
> {
  readonly connections: () => {
    get(
      caller: CanopyCallerDescriptor,
      owner: AbortSignal,
    ): Promise<{
      readonly client: {
        readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
      };
    }>;
  };
}

/**
 * Whether the daemon serves an entry operation for this window, read from the
 * operations its handshake advertised to the session the entry route uses:
 * a daemon without the write grant, such as an older one still running after
 * an in-app update, advertises none. Each mutation asks again over the
 * memoised session, so a reconnect re-decides, and a failure is never kept.
 */
export function createDaemonEntryCapability(
  options: DaemonEntryCapabilityOptions,
): OwnedDaemonEntryCapabilityCheck {
  return async (operation, context) => {
    // Bound once, before any await; the selection checks it before dispatch.
    const owner = options.lifetime.ownerFor(context.sender);
    try {
      const { authorityId } = await options.hostContext();
      const { client } = await options
        .connections()
        .get({ ...context.caller, authorityId }, owner);
      return {
        kind: client.manifest.has(
          'operations',
          `worker.filesystem.entry.${operation}`,
        )
          ? 'capable'
          : 'not_capable',
        owner,
      };
    } catch (error) {
      if (owner.aborted) return { kind: 'cancelled', owner };
      const reason = daemonUnreachableReason(error);
      return reason
        ? { kind: 'unreachable', reason, owner }
        : { kind: 'undecided', owner };
    }
  };
}

/**
 * Whether the daemon entry route would serve this window request: the same
 * check, with the same lookups, that the route makes before any daemon
 * contact. A request it would refuse stays in process.
 */
export function isDesktopDaemonFilesRouteTarget(input: {
  readonly scope: CanopyWorkspaceScope;
  readonly caller: CanopyCallerDescriptor;
  readonly senderId: number;
}): boolean {
  return (
    evaluateLocalRouteTarget({
      shape: 'worktree',
      scope: input.scope,
      caller: input.caller,
      senderId: input.senderId,
      lookups: {
        workspaceType: getWorkspaceType,
        resolveWorktreeTargetIds,
        excludedWorkspaceIds: DAEMON_FILES_EXCLUDED_WORKSPACE_IDS,
        routedWorkspaceTypes: new Set(['single-repo', 'multi-repo', 'cowork']),
      },
    })?.shape === 'worktree'
  );
}
