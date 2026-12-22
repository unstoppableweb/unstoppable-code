import {
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  isTerminalOperationStatus,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type DelegationDispatchInput,
  type DelegationLeaseRecord,
  type DelegationLeaseTerms,
  type DelegationRecord,
  type DelegationResolution,
  type ExecutionTargetRegistration,
  type OperationCancellation,
  type OperationRecord,
  type OperationRestart,
  type OperationRestartClass,
  type OperationRestartDisposition,
  type OperationStatus,
  type OperationTerminalStatus,
} from '@canopy/protocol/canopy-core';

import type {
  DelegationChange,
  OperationAcceptRequest,
  OperationAcceptResult,
  OperationChange,
  OperationFailureWriteOptions,
  OperationLedger,
  OperationLedgerEvent,
  OperationListPage,
  OperationListQuery,
  OperationNonTerminalStatus,
  OperationReceiptInput,
  OperationReceiptLookup,
  OperationUnfinishedPage,
  OperationUnfinishedQuery,
} from './ledger/ledger';
import {
  OperationLedgerError,
  OperationLedgerRefusedError,
} from './ledger/errors';

/**
 * How a domain's interrupted operation stands once the domain has looked
 * for it after a restart: resumed or reattached (`running` or `queued`),
 * finished, or `lost`.
 */
export type OperationRecovery =
  | { status: 'running' | 'queued' }
  | { status: 'completed'; outcome?: CanopyJsonValue }
  | { status: 'failed'; error: CanopyErrorPayload }
  | { status: 'cancelled' }
  | { status: 'lost' };

export interface OperationCancelRequest {
  reason: string;
  /** The principal that asked. */
  requestedBy: string;
}

/**
 * A domain that runs operations of some kinds (pipelines, scripts, hooks).
 * The ledger records the work; the domain keeps its own rules for
 * cancelling, recovering and validating it. Everything a domain records
 * (outcomes, errors, refusal messages) is served to every reader as is, so
 * it must be portable, user-facing data: no host paths, secrets or raw
 * provider errors.
 */
export interface OperationDomain {
  readonly domain: string;
  readonly kinds: readonly string[];
  /** How a restart reconciles this domain's unfinished work. */
  readonly restartClass: OperationRestartClass;
  /**
   * When true, unfinished rows of this domain are bound to this process's
   * lifetime rather than the remote ledger owner's `ownerRun`: reconcile them
   * once on ledger open even on a daemon-only restart, and do not re-reconcile
   * them when `runAsOwner` later updates the owner run.
   */
  readonly reconcileOnProcessStart?: boolean;
  /**
   * Optional predicate restricting which unfinished rows belong to this
   * process during process-start reconciliation (e.g. matching `operation.owner.id`
   * so daemon-only restarts never touch Electron-owned fallback/sentinel rows).
   */
  readonly reconcileProcessStartFilter?: (
    operation: OperationRecord,
  ) => boolean;
  /**
   * Apply the domain's cancellation rules. `cancelled` when the work has
   * stopped; `requested` when it will stop and the domain then finishes the
   * operation. Throw {@link OperationCancelRefusedError} to refuse. Must be
   * safe to call again for work already being cancelled, since a parent's
   * cancellation also reaches its children.
   */
  cancel(
    operation: OperationRecord,
    request: OperationCancelRequest,
  ): Promise<'cancelled' | 'requested'>;
  /**
   * Required for `resumable` and `reattachable` domains: resume the work
   * from the domain's own state, or find its effect still running. Never
   * starts possibly started effects again.
   */
  recover?(operation: OperationRecord): Promise<OperationRecovery>;
}

/** The domain's cancellation rules refuse this request. */
export class OperationCancelRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationCancelRefusedError';
  }
}

export type OperationCancelOutcome =
  | 'cancelled'
  | 'requested'
  | 'already-terminal';

/**
 * What the ledger owner's domain answered a cancel the ledger's process
 * delivered to it (CAN-9907): it stopped the work, it will record the
 * terminal state when the work stops, its rules refuse the cancel, or no
 * domain there runs the kind.
 */
export type OperationOwnerCancelAnswer =
  | { readonly outcome: 'cancelled' | 'requested' }
  | { readonly outcome: 'refused'; readonly message?: string }
  | { readonly outcome: 'unknown' };

/**
 * Delivers a cancel of a kind the ledger owner claimed
 * ({@link OperationService.registerOwnerDomains}) to the owner's process,
 * where its domain runs (CAN-9907). Only the ledger's process calls it, after
 * it recorded the intent. It throws {@link OperationOwnerCancelUnavailableError}
 * when no owner answers in time, none that serves the request is connected,
 * or the answer is not one of {@link OperationOwnerCancelAnswer}; an answer
 * after that changes nothing.
 */
export interface OperationOwnerCancelPort {
  /**
   * Whether an owner that serves the request is connected now. Without one
   * the cancel is refused before anything is recorded.
   */
  ready(): boolean;
  deliver(
    operation: OperationRecord,
    request: OperationCancelRequest,
  ): Promise<OperationOwnerCancelAnswer>;
}

/**
 * The ledger owner could not be asked, did not answer in time, or answered
 * with something that is not an answer (CAN-9907). The recorded intent
 * stays, so a restart cancels the work instead of resuming it, and a repeated
 * cancel delivers it again.
 */
export class OperationOwnerCancelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationOwnerCancelUnavailableError';
  }
}

export interface OperationServiceOptions {
  /** Opens the ledger on first use, so hosts that never use it pay nothing. */
  openLedger: () => OperationLedger | Promise<OperationLedger>;
  /**
   * Failures the service cannot return to a caller: domain recovery, child
   * cancellation, listeners, and `finishOrRecord` writes that failed twice or
   * `transitionOrRecord` writes that failed once.
   */
  onError?: (error: unknown, context: string) => void;
  clock?: () => number;
  /**
   * Delivers a cancel of an owner-claimed kind to the ledger owner
   * (CAN-9907). Without it such a cancel is refused, as before.
   */
  ownerCancel?: OperationOwnerCancelPort;
}

export type OperationEventListener = (event: OperationLedgerEvent) => void;

const INTERRUPTED_ERROR: CanopyErrorPayload = {
  kind: 'failed_precondition',
  code: 'core.operation.interrupted',
  message:
    'A restart interrupted this operation. Its effects may be incomplete, so it was not run again.',
  retry: { kind: 'never' },
};

const AWAITING: Record<
  Exclude<OperationRestartClass, 'lost'>,
  OperationRestartDisposition
> = {
  resumable: 'awaiting-resume',
  reattachable: 'awaiting-reattach',
};

const RECOVERED: Record<
  Exclude<OperationRestartClass, 'lost'>,
  OperationRestartDisposition
> = {
  resumable: 'resumed',
  reattachable: 'reattached',
};

/**
 * The core-owned operation service over the ledger (CAN-4130). Domains admit
 * work through it before they acknowledge a request and report its
 * lifecycle; clients read, observe and cancel it through `core.operation.*`.
 *
 * Accepted work belongs to the ledger, not to the request that started it:
 * no caller's disconnect, abort signal or delivery deadline reaches the
 * record. Only an explicit cancellation, through the owning domain's rules,
 * stops it.
 */
/** One run of an admission batch, finished at once when it carries a terminal. */
export interface OperationAdmissionRun {
  readonly request: OperationAcceptRequest;
  readonly finishAs?: {
    status: OperationTerminalStatus;
    outcome?: CanopyJsonValue;
    error?: CanopyErrorPayload;
  };
}

/** A source's runs and the state that fired them, admitted together. */
export interface OperationAdmissionBatch {
  readonly head?: { source: string; subject: string; value: string };
  readonly runs: readonly OperationAdmissionRun[];
}

/** How one run of an admission batch was recorded. */
export type OperationAdmissionOutcome =
  | { status: 'accepted'; operation: OperationRecord }
  /** Accepted and finished at once with its terminal. */
  | { status: 'stopped'; operation: OperationRecord }
  /** Accepted before; this is its recorded run. */
  | { status: 'duplicate'; operation: OperationRecord }
  /** Its key was used before with other parameters. */
  | { status: 'keyReused' };

/**
 * What domains call on the operation service, wherever its ledger lives: the
 * in-process service implements it, and so does a client of a service another
 * process owns. `ready` only says the ledger opened and reconciled; the handle
 * stays with the process that owns it.
 */
export type OperationServicePort = Omit<
  OperationService,
  | 'ready'
  | 'runAsOwner'
  | 'cancelQueuedPipeline'
  | 'registerOwnerDomains'
  | 'cancelIntent'
  | 'withdrawCancelIntent'
  | 'recordRecovery'
  | 'listUnfinished'
  | 'finishFailed'
  | 'errorReferenceOf'
> & {
  ready(): Promise<unknown>;
} & Partial<Pick<OperationService, 'finishFailed' | 'errorReferenceOf'>>;

/**
 * A domain whose work runs in the ledger owner's process, not the one that
 * holds the ledger (CAN-6986 L3): the owner cancels and recovers its work
 * there and records the result through the ledger's writes.
 */
export interface OperationOwnerDomain {
  readonly domain: string;
  readonly kinds: readonly string[];
  readonly restartClass: OperationRestartClass;
}

export class OperationService {
  private readonly domains = new Map<string, OperationDomain>();
  /** The ledger owner's domains, by kind; never in {@link domains}. */
  private readonly ownerDomains = new Map<string, OperationOwnerDomain>();
  private readonly processReconciled = new Set<string>();
  private readonly listeners = new Set<OperationEventListener>();
  private readonly recoveries = new Set<Promise<void>>();
  private readonly cancelDeliveries = new Map<string, Promise<unknown>>();
  /** In-process worker leases, per opened ledger and target. */
  private readonly placements = new WeakMap<
    OperationLedger,
    Map<string, DelegationLeaseRecord>
  >();
  private opening: Promise<OperationLedger> | null = null;
  private ledger: OperationLedger | null = null;
  private closed = false;
  private readonly clock: () => number;

  constructor(private readonly options: OperationServiceOptions) {
    this.clock = options.clock ?? Date.now;
  }

  /**
   * Register a domain. Its unfinished work that no domain claimed at open
   * is reconciled now by the domain's restart class.
   */
  registerDomain(domain: OperationDomain): void {
    if (domain.restartClass !== 'lost' && !domain.recover)
      throw new Error(
        `Operation domain ${domain.domain} is ${domain.restartClass} and needs recover().`,
      );
    for (const kind of domain.kinds) {
      const existing = this.domains.get(kind) ?? this.ownerDomains.get(kind);
      if (existing)
        throw new Error(
          `Operation kind ${kind} is claimed by both ${existing.domain} and ${domain.domain}.`,
        );
    }
    for (const kind of domain.kinds) this.domains.set(kind, domain);
    const ledger = this.ledger;
    if (!ledger) return;
    for (const operation of ledger.listUnfinished(domain.kinds))
      if (
        operation.restart?.disposition === 'unclaimed' &&
        operation.status === 'paused'
      )
        this.reconcileClaimed(
          ledger,
          this.inheritCancellation(ledger, operation),
          domain,
        );
  }

  /** The ledger, opened and reconciled. */
  ready(): Promise<OperationLedger> {
    if (this.closed) return Promise.reject(closedError());
    // A failed open is not cached: the next call tries again, and a ledger
    // that opened but could not be reconciled is closed so its lock frees.
    this.opening ??= (async (): Promise<OperationLedger> => {
      const ledger = await this.options.openLedger();
      try {
        if (this.closed) throw closedError();
        ledger.compact();
        const reconciledIds = new Set<string>();
        for (const operation of ledger.listInterrupted()) {
          reconciledIds.add(operation.operationId);
          if (this.domains.get(operation.kind)?.reconcileOnProcessStart) {
            this.processReconciled.add(operation.operationId);
          }
          this.reconcileInterrupted(ledger, operation);
        }
        // CAN-9910: daemon-executed domains that opt into process-start
        // reconciliation lost their in-memory timers/workers on a daemon-only
        // restart even when rows share the surviving owner process's `ownerRun`.
        const processLocalKinds: string[] = [];
        for (const [kind, domain] of this.domains) {
          if (domain.reconcileOnProcessStart) processLocalKinds.push(kind);
        }
        if (processLocalKinds.length > 0) {
          for (const operation of ledger.listUnfinished(processLocalKinds)) {
            if (reconciledIds.has(operation.operationId)) continue;
            const domain = this.domains.get(operation.kind);
            if (
              domain?.reconcileProcessStartFilter &&
              !domain.reconcileProcessStartFilter(operation)
            ) {
              continue;
            }
            this.processReconciled.add(operation.operationId);
            this.reconcileInterrupted(ledger, operation);
          }
        }
        this.ledger = ledger;
        return ledger;
      } catch (error) {
        ledger.close();
        throw error;
      }
    })().catch((error: unknown) => {
      this.opening = null;
      throw error;
    });
    return this.opening;
  }

  /**
   * Run the open ledger as the owner process `ownerRun` (CAN-6986 L3). A new
   * owner process starts a new run: work earlier runs left unfinished is
   * reconciled as at an open, and the in-process worker is placed again.
   * The same process resumes its run, after a reconnect or this process's
   * restart, and its work is left as it is. Every call reconciles what
   * earlier runs left, so a retry after a failed reconciliation finishes it.
   */
  async runAsOwner(ownerRun: string): Promise<string> {
    const ledger = await this.ready();
    const claimId = ledger.runAsOwner(ownerRun);
    for (const operation of ledger.listInterrupted()) {
      if (this.processReconciled.has(operation.operationId)) continue;
      this.reconcileInterrupted(ledger, operation);
    }
    return claimId;
  }

  /**
   * Claim the ledger owner's domains (CAN-6986 L3) for its process's run,
   * {@link runAsOwner}. A new owner process replaces the earlier one's
   * domains; the same process may claim its domains again. `lost`
   * work is settled here; the rest is left paused and awaiting, for the
   * owner to find through {@link list} and recover in its own process with
   * {@link recordRecovery}. A kind claimed twice is refused before anything
   * changes.
   */
  async registerOwnerDomains(
    domains: readonly OperationOwnerDomain[],
    options: { readonly ownerRun: string },
  ): Promise<{
    ledgerId: string;
    eventsHead: number;
    runEpoch: string;
    claimId: string;
    resumed: boolean;
  }> {
    const ledger = await this.ready();
    const eventsHead = ledger.eventsHead();
    const newProcess = ledger.ownerRun !== options.ownerRun;
    const claimed = new Map<string, OperationOwnerDomain>();
    for (const domain of domains)
      for (const kind of domain.kinds) {
        const owned = newProcess ? undefined : this.ownerDomains.get(kind);
        const existing =
          claimed.get(kind) ??
          this.domains.get(kind) ??
          (owned?.domain === domain.domain ? undefined : owned);
        if (existing)
          throw new OperationLedgerRefusedError(
            'invalid-state',
            `Operation kind ${kind} is claimed by both ${existing.domain} and ${domain.domain}.`,
            { kind },
          );
        claimed.set(kind, domain);
      }
    if (newProcess) this.ownerDomains.clear();
    const claimId = await this.runAsOwner(options.ownerRun);
    for (const [kind, domain] of claimed) this.ownerDomains.set(kind, domain);
    for (const operation of ledger.listUnfinished(Array.from(claimed.keys()))) {
      const domain = claimed.get(operation.kind);
      if (
        !domain ||
        operation.status !== 'paused' ||
        operation.restart?.disposition !== 'unclaimed'
      )
        continue;
      this.settleClaim(
        ledger,
        this.inheritCancellation(ledger, operation),
        domain.restartClass,
      );
    }
    return {
      ledgerId: ledger.ledgerId,
      eventsHead,
      runEpoch: ledger.runEpoch,
      claimId,
      resumed: !newProcess,
    };
  }

  /**
   * Record the cancellation intent of the ledger owner's request before its
   * domain is told (CAN-6986 L3), as {@link cancel} does before it asks a
   * domain in this process. Finished work changes nothing.
   */
  async cancelIntent(
    operationId: string,
    request: OperationCancelRequest & { expectedRevision?: number },
  ): Promise<{
    operation: OperationRecord;
    outcome: 'recorded' | 'already-terminal';
    /** Whether this call wrote the intent; an earlier one is kept (CAN-9907). */
    created: boolean;
  }> {
    const ledger = await this.ready();
    const current = ledger.get(operationId);
    if (!current)
      throw new OperationLedgerRefusedError(
        'not-found',
        'This operation does not exist.',
        { operationId },
      );
    if (
      request.expectedRevision !== undefined &&
      request.expectedRevision !== current.revision
    )
      throw new OperationLedgerRefusedError(
        'revision-conflict',
        'This operation changed since it was read.',
        { operationId, currentRevision: current.revision },
      );
    if (isTerminalOperationStatus(current.status))
      return {
        operation: current,
        outcome: 'already-terminal',
        created: false,
      };
    const requested = ledger.requestCancel(
      operationId,
      {
        requestedAt: this.now(),
        requestedBy: request.requestedBy,
        reason: request.reason,
      },
      { expectedRevision: request.expectedRevision },
    );
    this.publish(requested.event);
    const terminal = isTerminalOperationStatus(requested.operation.status);
    return {
      operation: requested.operation,
      outcome: terminal ? 'already-terminal' : 'recorded',
      // The ledger writes no event when an earlier intent is kept.
      created: !terminal && requested.event !== null,
    };
  }

  /** Withdraw the intent a refused owner cancellation recorded. */
  async withdrawCancelIntent(operationId: string): Promise<OperationChange> {
    const change = (await this.ready()).withdrawCancel(operationId);
    this.publish(change.event);
    return change;
  }

  /**
   * Record what the ledger owner's domain found for work
   * {@link registerOwnerDomains} left awaiting, as {@link recover} records
   * a domain's answer in this process: whenever the work is unfinished. An
   * answer from another run than the ledger's, or for work that is missing
   * or finished, changes nothing and resolves null.
   */
  async recordRecovery(
    operationId: string,
    restartClass: Exclude<OperationRestartClass, 'lost'>,
    recovery: OperationRecovery,
    runEpoch: string,
  ): Promise<OperationRecord | null> {
    const ledger = await this.ready();
    const current = ledger.get(operationId);
    if (
      runEpoch !== ledger.runEpoch ||
      !current ||
      isTerminalOperationStatus(current.status) ||
      this.ownerDomains.get(current.kind)?.restartClass !== restartClass
    )
      return null;
    return this.writeRecovery(ledger, current, restartClass, recovery);
  }

  /** Resolves once every domain recovery started so far has settled. */
  async whenReconciled(): Promise<void> {
    await this.ready();
    while (this.recoveries.size > 0)
      await Promise.allSettled(Array.from(this.recoveries));
  }

  subscribe(listener: OperationEventListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Accept work and commit its record, and its idempotency key when keyed,
   * before the caller acknowledges anything. A retry with the same key
   * returns the recorded operation instead of new work: check `status`
   * before starting any effect.
   */
  async admit(
    request: OperationAcceptRequest,
    options: {
      /**
       * Called synchronously once the ledger is ready, right before commit.
       * A throw admits nothing.
       */
      beforeCommit?: () => void;
    } = {},
  ): Promise<OperationAcceptResult> {
    const ledger = await this.ready();
    options.beforeCommit?.();
    const result = ledger.accept(request);
    if (result.status === 'accepted') this.publish(result.event);
    return result;
  }

  /**
   * Accept a source's runs and record the state that fired them in one
   * transaction (CAN-6986 L2). Each run is accepted, and finished at once
   * when it carries a terminal, as a gate that stopped it does. A key used
   * before with other parameters is that run's `keyReused` outcome, not a
   * throw; any other failure rolls the batch back. Events are published in
   * order once it commits, and none on a throw.
   */
  async admitInitiatedRuns(
    batch: OperationAdmissionBatch,
    options: {
      /**
       * Called synchronously once the ledger is ready, right before the
       * transaction. A throw admits nothing (CAN-9912: the source's
       * observation no longer stands).
       */
      beforeCommit?: () => void;
    } = {},
  ): Promise<OperationAdmissionOutcome[]> {
    const ledger = await this.ready();
    options.beforeCommit?.();
    const events: (OperationLedgerEvent | null)[] = [];
    const outcomes = ledger.atomically(() => {
      const { head } = batch;
      if (head) ledger.recordSourceHead(head.source, head.subject, head.value);
      return batch.runs.map((run): OperationAdmissionOutcome => {
        let accepted: OperationAcceptResult;
        try {
          accepted = ledger.accept(run.request);
        } catch (error) {
          if (
            error instanceof OperationLedgerRefusedError &&
            error.refusal === 'key-reused'
          )
            return { status: 'keyReused' };
          throw error;
        }
        if (accepted.status !== 'accepted')
          return { status: 'duplicate', operation: accepted.operation };
        events.push(accepted.event);
        if (!run.finishAs)
          return { status: 'accepted', operation: accepted.operation };
        const finished = ledger.finish(
          accepted.operation.operationId,
          run.finishAs,
        );
        events.push(finished.event);
        return { status: 'stopped', operation: finished.operation };
      });
    });
    for (const event of events) this.publish(event);
    return outcomes;
  }

  /**
   * Accept one run and finish it at once with its terminal, as a gate that
   * stopped it before it started does: two commits, as before L2, with the
   * events published once both are in. A recorded run with the same key is
   * a `duplicate` and is not finished again; a key used with other
   * parameters throws, as `accept` does.
   */
  async admitFinished(
    request: OperationAcceptRequest,
    terminal: NonNullable<OperationAdmissionRun['finishAs']>,
  ): Promise<
    | { status: 'accepted'; operation: OperationRecord }
    | { status: 'duplicate'; operation: OperationRecord }
  > {
    const ledger = await this.ready();
    const accepted = ledger.accept(request);
    if (accepted.status !== 'accepted')
      return { status: 'duplicate', operation: accepted.operation };
    const finished = ledger.finish(accepted.operation.operationId, terminal);
    this.publish(accepted.event);
    this.publish(finished.event);
    return { status: 'accepted', operation: finished.operation };
  }

  /**
   * End unfinished work as cancelled, recording the intent of a host stop
   * that asked for it first when none is recorded. A missing or finished
   * operation changes nothing.
   */
  async finishCancelled(
    operationId: string,
    intent?: OperationCancellation,
  ): Promise<void> {
    const ledger = await this.ready();
    const current = ledger.get(operationId);
    if (!current || isTerminalOperationStatus(current.status)) return;
    const events: (OperationLedgerEvent | null)[] = [];
    if (intent && !current.cancellation)
      events.push(ledger.requestCancel(operationId, intent).event);
    events.push(ledger.finish(operationId, { status: 'cancelled' }).event);
    for (const event of events) this.publish(event);
  }

  /**
   * Register an in-process execution target and take this ledger's lease
   * on it, once per opened ledger: the first call after an open takes the
   * lease, which settles dispatches an earlier run left unsettled, and later
   * calls return it.
   */
  async placeInProcessWorker(
    target: ExecutionTargetRegistration,
    terms: DelegationLeaseTerms,
  ): Promise<DelegationLeaseRecord> {
    const ledger = await this.ready();
    let leases = this.placements.get(ledger);
    if (!leases) {
      leases = new Map();
      this.placements.set(ledger, leases);
    }
    const placed = leases.get(target.targetId);
    if (placed?.runEpoch === ledger.runEpoch) return placed;
    ledger.registerTarget(target);
    const lease = ledger.acquireLease(target.targetId, terms);
    leases.set(target.targetId, lease);
    return lease;
  }

  /** Record a dispatch and its child operation in one transaction. */
  async acceptDispatch(
    request: OperationAcceptRequest & {
      parentOperationId: string;
      runtimeDelegationId: string;
    },
    dispatch: DelegationDispatchInput,
  ): Promise<{ result: OperationAcceptResult; delegation: DelegationRecord }> {
    const accepted = (await this.ready()).acceptDispatch(request, dispatch);
    if (accepted.result.status === 'accepted')
      this.publish(accepted.result.event);
    return accepted;
  }

  /** Record that a prepared dispatch was sent to its worker. */
  async markDispatched(delegationId: string): Promise<DelegationChange> {
    const change = (await this.ready()).markDispatched(delegationId);
    this.publish(change.change.event);
    return change;
  }

  /** Record that a dispatch's outcome is being asked for, or can't be. */
  async markDelegation(
    delegationId: string,
    state: 'reconciling' | 'unreachable',
  ): Promise<DelegationRecord> {
    return (await this.ready()).markDelegation(delegationId, state);
  }

  /** Settle a dispatch and finish its child operation in one transaction. */
  async settleDispatch(
    delegationId: string,
    settlement: {
      status: OperationTerminalStatus;
      outcome?: CanopyJsonValue;
      error?: CanopyErrorPayload;
      resolution: DelegationResolution;
    },
  ): Promise<DelegationChange> {
    const change = (await this.ready()).settleDispatch(
      delegationId,
      settlement,
    );
    this.publish(change.change.event);
    return change;
  }

  /** Only the ledger writer can arbitrate a queued cancellation against
   * markStarting. Keep the read and finish synchronous on that one writer. */
  async cancelQueuedPipeline(
    operationId: string,
    queueId: string,
  ): Promise<boolean> {
    const ledger = await this.ready();
    const current = ledger.get(operationId);
    if (
      current?.kind !== CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND ||
      current.receipt.idempotencyKey !== queueId
    )
      return false;
    if (current.status === 'cancelled') return true;
    if (current.status !== 'queued') return false;
    const change = ledger.finish(operationId, { status: 'cancelled' });
    this.publish(change.event);
    return true;
  }

  async get(operationId: string): Promise<OperationRecord | null> {
    return (await this.ready()).get(operationId);
  }

  /**
   * What the ledger recorded for a keyed request: absent, the operation it
   * admitted, or `key-reused` when the key was used with other parameters.
   */
  async lookupReceipt(
    kind: string,
    receipt: OperationReceiptInput,
  ): Promise<OperationReceiptLookup> {
    return (await this.ready()).lookupReceipt(kind, receipt);
  }

  /**
   * The status an operation had when the last restart reconciled it, when
   * that was queued or running; fixed once the ledger has opened.
   */
  async statusBeforeRestart(
    operationId: string,
  ): Promise<OperationStatus | null> {
    return (await this.ready()).statusBeforeRestart(operationId);
  }

  /** The state a source last recorded for a subject. */
  async sourceHead(source: string, subject: string): Promise<string | null> {
    return (await this.ready()).sourceHead(source, subject);
  }

  async getDelegation(delegationId: string): Promise<DelegationRecord | null> {
    return (await this.ready()).getDelegation(delegationId);
  }

  /** A parent's dispatches, oldest first. */
  async listDelegations(
    parentOperationId: string,
  ): Promise<DelegationRecord[]> {
    return (await this.ready()).listDelegations(parentOperationId);
  }

  async list(
    query: OperationListQuery,
  ): Promise<OperationListPage & { eventsHead: number }> {
    const ledger = await this.ready();
    // The head is read first, so events after it cover any later change.
    const eventsHead = ledger.eventsHead();
    return { ...ledger.list(query), eventsHead };
  }

  /**
   * Unfinished work in accept order, the order this service recovers and
   * cancels in, for the ledger owner's process to do the same (CAN-6986 L3).
   */
  async listUnfinished(
    query: OperationUnfinishedQuery,
  ): Promise<OperationUnfinishedPage & { eventsHead: number }> {
    const ledger = await this.ready();
    // The head is read first, so events after it cover any later change.
    const eventsHead = ledger.eventsHead();
    return { ...ledger.listUnfinishedPage(query), eventsHead };
  }

  async transition(
    operationId: string,
    status: OperationNonTerminalStatus,
  ): Promise<OperationRecord> {
    const change = (await this.ready()).transition(operationId, status);
    this.publish(change.event);
    return change.operation;
  }

  async reportProgress(
    operationId: string,
    progress: number,
  ): Promise<OperationRecord> {
    return (await this.ready()).reportProgress(operationId, progress);
  }

  async finish(
    operationId: string,
    terminal: {
      status: OperationTerminalStatus;
      outcome?: CanopyJsonValue;
      error?: CanopyErrorPayload;
    },
  ): Promise<OperationRecord> {
    return (await this.writeTerminal(operationId, terminal)).operation;
  }

  /**
   * {@link finish} as `failed`, through the same write, also returning the
   * reference the ledger stored for the failure (CAN-8606) so the caller's
   * reply can carry it. `errorReference` is ledger-internal: no handler or
   * wire field supplies it. A repeated finish stores nothing and returns
   * none.
   */
  async finishFailed(
    operationId: string,
    error: CanopyErrorPayload | undefined,
    options: OperationFailureWriteOptions = {},
  ): Promise<{ operation: OperationRecord; errorReference?: string }> {
    const change = await this.writeTerminal(
      operationId,
      { status: 'failed', ...(error && { error }) },
      options,
    );
    return {
      operation: change.operation,
      ...(change.errorReference !== undefined && {
        errorReference: change.errorReference,
      }),
    };
  }

  /**
   * The reference stored with an operation's recorded failure, for the call
   * that replays it (CAN-8606). Internal: no query or stream handler reads it.
   */
  async errorReferenceOf(operationId: string): Promise<string | undefined> {
    return (await this.ready()).errorReferenceOf(operationId);
  }

  private async writeTerminal(
    operationId: string,
    terminal: {
      status: OperationTerminalStatus;
      outcome?: CanopyJsonValue;
      error?: CanopyErrorPayload;
    },
    options: OperationFailureWriteOptions = {},
  ): Promise<OperationChange> {
    const change = (await this.ready()).finish(operationId, terminal, options);
    this.publish(change.event);
    return change;
  }

  /**
   * {@link finish} for a caller that cannot act on a failure (CAN-7116). A
   * failed write is tried once more (a second finish after a settle is a
   * refusal, so the retry cannot overwrite a newer state); a second failure
   * goes to `onError` as `finish`, so an unfinished record never goes
   * unnoticed. A refusal means the record already settled another way, so it
   * is not reported, nor is a write after {@link close}. Resolves null
   * instead of rejecting.
   */
  finishOrRecord(
    operationId: string,
    terminal: Parameters<OperationService['finish']>[1],
  ): Promise<OperationRecord | null> {
    return this.writeOrRecord('finish', () =>
      this.finish(operationId, terminal),
    );
  }

  /**
   * {@link transition} under the rules of {@link finishOrRecord}, except that
   * it is not retried: a late retry of an older transition could overwrite a
   * newer one, so the first failure goes to `onError` as `transition`.
   */
  transitionOrRecord(
    operationId: string,
    status: OperationNonTerminalStatus,
  ): Promise<OperationRecord | null> {
    return this.writeOrRecord(
      'transition',
      () => this.transition(operationId, status),
      1,
    );
  }

  /**
   * Cancel unfinished work from any client. The intent is recorded first,
   * then the owning domain applies its rules; a refusal withdraws the
   * intent. Unfinished children are cancelled through their own domains.
   */
  async cancel(
    operationId: string,
    request: OperationCancelRequest & { expectedRevision?: number },
  ): Promise<{ operation: OperationRecord; outcome: OperationCancelOutcome }> {
    const ledger = await this.ready();
    const current = ledger.get(operationId);
    if (!current)
      throw new OperationLedgerRefusedError(
        'not-found',
        'This operation does not exist.',
        { operationId },
      );
    if (
      request.expectedRevision !== undefined &&
      request.expectedRevision !== current.revision
    )
      throw new OperationLedgerRefusedError(
        'revision-conflict',
        'This operation changed since it was read.',
        { operationId, currentRevision: current.revision },
      );
    if (isTerminalOperationStatus(current.status))
      return { operation: current, outcome: 'already-terminal' };
    const domain = this.domains.get(current.kind);
    // CAN-9907: a kind the ledger owner claimed is cancelled by its domain in
    // the owner's process, over the one owner cancel port.
    const ownerCancel =
      !domain && this.ownerDomains.has(current.kind)
        ? this.options.ownerCancel
        : undefined;
    const route = domain
      ? ({ kind: 'domain', domain } as const)
      : ownerCancel
        ? ({ kind: 'owner', port: ownerCancel } as const)
        : null;
    if (!route)
      throw new OperationLedgerRefusedError(
        'invalid-state',
        'Nothing running here can cancel this operation.',
        { operationId, kind: current.kind },
      );
    if (route.kind === 'owner' && !route.port.ready())
      throw new OperationOwnerCancelUnavailableError(
        'The desktop app that runs this operation is not connected.',
      );
    // The initiator the ledger recorded, which the domain hears and the
    // children are cancelled as (CAN-9907).
    let initiator = request.requestedBy;
    // Requests for one operation share its recorded intent, so each one
    // records it and hears the domain's answer before the next: a refusal
    // withdraws only the intent its own request recorded.
    const delivered = await this.serializeCancel(operationId, () => {
      const requested = ledger.requestCancel(
        operationId,
        {
          requestedAt: this.now(),
          requestedBy: request.requestedBy,
          reason: request.reason,
        },
        { expectedRevision: request.expectedRevision },
      );
      this.publish(requested.event);
      if (isTerminalOperationStatus(requested.operation.status))
        return Promise.resolve(null);
      // The first intent stays, so a delivering caller never replaces the
      // requester: the domain hears the one the ledger recorded.
      initiator =
        requested.operation.cancellation?.requestedBy ?? request.requestedBy;
      const recorded = { reason: request.reason, requestedBy: initiator };
      // A repeated request is delivered again: an earlier delivery may have
      // failed after its intent was recorded, and domain cancellation is
      // safe to repeat.
      if (route.kind === 'domain')
        return this.cancelThroughDomain(
          ledger,
          requested.operation,
          route.domain,
          recorded,
        );
      return this.cancelThroughOwner(
        ledger,
        requested.operation,
        route.port,
        recorded,
      );
    });
    if (delivered === null)
      return {
        operation: ledger.get(operationId) ?? current,
        outcome: 'already-terminal',
      };
    const outcome = delivered;
    await this.cancelChildren(ledger, operationId, {
      reason: request.reason,
      requestedBy: initiator,
    });
    const operation = ledger.get(operationId) ?? current;
    // Work that finished another way while the domain was stopping it was
    // not cancelled, whatever the domain answered.
    return {
      operation,
      outcome:
        isTerminalOperationStatus(operation.status) &&
        operation.status !== 'cancelled'
          ? 'already-terminal'
          : outcome,
    };
  }

  /**
   * Resolves with the operation once it finishes. The signal only stops the
   * wait: an aborted wait leaves the operation as it is.
   */
  async waitForTerminal(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<OperationRecord> {
    const ledger = await this.ready();
    return new Promise<OperationRecord>((resolve, reject) => {
      const settle = (): boolean => {
        const operation = ledger.get(operationId);
        if (!operation) {
          stop();
          reject(
            new OperationLedgerRefusedError(
              'not-found',
              'This operation does not exist.',
              { operationId },
            ),
          );
          return true;
        }
        if (!isTerminalOperationStatus(operation.status)) return false;
        stop();
        resolve(operation);
        return true;
      };
      const onAbort = (): void => {
        stop();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error('The wait was aborted.'),
        );
      };
      const unsubscribe = this.subscribe((event) => {
        if (event.operation.operationId === operationId) settle();
      });
      const stop = (): void => {
        unsubscribe();
        signal?.removeEventListener('abort', onAbort);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      settle();
    });
  }

  /** Close the ledger. Running work stays recorded for the next process. */
  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.ledger?.close();
    this.ledger = null;
  }

  // A retried finish is safe: the same terminal status again changes nothing
  // and a different one is refused. A transition has no such guard.
  private async writeOrRecord(
    context: 'finish' | 'transition',
    write: () => Promise<OperationRecord>,
    attempts = 2,
  ): Promise<OperationRecord | null> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await write();
      } catch (error) {
        if (error instanceof OperationLedgerRefusedError || this.closed)
          return null;
        if (attempt >= attempts) {
          try {
            this.options.onError?.(error, context);
          } catch {
            // Callers do not await this; a failing observer changes nothing.
          }
          return null;
        }
      }
    }
  }

  private async serializeCancel<T>(
    operationId: string,
    deliver: () => Promise<T>,
  ): Promise<T> {
    const previous = this.cancelDeliveries.get(operationId);
    const delivery = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(deliver);
    const settled = delivery.catch(() => undefined);
    this.cancelDeliveries.set(operationId, settled);
    try {
      return await delivery;
    } finally {
      if (this.cancelDeliveries.get(operationId) === settled)
        this.cancelDeliveries.delete(operationId);
    }
  }

  private async cancelThroughDomain(
    ledger: OperationLedger,
    operation: OperationRecord,
    domain: OperationDomain,
    request: OperationCancelRequest,
  ): Promise<'cancelled' | 'requested'> {
    let disposition: 'cancelled' | 'requested';
    try {
      disposition = await domain.cancel(operation, request);
    } catch (error) {
      if (error instanceof OperationCancelRefusedError) {
        this.publish(ledger.withdrawCancel(operation.operationId).event);
        throw new OperationLedgerRefusedError('invalid-state', error.message, {
          operationId: operation.operationId,
        });
      }
      // The domain failed unexpectedly; the recorded intent stays, so a
      // restart cancels the work instead of resuming it.
      throw error;
    }
    if (disposition === 'cancelled') {
      const current = ledger.get(operation.operationId);
      if (current && !isTerminalOperationStatus(current.status))
        this.publish(
          ledger.finish(operation.operationId, { status: 'cancelled' }).event,
        );
    }
    return disposition;
  }

  /**
   * Has the ledger owner's domain apply a cancel whose intent is recorded
   * (CAN-9907), as {@link cancelThroughDomain} does for a domain here. A
   * refusal, or an owner with no domain for the kind, withdraws the intent.
   * An owner that could not be asked or did not answer leaves it, so a
   * restart cancels the work instead of resuming it.
   */
  private async cancelThroughOwner(
    ledger: OperationLedger,
    operation: OperationRecord,
    port: OperationOwnerCancelPort,
    request: OperationCancelRequest,
  ): Promise<'cancelled' | 'requested'> {
    let answer: OperationOwnerCancelAnswer;
    try {
      answer = await port.deliver(operation, request);
    } catch (error) {
      throw error instanceof OperationOwnerCancelUnavailableError
        ? error
        : new OperationOwnerCancelUnavailableError(
            'The app that runs this operation did not answer the cancel.',
          );
    }
    switch (answer.outcome) {
      case 'cancelled': {
        const current = ledger.get(operation.operationId);
        if (current && !isTerminalOperationStatus(current.status))
          this.publish(
            ledger.finish(operation.operationId, { status: 'cancelled' }).event,
          );
        return 'cancelled';
      }
      case 'requested':
        return 'requested';
      case 'refused':
      case 'unknown':
        this.publish(ledger.withdrawCancel(operation.operationId).event);
        throw new OperationLedgerRefusedError(
          'invalid-state',
          answer.outcome === 'refused' && answer.message
            ? answer.message
            : 'Nothing running here can cancel this operation.',
          { operationId: operation.operationId },
        );
      default:
        throw new OperationOwnerCancelUnavailableError(
          'The app that runs this operation answered the cancel with something else.',
        );
    }
  }

  private async cancelChildren(
    ledger: OperationLedger,
    operationId: string,
    request: OperationCancelRequest,
  ): Promise<void> {
    const children = ledger.listActiveChildren(operationId);
    const results = await Promise.allSettled(
      children.map((child) => this.cancel(child.operationId, request)),
    );
    for (const result of results)
      if (result.status === 'rejected')
        this.options.onError?.(result.reason, 'cancel-child');
  }

  /** Phase one of restart reconciliation; never leaves work `running`. */
  private reconcileInterrupted(
    ledger: OperationLedger,
    interrupted: OperationRecord,
  ): void {
    const operation = this.inheritCancellation(ledger, interrupted);
    const domain = this.domains.get(operation.kind);
    if (domain) {
      this.reconcileClaimed(ledger, operation, domain);
      return;
    }
    if (
      operation.status === 'paused' &&
      operation.restart?.disposition === 'unclaimed'
    )
      return;
    this.publish(
      ledger.reconcile(operation.operationId, {
        status: 'paused',
        claim: false,
        restart: this.restart(null, 'unclaimed'),
      }).event,
    );
  }

  /**
   * A process can stop between recording a parent's cancellation and
   * cascading it. Interrupted work under a cancelled ancestor takes that
   * intent before it is classified, so it is never resumed: at open, and
   * when a domain registers late for work the cascade could not reach.
   * Interrupted work is listed in accept order, so parents settle first.
   */
  private inheritCancellation(
    ledger: OperationLedger,
    operation: OperationRecord,
  ): OperationRecord {
    if (operation.cancellation) return operation;
    let ancestorId = operation.parentOperationId;
    while (ancestorId !== null) {
      const ancestor = ledger.get(ancestorId);
      if (!ancestor) break;
      if (ancestor.cancellation) {
        const change = ledger.requestCancel(operation.operationId, {
          requestedAt: this.now(),
          requestedBy: ancestor.cancellation.requestedBy,
          reason: ancestor.cancellation.reason,
        });
        this.publish(change.event);
        return change.operation;
      }
      ancestorId = ancestor.parentOperationId;
    }
    return operation;
  }

  private reconcileClaimed(
    ledger: OperationLedger,
    operation: OperationRecord,
    domain: OperationDomain,
  ): void {
    const restartClass = domain.restartClass;
    const awaiting = this.settleClaim(ledger, operation, restartClass);
    if (!awaiting || restartClass === 'lost') return;
    const recovery = this.recover(ledger, awaiting, domain, restartClass)
      .catch((error: unknown) => {
        this.options.onError?.(error, 'recover');
      })
      .finally(() => {
        this.recoveries.delete(recovery);
      });
    this.recoveries.add(recovery);
  }

  /**
   * Phase one for a claimed kind: `lost` work, and resumable work with a
   * recorded cancellation, is settled; the rest is left paused and awaiting
   * its domain, and returned.
   */
  private settleClaim(
    ledger: OperationLedger,
    operation: OperationRecord,
    restartClass: OperationRestartClass,
  ): OperationRecord | null {
    if (
      restartClass === 'lost' ||
      (operation.cancellation && restartClass === 'resumable')
    ) {
      this.publish(
        ledger.reconcile(
          operation.operationId,
          operation.cancellation
            ? {
                status: 'cancelled',
                restart: this.restart(restartClass, 'cancelled'),
              }
            : {
                status: 'failed',
                restart: this.restart(restartClass, 'lost'),
                error: INTERRUPTED_ERROR,
              },
        ).event,
      );
      return null;
    }
    const change = ledger.reconcile(operation.operationId, {
      status: 'paused',
      claim: true,
      restart: this.restart(restartClass, AWAITING[restartClass]),
    });
    this.publish(change.event);
    return change.operation;
  }

  /**
   * Phase two: the domain looks for its work. Until it answers, the record
   * stays paused and awaiting; a failed lookup leaves it that way.
   */
  private async recover(
    ledger: OperationLedger,
    operation: OperationRecord,
    domain: OperationDomain,
    restartClass: Exclude<OperationRestartClass, 'lost'>,
  ): Promise<void> {
    if (!domain.recover) return;
    const result = await domain.recover(operation);
    if (!ledger.isOpen) return;
    const current = ledger.get(operation.operationId);
    if (!current || isTerminalOperationStatus(current.status)) return;
    const recorded = this.writeRecovery(ledger, current, restartClass, result);
    const cancellation = recorded?.cancellation;
    if (recorded && cancellation && !isTerminalOperationStatus(recorded.status))
      await this.serializeCancel(operation.operationId, () =>
        this.cancelThroughDomain(ledger, recorded, domain, {
          reason: cancellation.reason,
          requestedBy: cancellation.requestedBy,
        }),
      );
  }

  /** Record a domain's answer for unfinished work it was asked to recover. */
  private writeRecovery(
    ledger: OperationLedger,
    current: OperationRecord,
    restartClass: Exclude<OperationRestartClass, 'lost'>,
    result: OperationRecovery,
  ): OperationRecord {
    const { operationId } = current;
    const recovered = this.restart(restartClass, RECOVERED[restartClass]);
    let change: OperationChange;
    switch (result.status) {
      case 'running':
      case 'queued':
        change = ledger.transition(operationId, result.status, {
          restart: recovered,
        });
        break;
      case 'completed':
      case 'cancelled':
        change = ledger.finish(operationId, {
          status: result.status,
          ...(result.status === 'completed' && result.outcome !== undefined
            ? { outcome: result.outcome }
            : {}),
          restart: recovered,
        });
        break;
      case 'failed':
        change = ledger.finish(operationId, {
          status: 'failed',
          error: result.error,
          restart: recovered,
        });
        break;
      case 'lost':
        change = ledger.finish(
          operationId,
          current.cancellation
            ? {
                status: 'cancelled',
                restart: this.restart(restartClass, 'cancelled'),
              }
            : {
                status: 'failed',
                error: INTERRUPTED_ERROR,
                restart: this.restart(restartClass, 'lost'),
              },
        );
        break;
    }
    this.publish(change.event);
    return change.operation;
  }

  private publish(event: OperationLedgerEvent | null): void {
    if (!event) return;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (error) {
        this.options.onError?.(error, 'listener');
      }
    }
  }

  private restart(
    restartClass: OperationRestartClass | null,
    disposition: OperationRestartDisposition,
  ): OperationRestart {
    return { class: restartClass, disposition, reconciledAt: this.now() };
  }

  private now(): string {
    return new Date(this.clock()).toISOString();
  }
}

function closedError(): OperationLedgerError {
  return new OperationLedgerError(
    'STORAGE_UNAVAILABLE',
    'The operation service is closed.',
  );
}
