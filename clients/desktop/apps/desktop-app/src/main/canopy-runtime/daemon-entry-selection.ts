import type {
  FileTreeMutationRequest,
  FileTreeMutationResponse,
} from '@canopy/desktop-shared/types';
import {
  recordFilesRouteOutcome,
  recordFilesRouteSelected,
} from '@canopy/desktop-shared/node/work-counters';
import {
  CANOPY_ERROR_KINDS,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type {
  DaemonEntryRequest,
  DaemonEntryRoute,
  DaemonEntryRouteOptions,
} from './daemon-entry-route';
import type { DaemonFilesRouteRequest } from './daemon-files-route';
import {
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import { toLegacyFileTreeMutationError } from './worker-filesystem-mutation-adapter';

export type DaemonEntryOperation = Extract<
  FileTreeMutationRequest['operation'],
  'delete' | 'copy' | 'move'
>;

/**
 * Per-platform production selection for the daemon entry route (CAN-4730
 * E2-4). Windows keeps the in-process path until its qualification
 * (CAN-5932). Listed literally, so an operation never becomes selectable by
 * accident.
 */
export const DAEMON_ENTRY_PRODUCTION_SELECTION: Readonly<
  Record<ReadRoutePlatform, ReadonlySet<DaemonEntryOperation>>
> = {
  darwin: new Set<DaemonEntryOperation>(['delete', 'copy', 'move']),
  win32: new Set<DaemonEntryOperation>([]),
  linux: new Set<DaemonEntryOperation>(['delete', 'copy', 'move']),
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
 * connection; `cancelled` is the requesting document closing or navigating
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

/** What the runtime routes delete, copy and move through, from its own options. */
export interface DaemonEntryRouting {
  readonly entryRoute?: (
    host: DaemonEntryRouteOptions['host'],
    onFailure: NonNullable<DaemonEntryRouteOptions['onFailure']>,
  ) => CapableDaemonEntryRoute;
  readonly routeTarget?: (input: {
    readonly scope: CanopyWorkspaceScope;
    readonly caller: CanopyCallerDescriptor;
    readonly senderId: number;
  }) => boolean;
  readonly host: DaemonEntryRouteOptions['host'];
  /** The same request without a route, which the runtime runs in process. */
  readonly direct?: () => Promise<FileTreeMutationResponse>;
}

/**
 * The daemon entry route's answer for a window's selected delete, copy or
 * move that the route would serve. `undefined` keeps the request in process:
 * no trusted sender (the advisor actions host), no route, an unselected
 * operation, or a target the route would refuse. Each call counts its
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
 * running after an in-app update) counts `.daemon.not_capable`, and one that
 * can't be reached counts `.daemon.fallback.<reason>`; both then run the
 * request in process through `direct`, which counts `.direct`. `.daemon` is
 * counted only for a request the route serves. A request whose document
 * closed or navigated away before either dispatch runs nothing, counts
 * `.daemon.failed.cancelled` and fails as the route's own cancellation does.
 * Known limit: a reconnect to an
 * older daemon between this check and the route's own connection surfaces as
 * that mutation's typed failure, never as a second execution.
 */
export function routedEntryMutation(
  routing: DaemonEntryRouting,
  request: Extract<
    FileTreeMutationRequest,
    { operation: DaemonEntryOperation }
  >,
  caller: CanopyCallerDescriptor,
  route: DaemonFilesRouteRequest | undefined,
): Promise<FileTreeMutationResponse> | undefined {
  const { entryRoute, routeTarget, host } = routing;
  const { projectId: workspaceId, worktreeId, operation } = request;
  if (
    !route ||
    !entryRoute ||
    !isDaemonEntrySelected(operation) ||
    routeTarget?.({
      scope: { workspaceId, worktreeId },
      caller,
      senderId: route.sender.id,
    }) !== true
  ) {
    recordFilesRouteSelected(operation, 'direct');
    return undefined;
  }
  let failure: string | undefined;
  const daemonRoute = entryRoute(host, (error) => {
    failure = DAEMON_FAILURE_KINDS.has(error.payload.kind)
      ? error.payload.kind
      : 'other';
  });
  const context: DaemonEntryRequest = { sender: route.sender, caller };
  const { direct } = routing;
  const decided: Promise<DaemonEntryCapability> =
    daemonRoute.capability && direct
      ? daemonRoute.capability(operation, context)
      : Promise.resolve(CAPABLE);
  return decided.then((capability) => {
    // Synchronous from here to each dispatch: no navigation can land between
    // this check and `direct` or the route's own owner binding.
    if (capability.kind === 'cancelled' || capability.owner?.aborted) {
      recordFilesRouteOutcome(operation, 'daemon.failed.cancelled');
      throw toLegacyFileTreeMutationError(
        new CanopyOperationError({
          kind: 'cancelled',
          message: 'The requesting window closed or reloaded.',
          retry: { kind: 'never' },
        }),
      );
    }
    if (direct && capability.kind === 'not_capable') {
      recordFilesRouteOutcome(operation, 'daemon.not_capable');
      return direct();
    }
    if (direct && capability.kind === 'unreachable') {
      recordFilesRouteOutcome(
        operation,
        `daemon.fallback.${capability.reason}`,
      );
      return direct();
    }
    recordFilesRouteSelected(operation, 'daemon');
    const mutation = daemonRoute.mutate(request, context);
    void mutation.then(
      () => recordFilesRouteOutcome(operation, 'daemon.served'),
      () =>
        recordFilesRouteOutcome(
          operation,
          `daemon.failed.${failure ?? 'untyped'}`,
        ),
    );
    return mutation;
  });
}

const CAPABLE: DaemonEntryCapability = { kind: 'capable' };

const DAEMON_FAILURE_KINDS: ReadonlySet<string> = new Set<string>(
  CANOPY_ERROR_KINDS,
);
