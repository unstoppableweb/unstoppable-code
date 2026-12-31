import type {
  FileTreeMutationRequest,
  FileTreeMutationResponse,
} from '@canopy/desktop-shared/types';
import {
  recordFilesRouteOutcome,
  recordFilesRouteSelected,
  type FilesRouteOperation,
} from '@canopy/desktop-shared/node/work-counters';
import {
  CANOPY_ERROR_KINDS,
  WORKER_FILESYSTEM_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  pairedFileWriteRefused,
  type DaemonEntryRequest,
  type DaemonEntryRoute,
  type DaemonEntryRouteOptions,
} from './daemon-entry-route';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { DaemonFilesRouteRequest } from './daemon-files-route';
import {
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  EntryWriteUnavailable,
  textSaveTarget,
  toLegacyFileSaveError,
  toLegacyFileTreeMutationError,
  type LegacyTextFileSave,
  type LegacyTextFileSaveResult,
} from './worker-filesystem-mutation-adapter';

export type DaemonEntryOperation =
  | FileTreeMutationRequest['operation']
  | 'save';

// The shared counters interpolate the operation into the key. Keep the
// extra desktop write keys local to this route and reuse the exact outcomes.
type EntryCounterOperation = FilesRouteOperation | DaemonEntryOperation;
const entryCounters: {
  selected(
    operation: EntryCounterOperation,
    backend: Parameters<typeof recordFilesRouteSelected>[1],
  ): void;
  outcome(
    operation: EntryCounterOperation,
    outcome: Parameters<typeof recordFilesRouteOutcome>[1],
  ): void;
} = { selected: recordFilesRouteSelected, outcome: recordFilesRouteOutcome };

/**
 * Per-platform production selection for the daemon entry route (CAN-4730
 * E2-4). Windows selects entries, creates and saves, after CAN-5932 qualified
 * the shared engines' native Windows effects: the daemon runs the same
 * engines as the in-process path, with Trash through its staged Recycle Bin
 * companion. A Windows desktop that did not spawn its daemon, so cannot own
 * the split-lock fence the daemon requires, or whose daemon does not
 * advertise an operation, stays in process before any send
 * (`createDaemonEntryCapability`). Listed literally, so an operation never
 * becomes selectable by accident.
 */
export const DAEMON_ENTRY_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonEntryOperation>>
> = {
  darwin: new Set<DaemonEntryOperation>([
    'delete',
    'copy',
    'move',
    'create-file',
    'create-directory',
    'save',
  ]),
  win32: new Set<DaemonEntryOperation>([
    'delete',
    'copy',
    'move',
    'create-file',
    'create-directory',
    'save',
  ]),
  linux: new Set<DaemonEntryOperation>([
    'delete',
    'copy',
    'move',
    'create-file',
    'create-directory',
    'save',
  ]),
};

/** Whether this host routes the entry operation to the daemon. */
export function isDaemonEntrySelected(
  operation: DaemonEntryOperation,
  platform: ReadRoutePlatform | null = resolveReadRoutePlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_ENTRY_PRODUCTION_SELECTION[platform].has(operation)
  );
}

/**
 * Whether the connected daemon serves a routed entry operation, read from the
 * operations its handshake advertised for this caller: an older daemon
 * advertises none without the write grant. `unreachable` is a failed
 * connection, or an outage the check refused before any send; `cancelled` is the requesting document closing or navigating
 * while the check ran; `undecided` is any other failure, which the route
 * reports as before. `owner` is the requesting document's owner the check
 * bound, which aborts once that document is gone.
 */
export type DaemonEntryCapability = (
  | { readonly kind: 'capable' }
  | { readonly kind: 'not_capable' }
  | {
      readonly kind: 'unreachable';
      readonly reason: BackgroundServiceUnreachableReason;
    }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'undecided' }
) & { readonly owner?: AbortSignal };

/**
 * App Advisor's file-tree writes (CAN-9912). No window sends them, so main
 * sends them on its own peer session as `appAdvisorEntryCaller`, which the
 * daemon admits as any same-user peer's `worker.filesystem.write`, past the
 * same mutation fence. They are selected, checked and refused as a window's
 * are: never written in main once the daemon cannot be reached.
 */
export const APP_ADVISOR_ENTRY_ROUTE = Object.freeze({
  appAdvisor: true,
} as const);

/** A window's IPC route, or App Advisor's own. */
export type DaemonEntryRouteRequest =
  | DaemonFilesRouteRequest
  | typeof APP_ADVISOR_ENTRY_ROUTE;

export const appAdvisorEntryCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:app-advisor-file-writes',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_FILESYSTEM_GRANTS.write],
};

// App Advisor's session belongs to the app, not to any window.
const appAdvisorOwner = new AbortController();

/**
 * The session a routed write and its capability check use, and its owner:
 * the requesting window's, or App Advisor's on main's own peer session.
 */
export function entrySession(
  lifetime: DaemonEntryRouteOptions['lifetime'],
  context: DaemonEntryRequest,
): { readonly owner: AbortSignal; readonly caller: CanopyCallerDescriptor } {
  return context.sender
    ? { owner: lifetime.ownerFor(context.sender), caller: context.caller }
    : { owner: appAdvisorOwner.signal, caller: appAdvisorEntryCaller };
}

// The capability probe and the actual write can acquire different sessions.
export async function entryHost(
  options: Pick<DaemonEntryRouteOptions, 'hostContext'>,
): Promise<{ readonly authorityId: string }> {
  if (!getElectronDaemonHealth().isLatched()) {
    try {
      return await options.hostContext();
    } catch {
      // No trusted host was available for this write.
    }
  }
  throw new EntryWriteUnavailable();
}

export function entryClient<
  C extends { readonly signal?: AbortSignal },
>(session: { readonly client: C; readonly signal?: AbortSignal }): C {
  try {
    const client = session.client;
    if (!session.signal?.aborted && !client.signal?.aborted) return client;
  } catch {
    // The session getter throws when the lease closed under a live window.
  }
  throw new EntryWriteUnavailable();
}

/** The requesting document closed or navigated away before dispatch. */
export function windowClosed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The requesting window closed or reloaded.',
    retry: { kind: 'never' },
  });
}

/** The entry route, with the capability check its production wiring adds. */
export interface CapableDaemonEntryRoute extends DaemonEntryRoute {
  /** Decides before any dispatch, from the current connection; never cached. */
  readonly capability?: (
    operation: DaemonEntryOperation,
    context: DaemonEntryRequest,
  ) => Promise<DaemonEntryCapability>;
}

/**
 * The production capability check, which returns the owner it bound with
 * every verdict, so the selection's cancellation check never skips it.
 */
export type OwnedDaemonEntryCapabilityCheck = (
  operation: DaemonEntryOperation,
  context: DaemonEntryRequest,
) => Promise<DaemonEntryCapability & { readonly owner: AbortSignal }>;

/** The runtime's entry route and pre-dispatch fallback. */
export interface DaemonEntryRouting<Result> {
  readonly entryRoute?: (
    host: DaemonEntryRouteOptions['host'],
    onFailure: NonNullable<DaemonEntryRouteOptions['onFailure']>,
  ) => CapableDaemonEntryRoute;
  /** `senderId` is `null` for App Advisor's writes: only the scope is checked. */
  readonly routeTarget?: (input: {
    readonly scope: CanopyWorkspaceScope;
    readonly caller: CanopyCallerDescriptor;
    readonly senderId: number | null;
  }) => boolean;
  readonly host: DaemonEntryRouteOptions['host'];
  /** The same request without a route, which the runtime runs in process. */
  readonly direct?: () => Promise<Result>;
}

export function routedEntryMutation(
  routing: DaemonEntryRouting<FileTreeMutationResponse>,
  request: FileTreeMutationRequest,
  caller: CanopyCallerDescriptor,
  route: DaemonEntryRouteRequest | undefined,
): Promise<FileTreeMutationResponse> | undefined {
  return routedMutation(
    routing,
    request,
    request.operation,
    caller,
    route,
    (daemon, context) => daemon.mutate(request, context),
  );
}

export function routedTextSave(
  routing: DaemonEntryRouting<LegacyTextFileSaveResult>,
  save: LegacyTextFileSave,
  caller: CanopyCallerDescriptor,
  route: DaemonEntryRouteRequest | undefined,
): Promise<LegacyTextFileSaveResult> | undefined {
  // A save-only target never needed the daemon (CAN-4100 debt). An outage
  // refusal has no effect, so it keeps the caller's direct write. Only a
  // target positively known save-only does: one the lookup can't classify
  // keeps the refusal. A paired controller's save never runs in process.
  return routedMutation(
    routing,
    save,
    'save',
    caller,
    route,
    (daemon, context) => daemon.save(save, context),
  )?.catch(async (error: unknown) => {
    if (
      !(error instanceof EntryWriteUnavailable) ||
      remoteBridgeOfCaller(caller) !== null ||
      (await textSaveTarget(routing.host, save, true).catch(() => error)) !==
        null
    )
      throw error;
    entryCounters.selected('save', 'direct');
    return 'unrouted' as const;
  });
}

/**
 * The daemon entry route's answer for a window's selected mutation.
 * `undefined` keeps the request in process:
 * no route, an unselected operation, or a target the route would refuse.
 * App Advisor's route (`APP_ADVISOR_ENTRY_ROUTE`) is selected the same way,
 * with no sender: main sends it on its own session. Each call counts its
 * backend (`files.<operation>.daemon` or `.direct`), and a routed one exactly
 * one outcome when it settles: `.daemon.served`; `.daemon.failed.<kind>`
 * with the protocol error kind the route reported for it, or
 * `.daemon.failed.other` for a kind outside the protocol's; or
 * `.daemon.failed.untyped` when the route reported no typed error: a host
 * refusal before any daemon contact, or a lost outcome, which the entry
 * adapter converts for the explorer before the route's hook sees it
 * (counting lost outcomes by kind is CAN-8055).
 *
 * Before any dispatch, a selected request asks the route whether the connected
 * daemon serves the operation. A daemon that does not (an older daemon still
 * running after an in-app update) counts `.daemon.not_capable` and runs in
 * process. An unreachable daemon retains the historical fallback reason
 * counter but refuses the write without counting `.direct`; an outage the
 * check itself refuses counts `.daemon.fallback.host_unavailable` once the
 * same way. `.daemon` is
 * counted only for a request the route serves. A request whose document
 * closed or navigated away before either dispatch runs nothing, counts
 * `.daemon.failed.cancelled` and fails as the route's own cancellation does.
 * Known limit: a reconnect to an
 * older daemon between this check and the route's own connection surfaces as
 * that mutation's typed failure, never as a second execution.
 */
function routedMutation<Result>(
  routing: DaemonEntryRouting<Result>,
  request: { projectId: string; worktreeId: string },
  operation: DaemonEntryOperation,
  caller: CanopyCallerDescriptor,
  route: DaemonEntryRouteRequest | undefined,
  run: (
    daemon: DaemonEntryRoute,
    context: DaemonEntryRequest,
  ) => Promise<Result>,
): Promise<Result> | undefined {
  const { entryRoute, routeTarget, host } = routing;
  const { projectId: workspaceId, worktreeId } = request;
  const window = route && 'sender' in route ? route : undefined;
  if (PAIRED_OPERATIONS.has(operation) && remoteBridgeOfCaller(caller) !== null)
    return routedPairedMutation(routing, operation, caller, window, run);
  if (
    route === undefined ||
    !entryRoute ||
    !isDaemonEntrySelected(operation) ||
    routeTarget?.({
      scope: { workspaceId, worktreeId },
      caller,
      senderId: window?.sender.id ?? null,
    }) !== true
  ) {
    entryCounters.selected(operation, 'direct');
    return undefined;
  }
  const [daemonRoute, counted] = countedRoute<Result>(
    entryRoute,
    host,
    operation,
  );
  const context: DaemonEntryRequest = window
    ? { sender: window.sender, caller }
    : { caller };
  const { direct } = routing;
  const decided: Promise<DaemonEntryCapability> =
    daemonRoute.capability && direct
      ? daemonRoute.capability(operation, context)
      : Promise.resolve(CAPABLE);
  return decided.then((capability) => {
    // Synchronous from here to each dispatch: no navigation can land between
    // this check and `direct` or the route's own owner binding.
    if (capability.kind === 'cancelled' || capability.owner?.aborted) {
      entryCounters.outcome(operation, 'daemon.failed.cancelled');
      throw toLegacyFileTreeMutationError(windowClosed());
    }
    if (direct && capability.kind === 'not_capable') {
      entryCounters.outcome(operation, 'daemon.not_capable');
      return direct();
    }
    if (capability.kind === 'unreachable') {
      entryCounters.outcome(operation, `daemon.fallback.${capability.reason}`);
      throw new EntryWriteUnavailable();
    }
    entryCounters.selected(operation, 'daemon');
    return counted(run(daemonRoute, context));
  });
}

/**
 * The route for one routed call, and `counted`, which counts the outcome its
 * mutation settles with: `.daemon.served`, or `.daemon.failed.<kind>` from
 * the route's failure hook. An `unrouted` save never reached the daemon, and
 * main writes that one directly: it counts `.direct`.
 */
function countedRoute<Result>(
  entryRoute: NonNullable<DaemonEntryRouting<Result>['entryRoute']>,
  host: DaemonEntryRouteOptions['host'],
  operation: DaemonEntryOperation,
): [CapableDaemonEntryRoute, (mutation: Promise<Result>) => Promise<Result>] {
  let failure: string | undefined;
  const daemonRoute = entryRoute(host, (error) => {
    failure = DAEMON_FAILURE_KINDS.has(error.payload.kind)
      ? error.payload.kind
      : 'other';
  });
  return [
    daemonRoute,
    (mutation) => {
      void mutation.then(
        (result) =>
          result === 'unrouted'
            ? entryCounters.selected(operation, 'direct')
            : entryCounters.outcome(operation, 'daemon.served'),
        () =>
          entryCounters.outcome(
            operation,
            `daemon.failed.${failure ?? 'untyped'}`,
          ),
      );
      return mutation;
    },
  ];
}

/**
 * The writes a paired Remote Control controller sends through the daemon or
 * not at all (CAN-9912): its saves and file-tree creates. Its deletes, copies
 * and moves keep main's path for now.
 */
const PAIRED_OPERATIONS: ReadonlySet<DaemonEntryOperation> = new Set([
  'save',
  'create-file',
  'create-directory',
]);

/**
 * A paired controller's save or create (CAN-9912): the entry route sends it
 * on main's own peer session naming the device, and the daemon admits it.
 * It never runs in process. No route, an unselected operation or no trusted
 * sender is refused here with `permission_denied` and
 * `worker.filesystem.write.callerRefused`; the route refuses the rest
 * (another sender, a lost pairing, an unrouted scope, a daemon that cannot be
 * reached or cannot admit the origin) the same way before any effect. Counts
 * `.daemon` and one outcome, as a window's routed call does.
 */
function routedPairedMutation<Result>(
  routing: DaemonEntryRouting<Result>,
  operation: DaemonEntryOperation,
  caller: CanopyCallerDescriptor,
  route: DaemonFilesRouteRequest | undefined,
  run: (
    daemon: DaemonEntryRoute,
    context: DaemonEntryRequest,
  ) => Promise<Result>,
): Promise<Result> {
  const { entryRoute, host } = routing;
  entryCounters.selected(operation, 'daemon');
  if (!route?.sender || !entryRoute || !isDaemonEntrySelected(operation)) {
    entryCounters.outcome(operation, 'daemon.failed.permission_denied');
    const refusal = pairedFileWriteRefused();
    const legacy =
      operation === 'save'
        ? toLegacyFileSaveError(refusal)
        : toLegacyFileTreeMutationError(refusal);
    return Promise.reject(legacy instanceof Error ? legacy : refusal);
  }
  const [daemonRoute, counted] = countedRoute<Result>(
    entryRoute,
    host,
    operation,
  );
  return counted(
    run(daemonRoute, {
      sender: route.sender,
      caller,
      ...(route.mayCommit && { mayCommit: route.mayCommit }),
    }),
  );
}

const CAPABLE: DaemonEntryCapability = { kind: 'capable' };

const DAEMON_FAILURE_KINDS: ReadonlySet<string> = new Set<string>(
  CANOPY_ERROR_KINDS,
);
