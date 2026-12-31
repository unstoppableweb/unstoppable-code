import type {
  CanopyCallerDescriptor,
  CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getWorkspaceType } from '../lib/workspace-registry';
import {
  remoteBridgeCommitGuard,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import {
  createDaemonEntryRoute,
  sharesReplaceLock,
  type DaemonEntryRouteOptions,
} from './daemon-entry-route';
import {
  entryClient,
  entryHost,
  entrySession,
  type CapableDaemonEntryRoute,
  type OwnedDaemonEntryCapabilityCheck,
} from './daemon-entry-selection';
import { coreGitSessionOwner } from './daemon-checkout-write-route';
import { DAEMON_FILES_EXCLUDED_WORKSPACE_IDS } from './daemon-files-route';
import {
  evaluateLocalRouteTarget,
  resolveLocalRouteScope,
  resolveReadRoutePlatform,
} from './daemon-read-route-guard';
import {
  createDaemonWatchRoute,
  type DaemonWatchRoute,
} from './daemon-watch-route';
import {
  getElectronDaemonCallerLifetime,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isElectronW5HandoffPending,
  setElectronDaemonFilesConsumerEnabled,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { daemonUnreachableReason } from './electron-daemon-connection';
import { EntryWriteUnavailable } from './worker-filesystem-mutation-adapter';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { isDaemonPipelineOwnerPossible } from './electron-daemon-owner';

let filesConsumerEnabled = false;
let watchRoute: DaemonWatchRoute | undefined;

const WATCH_REOPEN_BASE_MS = 1_000;
const WATCH_REOPEN_MAX_MS = 30_000;

function watchReopenAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('The filesystem watch reopen was aborted.');
}

function waitToReopenWatch(signal: AbortSignal, attempt = 0): Promise<void> {
  if (signal.aborted) return Promise.reject(watchReopenAbortError(signal));
  const delayMs = Math.min(
    WATCH_REOPEN_BASE_MS * 2 ** Math.min(Math.max(0, attempt), 5),
    WATCH_REOPEN_MAX_MS,
  );
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(watchReopenAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function getDesktopDaemonWatchRoute(): DaemonWatchRoute {
  if (watchRoute) return watchRoute;
  if (!filesConsumerEnabled) {
    setElectronDaemonFilesConsumerEnabled(true);
    filesConsumerEnabled = true;
  }
  const health = getElectronDaemonHealth();
  watchRoute = createDaemonWatchRoute({
    lifetime: getElectronDaemonCallerLifetime(),
    connections: getElectronDaemonConnections,
    hostContext: getElectronDaemonFilesContext,
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    isCurrentBridge: (sender, controllerDeviceId) =>
      resolveRemoteBridgeSender(sender) === controllerDeviceId &&
      remoteBridgeCommitGuard(sender)?.() === true,
    waitToReopen: waitToReopenWatch,
    reachability: {
      isLatched: () => health.isLatched() || isElectronW5HandoffPending(),
      noteFallback: (reason) => health.noteFallback('files_reads', reason),
    },
  });
  return watchRoute;
}

export function getDesktopDaemonEntryRoute(
  host: DaemonEntryRouteOptions['host'],
  onFailure: NonNullable<DaemonEntryRouteOptions['onFailure']>,
): CapableDaemonEntryRoute {
  if (!filesConsumerEnabled) {
    setElectronDaemonFilesConsumerEnabled(true);
    filesConsumerEnabled = true;
  }
  const lifetime = getElectronDaemonCallerLifetime();
  const fenceOwned = (): boolean =>
    resolveReadRoutePlatform() !== 'win32' || isDaemonPipelineOwnerPossible();
  const route = createDaemonEntryRoute({
    host,
    lifetime,
    connections: getElectronDaemonConnections,
    hostContext: getElectronDaemonFilesContext,
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    onFailure,
    bridgeSession: { owner: coreGitSessionOwner.signal, fenceOwned },
  });
  return {
    ...route,
    capability: createDaemonEntryCapability({
      lifetime,
      connections: getElectronDaemonConnections,
      hostContext: getElectronDaemonFilesContext,
      fenceOwned,
    }),
  };
}

export interface DaemonEntryCapabilityOptions extends Pick<
  DaemonEntryRouteOptions,
  'lifetime' | 'hostContext'
> {
  readonly fenceOwned?: () => boolean;
  readonly connections: () => {
    get(
      caller: CanopyCallerDescriptor,
      owner: AbortSignal,
    ): Promise<{
      readonly signal?: AbortSignal;
      readonly client: {
        readonly signal?: AbortSignal;
        readonly manifest: Pick<
          ElectronDaemonClient['manifest'],
          'has' | 'schemaRevisions'
        >;
      };
    }>;
  };
}

export function createDaemonEntryCapability(
  options: DaemonEntryCapabilityOptions,
): OwnedDaemonEntryCapabilityCheck {
  return async (operation, context) => {
    const { owner, caller } = entrySession(options.lifetime, context);
    if (options.fenceOwned?.() === false) return { kind: 'not_capable', owner };
    try {
      const { authorityId } = await entryHost(options);
      const client = entryClient(
        await options.connections().get({ ...caller, authorityId }, owner),
      );
      const has = (name: string): boolean =>
        client.manifest.has('operations', name);
      const capable =
        operation === 'save'
          ? has('worker.filesystem.file.write') && sharesReplaceLock(client)
          : operation === 'create-directory'
            ? has('worker.filesystem.directory.create')
            : operation === 'create-file'
              ? has('worker.filesystem.file.write') &&
                has('worker.filesystem.directory.create')
              : has(`worker.filesystem.entry.${operation}`);
      return {
        kind: capable ? 'capable' : 'not_capable',
        owner,
      };
    } catch (error) {
      if (owner.aborted) return { kind: 'cancelled', owner };
      const reason =
        error instanceof EntryWriteUnavailable
          ? 'host_unavailable'
          : daemonUnreachableReason(error);
      return reason
        ? { kind: 'unreachable', reason, owner }
        : { kind: 'undecided', owner };
    }
  };
}

export function isDesktopDaemonFilesRouteTarget(input: {
  readonly scope: CanopyWorkspaceScope;
  readonly caller: CanopyCallerDescriptor;
  readonly senderId: number | null;
}): boolean {
  const lookups: Parameters<typeof resolveLocalRouteScope>[0]['lookups'] = {
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    excludedWorkspaceIds: DAEMON_FILES_EXCLUDED_WORKSPACE_IDS,
    routedWorkspaceTypes: new Set(['single-repo', 'multi-repo', 'cowork']),
  };
  const { scope, caller, senderId } = input;
  return (
    (senderId === null
      ? resolveLocalRouteScope({ shape: 'worktree', scope, lookups })
      : evaluateLocalRouteTarget({
          shape: 'worktree',
          scope,
          caller,
          senderId,
          lookups,
        })
    )?.shape === 'worktree'
  );
}
