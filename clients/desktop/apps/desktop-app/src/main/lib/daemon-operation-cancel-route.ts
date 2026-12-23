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

/**
 * `core.operation.cancel` on core-daemon (CAN-9907, Option A pattern).
 * core-daemon owns cancel admission and the operation ledger on every
 * platform. Electron main's desktop dispatcher, which the renderer, Remote
 * Control and App Advisor reach, sends every cancel to the daemon on main's
 * own peer session; nothing is cancelled through main's handler.
 *
 * - Work a daemon domain runs is cancelled there.
 * - Work a domain in this process still runs (chat turns, subagents, helpers,
 *   sign-in, advisor, catalog, hook queue, pipelines, scripts, the local
 *   worker, ...) is cancelled by the daemon raising ONE typed owner request,
 *   `owner.operation.cancel` (`core:operation-ledger`), back to this
 *   process's owner subscription. Only the daemon raises it; only the proven
 *   owner session subscribes to and answers it. This process answers it with
 *   the domain's rules and writes nothing.
 * - The requester is recorded as it was before: for a kind this process
 *   cancelled itself, the owner session records the caller's intent first
 *   (`core.operationLedger.cancelIntent`, owner grant only), and the ledger
 *   keeps the first intent.
 *
 * Fail closed: an unreachable or latched daemon, one that does not serve the
 * cancel, a lapsed session, or a daemon whose owner request goes unanswered
 * is a typed `unavailable` refusal, never a silent success, and nothing is
 * cancelled in process. One residual stays in process: a summary run main's
 * local fallback schedule owns (CAN-9910) is cancelled where it runs.
 *
 * Selected on macOS, Linux and Windows (`DAEMON_OPERATION_LEDGER_PLATFORMS`).
 */

const CANCEL = 'core.operation.cancel';
const OWNER_SCOPE = 'core:operation-ledger';
const OWNER_ACTION = 'owner.operation.cancel';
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

/** What the route needs of the operation service main's owner session runs. */
export type DaemonOperationCancelService = Pick<
  RemoteOperationService,
  'recordCancelRequest' | 'withdrawCancelRequest'
>;

/**
 * Which cancels reached this process's owner handler while a route call was
 * in flight (CAN-9907): a cancel the daemon refused without asking this
 * process was never delivered, so the intent the call recorded is withdrawn.
 */
export interface OperationCancelDeliveries {
  /** Called by the owner handler for each `owner.operation.cancel` it gets. */
  note(operationId: string): void;
  /** Starts watching one operation for the length of a call. */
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
  /** The host's platform; defaults to this host's. */
  readonly platform?: PlatformOperatingSystem | null;
  /** Where the daemon holds the operation ledger; defaults to the compiled table. */
  readonly platforms?: Readonly<Record<PlatformOperatingSystem, boolean>>;
  /** False while the daemon is latched unreachable: nothing is sent and the cancel fails closed. */
  readonly reachable?: () => boolean;
  /** Main's own peer session holding read and cancel; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonOperationCancelClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly service: DaemonOperationCancelService;
  /** The owner requests this process's handler received. */
  readonly deliveries: OperationCancelDeliveries;
  /** Opens the owner subscription the daemon's owner request rides; a rejection refuses the cancel before anything is recorded. */
  readonly ensureOwner?: () => Promise<void>;
  /** The CAN-9910 residual: a summary run main's local schedule owns. */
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

/**
 * The daemon's typed refusals of a kind this process runs that come before
 * it asks this process: no owner ready (`unavailable`), or no owner port
 * (`core.operation.invalidState`).
 *
 * Matching any `unavailable` is safe because the caller also requires that
 * this process's owner handler never received the request for this
 * operation during the call: the daemon's only `unavailable` after asking
 * (no answer in time, a non-answer) follows a delivery the handler notes,
 * so an undelivered `unavailable` is a refusal before anyone was asked, and
 * no domain here can have stopped the work.
 */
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

/** Constructing the route makes no daemon contact. */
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
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const platforms = options.platforms ?? DAEMON_OPERATION_LEDGER_PLATFORMS;
  const selected = platform !== null && platforms[platform] === true;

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
      // Fail closed: a selected host never cancels through main's handler.
      if (!client.manifest.has('operations', CANCEL)) throw cancelUnavailable();
      // The owner subscription must be open before the daemon asks it;
      // without it nothing is recorded and the cancel is refused.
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
        // A recorded intent already checked the revision; sending it again
        // would conflict with the intent's own revision.
        return await client.instruction(
          CANCEL,
          recorded
            ? { operationId: params.operationId, reason: params.reason }
            : params,
          { signal: context.signal },
        );
      } catch (error) {
        const lapsed = isLeaseRefusal(error);
        // Withdraw only on the daemon's typed refusals that come before it
        // asks this process: a lapsed lease (any kind), or a kind this
        // process runs refused without asking it (no owner ready, no owner
        // port). The intent this call wrote goes, so the refused cancel never
        // takes effect at a restart. A delivered request (no answer in time,
        // a non-answer), an aborted call or a dropped connection leaves it:
        // the daemon may have acted.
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

/**
 * Answers the daemon's `owner.operation.cancel` for work a domain in this
 * process runs (CAN-9907): the domain's rules decide, and nothing is written
 * here. Any other action under the scope, an aborted request, or a domain's
 * unexpected failure is answered as a failure, which the daemon refuses
 * closed.
 */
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
    // Past its deadline the daemon has already refused it; stop nothing.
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

/** The `core:operation-ledger` handler this module set last, if any. */
let installedOwnerHandler: unknown = null;

/** Main's own peer session for operation cancels, holding read and cancel. */
async function defaultSession(): Promise<DaemonOperationCancelClient> {
  getElectronDaemonHealth().setConsumerEnabled('operation_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:operation-cancel',
    authorityId,
    interfaceKind: 'desktop',
    grants: [OPERATION_GRANTS.read, OPERATION_GRANTS.cancel],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Routes the desktop dispatcher's `core.operation.cancel` to core-daemon and
 * sets this process's `core:operation-ledger` owner handler, where the
 * daemon holds the ledger through `service`. Returns null otherwise: the
 * adapter's handler stays.
 */
export function daemonOperationCancel(
  service: OperationServicePort,
  handler: OperationCancelHandler,
  options: Pick<
    DaemonOperationCancelRouteOptions,
    'platform' | 'platforms' | 'localFirst'
  > = {},
): { cancel: OperationCancelHandler; close(): void } | null {
  if (!(service instanceof RemoteOperationService)) return null;
  const deliveries = createOperationCancelDeliveries();
  const route = createDaemonOperationCancelRoute({
    ...options,
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: defaultSession,
    unreachableReason: daemonUnreachableReason,
    onFallback: (reason) =>
      getElectronDaemonHealth().noteFallback('operation_reads', reason),
    service,
    deliveries,
    ensureOwner: ensureDaemonPipelineOwnerSettlement,
  });
  const answer = createOperationCancelOwnerHandler(service, deliveries);
  // The newest runtime's service answers; an earlier one's handler goes.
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
      // Only this runtime's own handler goes; a newer runtime's stays.
      if (installedOwnerHandler !== answer) return;
      installedOwnerHandler = null;
      setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, null);
    },
  };
}
