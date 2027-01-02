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

export function isDaemonEntrySelected(
  operation: DaemonEntryOperation,
  platform: ReadRoutePlatform | null = resolveReadRoutePlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_ENTRY_PRODUCTION_SELECTION[platform].has(operation)
  );
}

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

export const APP_ADVISOR_ENTRY_ROUTE = Object.freeze({
  appAdvisor: true,
} as const);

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

const appAdvisorOwner = new AbortController();

export function entrySession(
  lifetime: DaemonEntryRouteOptions['lifetime'],
  context: DaemonEntryRequest,
): { readonly owner: AbortSignal; readonly caller: CanopyCallerDescriptor } {
  return context.sender
    ? { owner: lifetime.ownerFor(context.sender), caller: context.caller }
    : { owner: appAdvisorOwner.signal, caller: appAdvisorEntryCaller };
}

export async function entryHost(
  options: Pick<DaemonEntryRouteOptions, 'hostContext'>,
): Promise<{ readonly authorityId: string }> {
  if (!getElectronDaemonHealth().isLatched()) {
    try {
      return await options.hostContext();
    } catch {}
  }
  throw new EntryWriteUnavailable();
}

export function entryClient<
  C extends { readonly signal?: AbortSignal },
>(session: { readonly client: C; readonly signal?: AbortSignal }): C {
  try {
    const client = session.client;
    if (!session.signal?.aborted && !client.signal?.aborted) return client;
  } catch {}
  throw new EntryWriteUnavailable();
}

export function windowClosed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The requesting window closed or reloaded.',
    retry: { kind: 'never' },
  });
}

export interface CapableDaemonEntryRoute extends DaemonEntryRoute {
  readonly capability?: (
    operation: DaemonEntryOperation,
    context: DaemonEntryRequest,
  ) => Promise<DaemonEntryCapability>;
}

export type OwnedDaemonEntryCapabilityCheck = (
  operation: DaemonEntryOperation,
  context: DaemonEntryRequest,
) => Promise<DaemonEntryCapability & { readonly owner: AbortSignal }>;

export interface DaemonEntryRouting<Result> {
  readonly entryRoute?: (
    host: DaemonEntryRouteOptions['host'],
    onFailure: NonNullable<DaemonEntryRouteOptions['onFailure']>,
  ) => CapableDaemonEntryRoute;
  readonly routeTarget?: (input: {
    readonly scope: CanopyWorkspaceScope;
    readonly caller: CanopyCallerDescriptor;
    readonly senderId: number | null;
  }) => boolean;
  readonly host: DaemonEntryRouteOptions['host'];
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

const PAIRED_OPERATIONS: ReadonlySet<DaemonEntryOperation> = new Set([
  'save',
  'create-file',
  'create-directory',
]);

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
