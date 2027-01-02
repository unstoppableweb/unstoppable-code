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

export type OperationRecovery =
  | { status: 'running' | 'queued' }
  | { status: 'completed'; outcome?: CanopyJsonValue }
  | { status: 'failed'; error: CanopyErrorPayload }
  | { status: 'cancelled' }
  | { status: 'lost' };

export interface OperationCancelRequest {
  reason: string;
  requestedBy: string;
}

export interface OperationDomain {
  readonly domain: string;
  readonly kinds: readonly string[];
  readonly restartClass: OperationRestartClass;
  readonly reconcileOnProcessStart?: boolean;
  readonly reconcileProcessStartFilter?: (
    operation: OperationRecord,
  ) => boolean;
  cancel(
    operation: OperationRecord,
    request: OperationCancelRequest,
  ): Promise<'cancelled' | 'requested'>;
  recover?(
    operation: OperationRecord,
    shutdown?: AbortSignal,
  ): Promise<OperationRecovery>;
}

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

export type OperationOwnerCancelAnswer =
  | { readonly outcome: 'cancelled' | 'requested' }
  | { readonly outcome: 'refused'; readonly message?: string }
  | { readonly outcome: 'unknown' };

export class OperationRecoveryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationRecoveryUnavailableError';
  }
}

export interface OperationOwnerCancelPort {
  ready(): boolean;
  deliver(
    operation: OperationRecord,
    request: OperationCancelRequest,
  ): Promise<OperationOwnerCancelAnswer>;
}

export class OperationOwnerCancelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationOwnerCancelUnavailableError';
  }
}

export interface OperationServiceOptions {
  openLedger: () => OperationLedger | Promise<OperationLedger>;
  onError?: (error: unknown, context: string) => void;
  clock?: () => number;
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

export interface OperationAdmissionRun {
  readonly request: OperationAcceptRequest;
  readonly finishAs?: {
    status: OperationTerminalStatus;
    outcome?: CanopyJsonValue;
    error?: CanopyErrorPayload;
  };
}

export interface OperationAdmissionBatch {
  readonly head?: { source: string; subject: string; value: string };
  readonly runs: readonly OperationAdmissionRun[];
}

export type OperationAdmissionOutcome =
  | { status: 'accepted'; operation: OperationRecord }
  | { status: 'stopped'; operation: OperationRecord }
  | { status: 'duplicate'; operation: OperationRecord }
  | { status: 'keyReused' };

export type OperationServicePort = Omit<
  OperationService,
  | 'ready'
  | 'runAsOwner'
  | 'cancelQueuedPipeline'
  | 'registerOwnerDomains'
  | 'cancelIntent'
  | 'withdrawCancelIntent'
  | 'recordRecovery'
  | 'recoverAgain'
  | 'recoverUnowned'
  | 'listUnfinished'
  | 'finishFailed'
  | 'errorReferenceOf'
  | 'releaseDomain'
> & {
  ready(): Promise<unknown>;
} & Partial<
    Pick<
      OperationService,
      'finishFailed' | 'errorReferenceOf' | 'releaseDomain'
    >
  >;

export interface OperationOwnerDomain {
  readonly domain: string;
  readonly kinds: readonly string[];
  readonly restartClass: OperationRestartClass;
}

export class OperationService {
  private readonly domains = new Map<string, OperationDomain>();
  private readonly ownerDomains = new Map<string, OperationOwnerDomain>();
  private readonly processReconciled = new Set<string>();
  private readonly listeners = new Set<OperationEventListener>();
  private readonly recoveries = new Map<Promise<void>, string>();
  private readonly cancelDeliveries = new Map<string, Promise<unknown>>();
  private readonly placements = new WeakMap<
    OperationLedger,
    Map<string, DelegationLeaseRecord>
  >();
  private opening: Promise<OperationLedger> | null = null;
  private ledger: OperationLedger | null = null;
  private readonly shutdown = new AbortController();
  private closed = false;
  private readonly clock: () => number;

  constructor(private readonly options: OperationServiceOptions) {
    this.clock = options.clock ?? Date.now;
  }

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
    const { ledger } = this;
    const { restartClass } = domain;
    const settled = ledger ? this.settleUnclaimed(ledger, domain) : [];
    for (const kind of domain.kinds) this.domains.set(kind, domain);
    for (const { events, awaiting } of settled) {
      for (const event of events) this.publish(event);
      if (ledger && awaiting && restartClass !== 'lost')
        this.startRecovery(ledger, awaiting, domain, restartClass);
    }
  }

  releaseDomain(domain: OperationDomain): void {
    for (const kind of domain.kinds)
      if (this.domains.get(kind) === domain) this.domains.delete(kind);
  }

  private settleUnclaimed(
    ledger: OperationLedger,
    domain: OperationDomain,
  ): { events: OperationLedgerEvent[]; awaiting: OperationRecord | null }[] {
    const unclaimed = ledger
      .listUnfinished(domain.kinds)
      .filter(
        ({ status, restart }) =>
          status === 'paused' && restart?.disposition === 'unclaimed',
      );
    if (unclaimed.length === 0) return [];
    return ledger.atomically(() =>
      unclaimed.map((operation) => {
        const events: OperationLedgerEvent[] = [];
        const hold = (event: OperationLedgerEvent | null): void => {
          if (event) events.push(event);
        };
        const awaiting = this.settleClaim(
          ledger,
          this.inheritCancellation(ledger, operation, hold),
          domain.restartClass,
          hold,
        );
        return { events, awaiting };
      }),
    );
  }

  ready(): Promise<OperationLedger> {
    if (this.closed) return Promise.reject(closedError());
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

  async runAsOwner(ownerRun: string): Promise<string> {
    const ledger = await this.ready();
    const claimId = ledger.runAsOwner(ownerRun);
    for (const operation of ledger.listInterrupted()) {
      if (this.processReconciled.has(operation.operationId)) continue;
      this.reconcileInterrupted(ledger, operation);
    }
    return claimId;
  }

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

  async cancelIntent(
    operationId: string,
    request: OperationCancelRequest & { expectedRevision?: number },
  ): Promise<{
    operation: OperationRecord;
    outcome: 'recorded' | 'already-terminal';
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
      created: !terminal && requested.event !== null,
    };
  }

  async withdrawCancelIntent(operationId: string): Promise<OperationChange> {
    const change = (await this.ready()).withdrawCancel(operationId);
    this.publish(change.event);
    return change;
  }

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

  async whenReconciled(): Promise<void> {
    await this.ready();
    while (this.recoveries.size > 0)
      await Promise.allSettled(Array.from(this.recoveries.keys()));
  }

  async recoverAgain(operationId: string): Promise<void> {
    const ledger = await this.ready();
    await Promise.all(this.openRecoveries(operationId));
    if (!ledger.isOpen || this.openRecoveries(operationId).length > 0) return;
    const operation = ledger.get(operationId);
    const domain = operation && this.domains.get(operation.kind);
    if (!operation || !domain || domain.restartClass === 'lost') return;
    if (
      operation.status !== 'paused' ||
      operation.restart?.disposition !== AWAITING[domain.restartClass]
    )
      return;
    this.startRecovery(ledger, operation, domain, domain.restartClass);
  }

  async recoverUnowned(
    operationId: string,
    unowned: () => Promise<boolean>,
  ): Promise<boolean> {
    const ledger = await this.ready();
    await Promise.all(this.openRecoveries(operationId));
    if (!(await unowned())) return false;
    const operation = ledger.isOpen ? ledger.get(operationId) : null;
    const domain = operation && this.domains.get(operation.kind);
    if (!operation || !domain || isTerminalOperationStatus(operation.status))
      return true;
    if (operation.status === 'paused' && !operation.cancellation)
      await this.recoverAgain(operationId);
    else this.reconcileClaimed(ledger, operation, domain);
    await Promise.all(this.openRecoveries(operationId));
    return true;
  }

  private openRecoveries(operationId: string): Promise<void>[] {
    return Array.from(this.recoveries)
      .filter(([, id]) => id === operationId)
      .map(([recovery]) => recovery);
  }

  subscribe(listener: OperationEventListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  async admit(
    request: OperationAcceptRequest,
    options: {
      beforeCommit?: () => void;
    } = {},
  ): Promise<OperationAcceptResult> {
    const ledger = await this.ready();
    options.beforeCommit?.();
    const result = ledger.accept(request);
    if (result.status === 'accepted') this.publish(result.event);
    return result;
  }

  async admitInitiatedRuns(
    batch: OperationAdmissionBatch,
    options: {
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

  async markDispatched(delegationId: string): Promise<DelegationChange> {
    const change = (await this.ready()).markDispatched(delegationId);
    this.publish(change.change.event);
    return change;
  }

  async markDelegation(
    delegationId: string,
    state: 'reconciling' | 'unreachable',
  ): Promise<DelegationRecord> {
    return (await this.ready()).markDelegation(delegationId, state);
  }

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

  async cancelQueuedPipeline(
    operationId: string,
    queueId: string,
    requestedBy = 'desktop-owner',
  ): Promise<boolean> {
    const ledger = await this.ready();
    const current = ledger.get(operationId);
    if (
      current?.kind !== CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND ||
      current.receipt.idempotencyKey !== queueId
    )
      return false;
    if (current.status === 'cancelled') return true;
    if (
      current.status === 'paused' &&
      ledger.statusBeforeRestart(operationId) === 'queued'
    )
      return this.cancelPausedPipeline(operationId, requestedBy);
    if (current.status !== 'queued') return false;
    const change = ledger.finish(operationId, { status: 'cancelled' });
    this.publish(change.event);
    return true;
  }

  private async cancelPausedPipeline(
    operationId: string,
    requestedBy: string,
  ): Promise<boolean> {
    try {
      const { operation } = await this.cancel(operationId, {
        requestedBy,
        reason: 'Queued workflow cancelled by user.',
      });
      return operation.status === 'cancelled';
    } catch (error) {
      if (
        error instanceof OperationLedgerRefusedError &&
        error.refusal === 'invalid-state'
      )
        return false;
      throw error;
    }
  }

  async get(operationId: string): Promise<OperationRecord | null> {
    return (await this.ready()).get(operationId);
  }

  async lookupReceipt(
    kind: string,
    receipt: OperationReceiptInput,
  ): Promise<OperationReceiptLookup> {
    return (await this.ready()).lookupReceipt(kind, receipt);
  }

  async statusBeforeRestart(
    operationId: string,
  ): Promise<OperationStatus | null> {
    return (await this.ready()).statusBeforeRestart(operationId);
  }

  async sourceHead(source: string, subject: string): Promise<string | null> {
    return (await this.ready()).sourceHead(source, subject);
  }

  async getDelegation(delegationId: string): Promise<DelegationRecord | null> {
    return (await this.ready()).getDelegation(delegationId);
  }

  async listDelegations(
    parentOperationId: string,
  ): Promise<DelegationRecord[]> {
    return (await this.ready()).listDelegations(parentOperationId);
  }

  async list(
    query: OperationListQuery,
  ): Promise<OperationListPage & { eventsHead: number }> {
    const ledger = await this.ready();
    const eventsHead = ledger.eventsHead();
    return { ...ledger.list(query), eventsHead };
  }

  async listUnfinished(
    query: OperationUnfinishedQuery,
  ): Promise<OperationUnfinishedPage & { eventsHead: number }> {
    const ledger = await this.ready();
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

  finishOrRecord(
    operationId: string,
    terminal: Parameters<OperationService['finish']>[1],
  ): Promise<OperationRecord | null> {
    return this.writeOrRecord('finish', () =>
      this.finish(operationId, terminal),
    );
  }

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
    let initiator = request.requestedBy;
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
      initiator =
        requested.operation.cancellation?.requestedBy ?? request.requestedBy;
      const recorded = { reason: request.reason, requestedBy: initiator };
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
    return {
      operation,
      outcome:
        isTerminalOperationStatus(operation.status) &&
        operation.status !== 'cancelled'
          ? 'already-terminal'
          : outcome,
    };
  }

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

  close(): void {
    this.closed = true;
    this.shutdown.abort();
    this.listeners.clear();
    this.ledger?.close();
    this.ledger = null;
  }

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
          } catch {}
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

  private inheritCancellation(
    ledger: OperationLedger,
    operation: OperationRecord,
    publish = this.publish.bind(this),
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
        publish(change.event);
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
    if (
      operation.status === 'paused' &&
      this.openRecoveries(operation.operationId).length
    )
      return;
    this.startRecovery(ledger, awaiting, domain, restartClass);
  }

  private startRecovery(
    ledger: OperationLedger,
    operation: OperationRecord,
    domain: OperationDomain,
    restartClass: Exclude<OperationRestartClass, 'lost'>,
  ): void {
    const recovery = this.recover(ledger, operation, domain, restartClass)
      .catch((error: unknown) => {
        if (error instanceof OperationRecoveryUnavailableError) return;
        this.options.onError?.(error, 'recover');
      })
      .finally(() => {
        this.recoveries.delete(recovery);
      });
    this.recoveries.set(recovery, operation.operationId);
  }

  private settleClaim(
    ledger: OperationLedger,
    operation: OperationRecord,
    restartClass: OperationRestartClass,
    publish = this.publish.bind(this),
  ): OperationRecord | null {
    if (
      restartClass === 'lost' ||
      (operation.cancellation && restartClass === 'resumable')
    ) {
      publish(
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
    publish(change.event);
    return change.operation;
  }

  private async recover(
    ledger: OperationLedger,
    operation: OperationRecord,
    domain: OperationDomain,
    restartClass: Exclude<OperationRestartClass, 'lost'>,
  ): Promise<void> {
    if (!domain.recover) return;
    const result = await domain.recover(operation, this.shutdown.signal);
    if (!ledger.isOpen) return;
    const current = ledger.get(operation.operationId);
    if (
      current?.status !== 'paused' ||
      current.restart?.disposition !== AWAITING[restartClass]
    )
      return;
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
