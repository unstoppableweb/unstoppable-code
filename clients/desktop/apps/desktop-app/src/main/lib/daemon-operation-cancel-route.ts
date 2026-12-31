import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { DAEMON_OPERATION_LEDGER_PLATFORMS } from '@canopy/core-runtime/node/operations/ledger-path';
import {
  RemoteOperationService,
  type OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  OPERATION_GRANTS,
  type CanopyCallerDescriptor,
  type CoreOperationCancelParams,
  type CoreOperationCancelResult,
  type WorkerPipelineHostRequest,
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
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  ensureDaemonPipelineOwnerSettlement,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';

const CANCEL = 'core.operation.cancel';
const OWNER_SCOPE = 'core:operation-ledger';
const OWNER_ACTION = 'owner.operation.cancel';
const PROVEN_ONLY = 'core.approval.pending.list';
const SESSION_IDLE_WAIT_MS = 5_000;
const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

export interface DaemonOperationCancelClient {
  instruction(
    name: typeof CANCEL,
    params: CoreOperationCancelParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreOperationCancelResult>;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
  readonly signal: ElectronDaemonClient['signal'];
}

export type DaemonOperationCancelService = Pick<
  RemoteOperationService,
  'recordCancelRequest' | 'withdrawCancelRequest'
>;

export interface OperationCancelDeliveries {
  note(operationId: string): void;
  watch(operationId: string): { delivered(): boolean; stop(): void };
}

export function createOperationCancelDeliveries(): OperationCancelDeliveries {
  const watchers = new Map<string, Set<{ delivered: boolean }>>();
  return {
    note(operationId) {
      for (const watcher of watchers.get(operationId) ?? [])
        watcher.delivered = true;
    },
    watch(operationId) {
      const watcher = { delivered: false };
      let set = watchers.get(operationId);
      if (!set) {
        set = new Set();
        watchers.set(operationId, set);
      }
      set.add(watcher);
      return {
        delivered: (): boolean => watcher.delivered,
        stop: (): void => {
          const current = watchers.get(operationId);
          current?.delete(watcher);
          if (current?.size === 0) watchers.delete(operationId);
        },
      };
    },
  };
}

export interface DaemonOperationCancelRouteOptions {
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonOperationCancelClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly service: DaemonOperationCancelService;
  readonly deliveries: OperationCancelDeliveries;
  readonly ensureOwner?: () => Promise<void>;
  readonly localFirst?: (
    operationId: string,
  ) => Promise<CoreOperationCancelResult | null>;
}

export type OperationCancelHandler = (
  params: CoreOperationCancelParams,
  context: CanopyHandlerContext,
) => Promise<CoreOperationCancelResult> | CoreOperationCancelResult;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function cancelUnavailable(): CanopyOperationError {
  return canopyUnavailableError(
    'Operations cannot be cancelled right now. Try again.',
  );
}

function toOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

function isLeaseRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

function isRefusalBeforeAsking(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'unavailable' ||
    (payload?.kind === 'failed_precondition' &&
      payload.code === 'core.operation.invalidState')
  );
}

export function createDaemonOperationCancelRoute(
  options: DaemonOperationCancelRouteOptions,
): {
  cancel(
    params: CoreOperationCancelParams,
    context: CanopyHandlerContext,
    inProcess: () =>
      | Promise<CoreOperationCancelResult>
      | CoreOperationCancelResult,
  ): Promise<CoreOperationCancelResult>;
} {
  const platform = hostPlatform();
  const selected =
    platform !== null && DAEMON_OPERATION_LEDGER_PLATFORMS[platform] === true;

  return {
    async cancel(params, context, inProcess) {
      if (!selected) return inProcess();
      const local = await options.localFirst?.(params.operationId);
      if (local) return local;
      if (options.reachable?.() === false) throw cancelUnavailable();
      let client: DaemonOperationCancelClient;
      try {
        client = await options.session();
      } catch (error) {
        const reason = options.unreachableReason(error);
        if (reason === null) throw toOperationError(error);
        options.onFallback?.(reason);
        throw cancelUnavailable();
      }
      if (!client.manifest.has('operations', CANCEL)) throw cancelUnavailable();
      if (options.ensureOwner)
        await options.ensureOwner().catch(() => {
          throw cancelUnavailable();
        });
      const recorded = await options.service
        .recordCancelRequest(params.operationId, {
          reason: params.reason,
          requestedBy: context.caller.principalId,
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {}),
        })
        .catch((error: unknown) => {
          throw error instanceof CanopyOperationError
            ? error
            : cancelUnavailable();
        });
      const watch = recorded?.fresh
        ? options.deliveries.watch(params.operationId)
        : undefined;
      try {
        return await client.instruction(
          CANCEL,
          recorded
            ? { operationId: params.operationId, reason: params.reason }
            : params,
          { signal: context.signal },
        );
      } catch (error) {
        const lapsed = isLeaseRefusal(error);
        const dropped = context.signal.aborted || client.signal.aborted;
        if (
          recorded?.fresh &&
          !dropped &&
          ((lapsed && watch?.delivered() !== true) ||
            (recorded.owner &&
              watch?.delivered() === false &&
              isRefusalBeforeAsking(error)))
        )
          await options.service
            .withdrawCancelRequest(params.operationId)
            .catch(() => undefined);
        if (lapsed) throw cancelUnavailable();
        if (client.signal.aborted) options.onFallback?.('connection_lost');
        throw toOperationError(error);
      } finally {
        watch?.stop();
      }
    },
  };
}

function ownerAnswer(
  value:
    | { outcome: 'cancelled' | 'requested' | 'unknown' }
    | { outcome: 'refused'; message?: string },
): DaemonPipelineOwnerAnswer {
  return {
    result: {
      status: 'owner',
      value: { kind: 'operation.cancel', ...value },
    },
  };
}

function ownerFailure(message: string): DaemonPipelineOwnerAnswer {
  return {
    result: {
      status: 'failure',
      failureReason: null,
      message,
      outputs: {},
    },
  };
}

export function createOperationCancelOwnerHandler(
  service: Pick<RemoteOperationService, 'answerOwnerCancel'>,
  deliveries?: Pick<OperationCancelDeliveries, 'note'>,
): (
  envelope: WorkerPipelineHostRequest,
  signal: AbortSignal,
) => Promise<DaemonPipelineOwnerAnswer> {
  return async (envelope, signal) => {
    const request = envelope.request;
    if (request.action !== OWNER_ACTION)
      return ownerFailure(`Unsupported operation owner request.`);
    deliveries?.note(request.operationId);
    if (signal.aborted) return ownerFailure('The cancel was withdrawn.');
    const deadline = Date.parse(envelope.deadlineAt);
    if (Number.isFinite(deadline) && deadline <= Date.now())
      return ownerFailure('The cancel arrived after its deadline.');
    try {
      return ownerAnswer(
        await service.answerOwnerCancel({
          operationId: request.operationId,
          kind: request.kind,
          reason: request.reason,
          requestedBy: request.requestedBy,
        }),
      );
    } catch {
      return ownerFailure('This app could not stop the operation.');
    }
  };
}

const owner = new AbortController();

let installedOwnerHandler: unknown = null;

async function provenClient(
  caller: CanopyCallerDescriptor,
): Promise<ElectronDaemonClient> {
  const connections = getElectronDaemonConnections();
  const session = await connections.get(caller, owner.signal);
  if (session.client.manifest.has('operations', PROVEN_ONLY))
    return session.client;
  await ensureDaemonPipelineOwnerSettlement().catch(() => {
    throw cancelUnavailable();
  });
  const deadline = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(SESSION_IDLE_WAIT_MS),
  ]);
  for (;;) {
    try {
      const proven = await connections.get(caller, owner.signal, {
        replacing: [session],
      });
      return proven.client;
    } catch (error) {
      if (
        !(error instanceof CanopyClientError) ||
        error.payload.kind !== 'cancelled'
      )
        throw error;
      if (!(await connections.idle?.(error, deadline)))
        throw cancelUnavailable();
    }
  }
}

export async function daemonOperationCancelClient(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('operation_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:operation-cancel',
    authorityId,
    interfaceKind: 'desktop',
    grants: [OPERATION_GRANTS.read, OPERATION_GRANTS.cancel],
  };
  return provenClient(caller);
}

export function daemonOperationCancel(
  service: OperationServicePort,
  handler: OperationCancelHandler,
  options: Pick<DaemonOperationCancelRouteOptions, 'localFirst'> = {},
): { cancel: OperationCancelHandler; close(): void } | null {
  if (!(service instanceof RemoteOperationService)) return null;
  const deliveries = createOperationCancelDeliveries();
  const route = createDaemonOperationCancelRoute({
    ...options,
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: daemonOperationCancelClient,
    unreachableReason: daemonUnreachableReason,
    onFallback: (reason) =>
      getElectronDaemonHealth().noteFallback('operation_reads', reason),
    service,
    deliveries,
    ensureOwner: ensureDaemonPipelineOwnerSettlement,
  });
  const answer = createOperationCancelOwnerHandler(service, deliveries);
  setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, null);
  setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, answer);
  installedOwnerHandler = answer;
  let closed = false;
  return {
    cancel: (params, context) =>
      route.cancel(params, context, () => handler(params, context)),
    close: (): void => {
      if (closed) return;
      closed = true;
      if (installedOwnerHandler !== answer) return;
      installedOwnerHandler = null;
      setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, null);
    },
  };
}
