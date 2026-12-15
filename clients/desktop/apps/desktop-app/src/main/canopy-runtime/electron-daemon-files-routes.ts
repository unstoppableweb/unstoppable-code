import type {
  CanopyCallerDescriptor,
  CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getWorkspaceType } from '../lib/workspace-registry';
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

/**
 * The production filesystem watch route (CAN-3166) for file-tree watches on
 * macOS, Linux and Windows. Shares the window's daemon session and
 * reachability latch with Files reads; building it enables the daemon's Files
 * consumer.
 */
export function getDesktopDaemonWatchRoute(): DaemonWatchRoute {
  if (watchRoute) return watchRoute;
  // The watch is a Files consumer: the daemon serves it on the Files host,
  // so it turns on the same consumer the Files reads do (idempotent; the
  // first Files route built, read or watch, turns it on).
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
    waitToReopen: waitToReopenWatch,
    reachability: {
      isLatched: () => health.isLatched() || isElectronW5HandoffPending(),
      // Deliberately the Files family: the watch shares the Files reads'
      // window session, consumer switch and latch, so one unreachable Files
      // host is one warning. A separate family would need its own consumer
      // in background-service-status and its own setting.
      noteFallback: (reason) => health.noteFallback('files_reads', reason),
    },
  });
  return watchRoute;
}

/**
 * The production entry route (CAN-4730, CAN-9912) for one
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
  // CAN-9905: on Windows only the desktop that spawned the daemon owns its
  // split-lock fence; an attached one keeps entries in process, and refuses
  // a paired controller's save or create (CAN-9912).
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
    // CAN-9912: paired controllers' saves and creates go on main's existing
    // core Git session, so they open no new socket (CAN-10106).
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

/** The session pieces the capability check shares with the entry route. */
export interface DaemonEntryCapabilityOptions extends Pick<
  DaemonEntryRouteOptions,
  'lifetime' | 'hostContext'
> {
  /**
   * Whether this app can publish the daemon's split-lock fence, which the
   * daemon requires before it admits any entry change. `false` keeps the
   * request in process before any daemon contact. Omitted: always.
   */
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

/**
 * Whether the daemon serves an entry operation for this window, read from the
 * operations (and, for a save, the shared-lock revision of
 * `worker.filesystem.file.write`) its handshake advertised to the session the
 * entry route uses:
 * a daemon without the write grant, such as an older one still running after
 * an in-app update, advertises none. A desktop that can't own the daemon's
 * split-lock fence (`fenceOwned`) is not capable either: the daemon would
 * refuse the change after the send. Each mutation asks again over the
 * memoised session, so a reconnect re-decides, and a failure is never kept.
 */
export function createDaemonEntryCapability(
  options: DaemonEntryCapabilityOptions,
): OwnedDaemonEntryCapabilityCheck {
  return async (operation, context) => {
    // Bound once, before any await; the selection checks it before dispatch.
    const { owner, caller } = entrySession(options.lifetime, context);
    if (options.fenceOwned?.() === false) return { kind: 'not_capable', owner };
    try {
      const { authorityId } = await entryHost(options);
      const client = entryClient(
        await options.connections().get({ ...caller, authorityId }, owner),
      );
      // A file create may have to create its parent first. Decide both
      // instructions before sending either, even on an older daemon. A save
      // needs a daemon whose replaces take main's shared lock: an older one
      // serves file.write without it, so its saves stay in main.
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
      // An outage refused before any send (a latch, failed host setup, or a
      // dropped or closed session) is the selection's one unreachable outcome.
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

/**
 * Whether the daemon entry route would serve this window request: the same
 * check, with the same lookups, that the route makes before any daemon
 * contact. A request it would refuse stays in process. App Advisor's writes
 * (`senderId` `null`, CAN-9912) have no window: only their scope is checked.
 */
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
