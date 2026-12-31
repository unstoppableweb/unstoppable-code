import { createHash } from 'node:crypto';

import {
  CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND,
  CORE_INITIATED_WORK_RUN_KIND,
  initiatedWorkGateErrorCode,
  isTerminalOperationStatus,
  parseInitiatedWorkRunRecord,
  type CanopyErrorPayload,
  type CanopyWorkspaceScope,
  type HookRunCause,
  type InitiatedWorkArtifact,
  type InitiatedWorkGate,
  type InitiatedWorkGateDecision,
  type InitiatedWorkGateOutcome,
  type InitiatedWorkRunRecord,
  type InitiatedWorkRunResult,
  type OperationOrigin,
  type OperationOriginKind,
  type OperationOwner,
  type OperationRecord,
  type OperationTerminalStatus,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';

import { OperationLedgerRefusedError } from '../operations/ledger/errors';
import type { OperationAcceptRequest } from '../operations/ledger/ledger';
import {
  OperationRecoveryUnavailableError,
  type OperationCancelRequest,
  type OperationRecovery,
  type OperationServicePort,
} from '../operations/service';
import { worktreeSavedReferences } from '../w5/worktree-storage-keys';
import { recordHookRunCause, type CausedHookRun } from './hook-run-cause';

export const INITIATED_WORK_DOMAIN = 'core.initiatedWork';
export const DAEMON_HOOK_STARTS_DOMAIN = 'core.initiatedWork.daemonHooks';

export class InitiatedWorkInvariantError extends Error {
  readonly code = 'admission-outcome-count';

  constructor(
    readonly expected: number,
    readonly received: number,
  ) {
    super(
      `The operation ledger answered ${received} admissions for ${expected} runs.`,
    );
    this.name = 'InitiatedWorkInvariantError';
  }
}

export type InitiatedWorkSkipCode = 'core.initiatedWork.gate.pauseUnknown';

export type InitiatedWorkGateVerdict =
  | { decision: 'passed' }
  | { decision: 'skipped'; message: string; code?: InitiatedWorkSkipCode }
  | {
      decision: 'refused';
      failure: CanopyErrorPayload;
      cause?: unknown;
    };

export interface InitiatedWorkGateCheck {
  readonly gate: InitiatedWorkGate;
  check(): InitiatedWorkGateVerdict;
}

export interface InitiatedWorkRunControl {
  readonly operationId: string;
  readonly signal: AbortSignal;
  recordGate(
    gate: InitiatedWorkGate,
    decision: InitiatedWorkGateDecision,
    details?: { message?: string; actionIndex?: number },
  ): void;
  recordArtifact(artifact: InitiatedWorkArtifact): void;
}

export interface InitiatedWorkExecuteControl extends InitiatedWorkRunControl {
  begin(): Promise<void>;
}

export interface InitiatedWorkExecution<T> {
  value: T;
  result: InitiatedWorkRunResult;
}

export interface InitiatedWorkRequest<T> {
  origin: OperationOrigin;
  owner: OperationOwner;
  scope: CanopyWorkspaceScope;
  targetKey: string;
  gates: readonly InitiatedWorkGateCheck[];
  cause?: HookRunCause;
  client?: InitiatedWorkClientPresence;
  onQueued?(): void;
  beginsItself?: boolean;
  execute(
    control: InitiatedWorkExecuteControl,
  ): Promise<InitiatedWorkExecution<T>>;
}

export interface InitiatedWorkClientPresence {
  attached(): boolean;
  whenAttached(signal: AbortSignal): Promise<void>;
}

export interface InitiatedWorkAdmission {
  cause?: HookRunCause;
  origin: OperationOrigin;
  owner: OperationOwner;
  scope: CanopyWorkspaceScope;
  targetKey: string;
  stopped?: {
    gate: InitiatedWorkGate;
    verdict: Exclude<InitiatedWorkGateVerdict, { decision: 'passed' }>;
  };
}

export type InitiatedWorkAcceptance =
  | { status: 'accepted'; operationId: string }
  | { status: 'duplicate'; operation: OperationRecord }
  | { status: 'stopped'; operationId: string; code?: InitiatedWorkSkipCode }
  | { status: 'keyReused' };

export type InitiatedWorkResumption<T> =
  | {
      status: 'resume';
      request: Pick<
        InitiatedWorkRequest<T>,
        'gates' | 'client' | 'onQueued' | 'beginsItself' | 'execute'
      >;
    }
  | { status: 'invalidated'; message: string };

export interface InitiatedWorkResumer<T = unknown> {
  targetKey(operation: OperationRecord): string;
  resume(
    operation: OperationRecord,
    signal: AbortSignal,
  ): Promise<InitiatedWorkResumption<T>>;
  reconcile(operation: OperationRecord): Promise<OperationRecovery>;
}

export type InitiatedWorkSubmission<T> =
  | {
      disposition: 'ran';
      operationId: string;
      value: T;
      cancelled: boolean;
    }
  | { disposition: 'cancelled'; operationId: string | null }
  | {
      disposition: 'skipped';
      operationId: string;
      gate: InitiatedWorkGate;
      message: string;
      code?: InitiatedWorkSkipCode;
    }
  | {
      disposition: 'refused';
      operationId: string | null;
      gate: InitiatedWorkGate;
      failure: CanopyErrorPayload;
      cause: unknown;
    }
  | { disposition: 'duplicate'; operation: OperationRecord }
  | { disposition: 'held'; operationId: string };

export interface LiveInitiatedWorkRun {
  readonly operationId: string | null;
  readonly origin: OperationOrigin;
  readonly scope: CanopyWorkspaceScope;
  readonly targetKey: string;
  readonly started: boolean;
}

type Admission =
  | { status: 'accepted'; operationId: string }
  | { status: 'duplicate'; operation: OperationRecord }
  | { status: 'keyReused' };

interface LiveRun extends LiveInitiatedWorkRun {
  operationId: string | null;
  started: boolean;
  readonly controller: AbortController;
  cancelRequest: OperationCancelRequest | null;
}

export type InitiatedWorkRecoverableOrigin =
  | OperationOriginKind
  | { readonly kind: OperationOriginKind; readonly sourceId: string };

type RecoveryKey = string;

function recoveryKeyOf(origin: InitiatedWorkRecoverableOrigin): RecoveryKey {
  return typeof origin === 'string'
    ? origin
    : `${origin.kind}\0${origin.sourceId}`;
}

function describeRecoveryKey(key: RecoveryKey): string {
  return key.replace('\0', ' source ');
}

const RUN_FAILED: CanopyErrorPayload = {
  kind: 'internal',
  code: 'core.initiatedWork.run.failed',
  message: 'This run stopped unexpectedly before it could finish.',
  retry: { kind: 'never' },
};

function invalidatedError(message: string): CanopyErrorPayload {
  return {
    kind: 'failed_precondition',
    code: 'core.initiatedWork.run.invalidated',
    message: message.slice(0, 4_096),
    retry: { kind: 'never' },
  };
}

const KEY_REUSED: CanopyErrorPayload = {
  kind: 'conflict',
  code: initiatedWorkGateErrorCode('dedup'),
  message: 'This occurrence was already submitted with other parameters.',
  retry: { kind: 'never' },
};

function fingerprintOf(
  request: Pick<
    InitiatedWorkRequest<unknown>,
    'origin' | 'scope' | 'targetKey'
  >,
): string {
  return createHash('sha256')
    .update(
      stableStringify({
        origin: request.origin,
        scope: request.scope,
        targetKey: request.targetKey,
      }),
    )
    .digest('hex');
}

type SavedReferenceAliasRequest = Pick<
  InitiatedWorkRequest<unknown>,
  'origin' | 'owner' | 'scope' | 'targetKey'
>;

function isReadyAcceptRequest(
  request: OperationAcceptRequest | Promise<OperationAcceptRequest>,
): request is OperationAcceptRequest {
  return !(request instanceof Promise);
}

function targetKeyForSavedReference(
  targetKey: string,
  workspaceId: string,
  worktreeId: string,
  savedWorktreeId: string,
): string {
  const currentPrefix = `${workspaceId}\0${worktreeId}\0`;
  if (!targetKey.startsWith(currentPrefix)) return targetKey;
  return `${workspaceId}\0${savedWorktreeId}\0${targetKey.slice(currentPrefix.length)}`;
}

function errorPayloadFor(
  failure: CanopyErrorPayload,
  gate: InitiatedWorkGate,
  record: InitiatedWorkRunRecord,
): CanopyErrorPayload {
  return {
    ...failure,
    code: initiatedWorkGateErrorCode(gate),
    details: record,
  };
}

export class InitiatedWorkEngine {
  private readonly operations: OperationServicePort;
  private readonly kind: string;
  private readonly daemonOwned: boolean;
  private readonly clock: () => number;
  private readonly onError: (error: unknown, context: string) => void;
  private readonly recoverable: ReadonlySet<RecoveryKey>;
  private readonly live = new Set<LiveRun>();
  private readonly targetTails = new Map<string, Promise<void>>();
  private readonly resumers = new Map<RecoveryKey, InitiatedWorkResumer>();
  private readonly pendingRecoveries = new Map<
    RecoveryKey,
    PendingRecovery[]
  >();
  private stopping = false;
  private readonly accepted = new Map<string, AcceptedRun>();
  private readonly resumerWaits = new Map<
    RecoveryKey,
    { promise: Promise<void>; resolve: () => void }
  >();

  constructor(options: {
    operations: OperationServicePort;
    daemonOwned?: boolean;
    recoverableOrigins?: readonly InitiatedWorkRecoverableOrigin[];
    onError?: (error: unknown, context: string) => void;
    clock?: () => number;
  }) {
    this.operations = options.operations;
    this.daemonOwned = options.daemonOwned === true;
    this.kind = this.daemonOwned
      ? CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND
      : CORE_INITIATED_WORK_RUN_KIND;
    this.clock = options.clock ?? Date.now;
    this.onError = options.onError ?? ((): void => undefined);
    this.recoverable = new Set(
      (options.recoverableOrigins ?? []).map(recoveryKeyOf),
    );
    this.operations.registerDomain({
      domain: this.daemonOwned
        ? DAEMON_HOOK_STARTS_DOMAIN
        : INITIATED_WORK_DOMAIN,
      kinds: [this.kind],
      restartClass: 'resumable',
      ...(this.daemonOwned && { reconcileOnProcessStart: true }),
      cancel: (operation, request) => this.cancelLive(operation, request),
      recover: (operation) => this.recover(operation),
    });
  }

  registerResumer(
    kind: OperationOriginKind,
    resumer: InitiatedWorkResumer,
    options: { sourceId?: string } = {},
  ): void {
    const key = recoveryKeyOf(
      options.sourceId === undefined
        ? kind
        : { kind, sourceId: options.sourceId },
    );
    const named = describeRecoveryKey(key);
    if (!this.recoverable.has(key))
      throw new Error(`Initiated work of kind ${named} is not recoverable.`);
    if (this.resumers.has(key))
      throw new Error(`Initiated work of kind ${named} already has a resumer.`);
    this.resumers.set(key, resumer);
    const pending = this.pendingRecoveries.get(key) ?? [];
    this.pendingRecoveries.delete(key);
    for (const recovery of pending) this.resumeRecovered(resumer, recovery);
    this.resumerWaits.get(key)?.resolve();
  }

  private recoveryKeyFor(origin: OperationOrigin): RecoveryKey | null {
    const sourced = recoveryKeyOf({
      kind: origin.kind,
      sourceId: origin.sourceId,
    });
    if (this.recoverable.has(sourced)) return sourced;
    return this.recoverable.has(origin.kind) ? origin.kind : null;
  }

  stopStarting(): void {
    this.stopping = true;
  }

  submit<T>(
    request: InitiatedWorkRequest<T>,
  ): Promise<InitiatedWorkSubmission<T>> {
    const checked = this.checkGates(request.gates);
    if (checked.stopped)
      return this.recordStopped(
        request,
        checked.gates,
        checked.stopped.gate,
        checked.stopped.verdict,
      );
    const run = this.track(request, null);
    const admission = this.admit(request, run);
    admission.catch((): void => undefined);
    return this.afterRecoveryReserved(() =>
      this.enqueue(run, (queue) =>
        this.runQueued(request, run, checked.gates, { ...queue, admission }),
      ),
    );
  }

  async acceptOccurrence(input: {
    head?: { source: string; subject: string; value: string };
    runs: readonly InitiatedWorkAdmission[];
    beforeSubmit?: () => void;
  }): Promise<InitiatedWorkAcceptance[]> {
    const slots = input.runs.map((admission) =>
      admission.stopped ? null : this.reserveSlot(admission),
    );
    const release = (slot: AcceptedRun | null): void => {
      slot?.start(() => Promise.resolve());
    };
    let acceptances: InitiatedWorkAcceptance[];
    try {
      const pending = input.runs.map((admission) => {
        const stopped = admission.stopped;
        return this.acceptRequestWithSavedReferenceAliases(admission, {
          keyed: !stopped || stopped.verdict.decision === 'skipped',
        });
      });
      const requests = pending.every(isReadyAcceptRequest)
        ? pending
        : await Promise.all(pending.map((request) => Promise.resolve(request)));
      input.beforeSubmit?.();
      const outcomes = await this.operations.admitInitiatedRuns(
        {
          ...(input.head && { head: input.head }),
          runs: input.runs.map((admission, index) => {
            const stopped = admission.stopped;
            return {
              request: requests[index],
              ...(stopped && {
                finishAs: this.stoppedTerminal(
                  [],
                  stopped.gate,
                  stopped.verdict,
                ),
              }),
            };
          }),
        },
        input.beforeSubmit ? { beforeCommit: input.beforeSubmit } : {},
      );
      if (outcomes.length !== input.runs.length)
        throw new InitiatedWorkInvariantError(
          input.runs.length,
          outcomes.length,
        );
      acceptances = outcomes.map((outcome, index): InitiatedWorkAcceptance => {
        switch (outcome.status) {
          case 'accepted':
            return {
              status: 'accepted',
              operationId: outcome.operation.operationId,
            };
          case 'stopped': {
            const verdict = input.runs[index]?.stopped?.verdict;
            return {
              status: 'stopped',
              operationId: outcome.operation.operationId,
              ...(verdict?.decision === 'skipped' && verdict.code !== undefined
                ? { code: verdict.code }
                : {}),
            };
          }
          case 'duplicate':
            return { status: 'duplicate', operation: outcome.operation };
          case 'keyReused':
            return { status: 'keyReused' };
        }
      });
    } catch (error) {
      for (const slot of slots) release(slot);
      throw error;
    }
    acceptances.forEach((acceptance, index) => {
      const slot = slots[index];
      if (acceptance.status !== 'accepted') {
        release(slot);
        return;
      }
      if (!slot) return;
      slot.run.operationId = acceptance.operationId;
      this.accepted.set(acceptance.operationId, slot);
    });
    await Promise.all(
      acceptances.flatMap((acceptance, index) =>
        acceptance.status === 'accepted'
          ? [this.saveCause(acceptance.operationId, input.runs[index])]
          : [],
      ),
    );
    return acceptances;
  }

  async recordRunCause(
    operationId: string,
    cause: HookRunCause,
  ): Promise<void> {
    try {
      const run = await this.operations.get(operationId);
      if (run?.kind !== this.kind)
        throw new Error('The run this cause belongs to is not recorded.');
      await recordHookRunCause(this.operations, run, cause);
    } catch (error) {
      this.onError(error, 'record-cause');
    }
  }

  private async saveCause(
    operationId: string,
    request: Omit<CausedHookRun, 'operationId'> & { cause?: HookRunCause },
  ): Promise<void> {
    const { cause, origin, owner, scope } = request;
    if (!cause) return;
    try {
      await recordHookRunCause(
        this.operations,
        { operationId, origin, owner, scope },
        cause,
      );
    } catch (error) {
      this.onError(error, 'record-cause');
    }
  }

  runAccepted<T>(
    operationId: string,
    request: InitiatedWorkRequest<T>,
  ): Promise<InitiatedWorkSubmission<T>> {
    const reserved = this.takeAccepted(operationId);
    const run = reserved?.run ?? this.track(request, operationId);
    const release = (): void => {
      if (reserved) reserved.start(() => Promise.resolve());
      else this.live.delete(run);
    };
    if (run.controller.signal.aborted) {
      release();
      return this.finishCancelled(run, operationId).then(() => ({
        disposition: 'cancelled',
        operationId,
      }));
    }
    const gates: InitiatedWorkGateOutcome[] = [];
    if (request.origin.occurrenceKey !== undefined)
      gates.push(this.outcome('dedup', 'passed'));
    const checked = this.checkGates(request.gates, gates);
    if (checked.stopped) {
      release();
      return this.finishStopped(
        operationId,
        checked.gates,
        checked.stopped.gate,
        checked.stopped.verdict,
      );
    }
    const runIn = (queue: QueueSlot): Promise<InitiatedWorkSubmission<T>> =>
      this.runQueued(request, run, checked.gates, {
        ...queue,
        admission: Promise.resolve({ status: 'accepted', operationId }),
        recorded: true,
      });
    if (!reserved)
      return this.afterRecoveryReserved(() => this.enqueue(run, runIn));
    return new Promise<InitiatedWorkSubmission<T>>((resolve, reject) => {
      reserved.start(async (queue) => {
        try {
          resolve(await runIn(queue));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  private reserveSlot(admission: InitiatedWorkAdmission): AcceptedRun {
    const run = this.track(admission, null);
    let start: AcceptedRun['start'] = (): void => undefined;
    const body = new Promise<(queue: QueueSlot) => Promise<void>>((resolve) => {
      start = resolve;
    });
    void this.afterRecoveryReserved(() =>
      this.enqueue(run, (queue) => body.then((work) => work(queue))),
    );
    return { run, start };
  }

  private takeAccepted(operationId: string): AcceptedRun | undefined {
    const accepted = this.accepted.get(operationId);
    this.accepted.delete(operationId);
    return accepted;
  }

  private afterRecoveryReserved<R>(enqueue: () => Promise<R>): Promise<R> {
    if (this.recoverable.size === 0) return enqueue();
    return this.recoveryReserved().then(enqueue);
  }

  private recoveryReserved(): Promise<void> {
    if (this.recoverable.size === 0) return Promise.resolve();
    return this.operations
      .ready()
      .then(() =>
        Promise.all(
          Array.from(this.pendingRecoveries.keys(), (key) =>
            this.resumerRegistered(key),
          ),
        ),
      )
      .then(
        (): void => undefined,
        (): void => undefined,
      );
  }

  private resumerRegistered(key: RecoveryKey): Promise<void> {
    let waiting = this.resumerWaits.get(key);
    if (!waiting) {
      let resolve = (): void => undefined;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      waiting = { promise, resolve };
      this.resumerWaits.set(key, waiting);
    }
    return waiting.promise;
  }

  async waitForRun(operationId: string): Promise<{
    status: OperationTerminalStatus;
    record: InitiatedWorkRunRecord | null;
    result: InitiatedWorkRunResult | null;
  }> {
    const operation = await this.operations.waitForTerminal(operationId);
    const record = parseInitiatedWorkRunRecord(
      operation.outcome ?? operation.error?.details,
    );
    return {
      status:
        operation.status === 'completed' || operation.status === 'failed'
          ? operation.status
          : 'cancelled',
      record,
      result: record?.result ?? null,
    };
  }

  whenRecovered(): Promise<void> {
    return this.operations.whenReconciled();
  }

  async sourceHead(source: string, subject: string): Promise<string | null> {
    return this.operations.sourceHead(source, subject);
  }

  liveRuns(): LiveInitiatedWorkRun[] {
    return Array.from(this.live, (run) => ({
      operationId: run.operationId,
      origin: run.origin,
      scope: run.scope,
      targetKey: run.targetKey,
      started: run.started,
    }));
  }

  async cancelWhere(
    select: (run: LiveInitiatedWorkRun) => boolean,
    request: OperationCancelRequest,
  ): Promise<void> {
    const selected = Array.from(this.live).filter((run) => select(run));
    for (const run of selected) {
      run.cancelRequest ??= request;
      run.controller.abort();
    }
    await Promise.allSettled(
      selected.flatMap((run) =>
        run.operationId === null
          ? []
          : [this.operations.cancel(run.operationId, request)],
      ),
    );
  }

  private checkGates(
    checks: readonly InitiatedWorkGateCheck[],
    gates: InitiatedWorkGateOutcome[] = [],
  ): {
    gates: InitiatedWorkGateOutcome[];
    stopped?: {
      gate: InitiatedWorkGate;
      verdict: Exclude<InitiatedWorkGateVerdict, { decision: 'passed' }>;
    };
  } {
    for (const gate of checks) {
      const verdict = gate.check();
      if (verdict.decision !== 'passed')
        return { gates, stopped: { gate: gate.gate, verdict } };
      gates.push(this.outcome(gate.gate, 'passed'));
    }
    return { gates };
  }

  private track(
    request: Pick<
      InitiatedWorkRequest<unknown>,
      'origin' | 'scope' | 'targetKey'
    >,
    operationId: string | null,
  ): LiveRun {
    const run: LiveRun = {
      operationId,
      origin: request.origin,
      scope: request.scope,
      targetKey: request.targetKey,
      started: false,
      controller: new AbortController(),
      cancelRequest: null,
    };
    this.live.add(run);
    return run;
  }

  private enqueue<R>(
    run: LiveRun,
    body: (queue: {
      prior: Promise<void>;
      waited: boolean;
      aborted: Promise<void>;
    }) => Promise<R>,
  ): Promise<R> {
    const prior = this.targetTails.get(run.targetKey);
    const aborted = new Promise<void>((resolve) => {
      if (run.controller.signal.aborted) {
        resolve();
        return;
      }
      run.controller.signal.addEventListener('abort', () => resolve(), {
        once: true,
      });
    });
    const job = body({
      prior: prior ?? Promise.resolve(),
      waited: prior !== undefined,
      aborted,
    }).finally(() => {
      this.live.delete(run);
    });
    const tail = Promise.allSettled([prior, job]).then((): void => undefined);
    this.targetTails.set(run.targetKey, tail);
    void tail.then((): void => {
      if (this.targetTails.get(run.targetKey) === tail)
        this.targetTails.delete(run.targetKey);
    });
    return job;
  }

  private outcome(
    gate: InitiatedWorkGate,
    decision: InitiatedWorkGateDecision,
    details: { message?: string; actionIndex?: number } = {},
  ): InitiatedWorkGateOutcome {
    return {
      gate,
      decision,
      decidedAt: new Date(this.clock()).toISOString(),
      ...(details.message !== undefined && details.message.length > 0
        ? { message: details.message.slice(0, 4_096) }
        : {}),
      ...(details.actionIndex !== undefined
        ? { actionIndex: details.actionIndex }
        : {}),
    };
  }

  private acceptRequest(
    request: Pick<
      InitiatedWorkRequest<unknown>,
      'origin' | 'owner' | 'scope' | 'targetKey'
    >,
    options: { keyed: boolean },
  ): OperationAcceptRequest {
    const occurrence = request.origin.occurrenceKey;
    return {
      kind: this.kind,
      status: 'queued',
      origin: request.origin,
      owner: request.owner,
      scope: request.scope,
      ...(options.keyed && occurrence !== undefined
        ? {
            receipt: {
              caller: stableStringify({
                source: `${request.origin.kind}:${request.origin.sourceId}`,
                scope: request.scope,
              }),
              idempotencyKey: occurrence,
              fingerprint: fingerprintOf(request),
            },
          }
        : {}),
    };
  }

  private acceptRequestWithSavedReferenceAliases(
    request: SavedReferenceAliasRequest,
    options: { keyed: boolean },
  ): OperationAcceptRequest | Promise<OperationAcceptRequest> {
    const operationRequest = this.acceptRequest(request, options);
    const receipt = operationRequest.receipt;
    const { workspaceId, worktreeId } = request.scope;
    if (
      receipt === undefined ||
      workspaceId === undefined ||
      worktreeId === undefined
    )
      return operationRequest;

    const savedReferences = worktreeSavedReferences(workspaceId, worktreeId);
    if (savedReferences.length < 2) return operationRequest;
    return this.acceptRequestWithSavedReceipt(request, options, {
      operationRequest,
      receipt,
      workspaceId,
      worktreeId,
      savedReferences,
    });
  }

  private async acceptRequestWithSavedReceipt(
    request: SavedReferenceAliasRequest,
    options: { keyed: boolean },
    {
      operationRequest,
      receipt,
      workspaceId,
      worktreeId,
      savedReferences,
    }: {
      operationRequest: OperationAcceptRequest;
      receipt: NonNullable<OperationAcceptRequest['receipt']>;
      workspaceId: string;
      worktreeId: string;
      savedReferences: readonly string[];
    },
  ): Promise<OperationAcceptRequest> {
    if (
      (await this.operations.lookupReceipt(operationRequest.kind, receipt))
        .status !== 'none'
    )
      return operationRequest;

    for (const savedWorktreeId of savedReferences.slice(1)) {
      const aliasRequest = this.acceptRequest(
        {
          ...request,
          scope: { ...request.scope, worktreeId: savedWorktreeId },
          targetKey: targetKeyForSavedReference(
            request.targetKey,
            workspaceId,
            worktreeId,
            savedWorktreeId,
          ),
        },
        options,
      );
      const aliasReceipt = aliasRequest.receipt;
      if (
        aliasReceipt !== undefined &&
        (
          await this.operations.lookupReceipt(
            operationRequest.kind,
            aliasReceipt,
          )
        ).status !== 'none'
      )
        return { ...operationRequest, receipt: aliasReceipt };
    }

    return operationRequest;
  }

  private stoppedTerminal(
    passed: readonly InitiatedWorkGateOutcome[],
    gate: InitiatedWorkGate,
    verdict: Exclude<InitiatedWorkGateVerdict, { decision: 'passed' }>,
  ):
    | { status: 'completed'; outcome: InitiatedWorkRunRecord }
    | { status: 'failed'; error: CanopyErrorPayload } {
    const message =
      verdict.decision === 'skipped'
        ? verdict.message
        : verdict.failure.message;
    const record: InitiatedWorkRunRecord = {
      disposition: verdict.decision,
      gates: [...passed, this.outcome(gate, verdict.decision, { message })],
      artifacts: [],
      result: null,
    };
    return verdict.decision === 'skipped'
      ? { status: 'completed', outcome: record }
      : {
          status: 'failed',
          error: errorPayloadFor(verdict.failure, gate, record),
        };
  }

  private stoppedSubmission<T>(
    operationId: string,
    gate: InitiatedWorkGate,
    verdict: Exclude<InitiatedWorkGateVerdict, { decision: 'passed' }>,
  ): InitiatedWorkSubmission<T> {
    return verdict.decision === 'skipped'
      ? {
          disposition: 'skipped',
          operationId,
          gate,
          message: verdict.message,
          ...(verdict.code !== undefined ? { code: verdict.code } : {}),
        }
      : {
          disposition: 'refused',
          operationId,
          gate,
          failure: verdict.failure,
          cause: verdict.cause ?? verdict.failure,
        };
  }

  private async recordStopped<T>(
    request: InitiatedWorkRequest<T>,
    passed: InitiatedWorkGateOutcome[],
    gate: InitiatedWorkGate,
    verdict: Exclude<InitiatedWorkGateVerdict, { decision: 'passed' }>,
  ): Promise<InitiatedWorkSubmission<T>> {
    const accept = this.acceptRequestWithSavedReferenceAliases(request, {
      keyed: verdict.decision === 'skipped',
    });
    const recorded = await this.operations.admitFinished(
      isReadyAcceptRequest(accept) ? accept : await accept,
      this.stoppedTerminal(passed, gate, verdict),
    );
    if (recorded.status !== 'accepted')
      return { disposition: 'duplicate', operation: recorded.operation };
    return this.stoppedSubmission(
      recorded.operation.operationId,
      gate,
      verdict,
    );
  }

  private async finishStopped<T>(
    operationId: string,
    passed: InitiatedWorkGateOutcome[],
    gate: InitiatedWorkGate,
    verdict: Exclude<InitiatedWorkGateVerdict, { decision: 'passed' }>,
  ): Promise<InitiatedWorkSubmission<T>> {
    await this.operations.finish(
      operationId,
      this.stoppedTerminal(passed, gate, verdict),
    );
    return this.stoppedSubmission(operationId, gate, verdict);
  }

  private async admit(
    request: InitiatedWorkRequest<unknown>,
    run: LiveRun,
  ): Promise<Admission> {
    try {
      const accept = this.acceptRequestWithSavedReferenceAliases(request, {
        keyed: true,
      });
      const admitted = await this.operations.admit(
        isReadyAcceptRequest(accept) ? accept : await accept,
      );
      if (admitted.status !== 'accepted')
        return { status: 'duplicate', operation: admitted.operation };
      run.operationId = admitted.operation.operationId;
      return { status: 'accepted', operationId: run.operationId };
    } catch (error) {
      if (
        error instanceof OperationLedgerRefusedError &&
        error.refusal === 'key-reused'
      )
        return { status: 'keyReused' };
      throw error;
    }
  }

  private async runQueued<T>(
    request: InitiatedWorkRequest<T>,
    run: LiveRun,
    gates: InitiatedWorkGateOutcome[],
    queue: {
      admission: Promise<Admission>;
      prior: Promise<void>;
      waited: boolean;
      aborted: Promise<void>;
      recorded?: boolean;
      released?: Promise<void>;
    },
  ): Promise<InitiatedWorkSubmission<T>> {
    const admitted = await queue.admission;
    if (admitted.status !== 'keyReused') request.onQueued?.();
    if (admitted.status === 'duplicate')
      return { disposition: 'duplicate', operation: admitted.operation };
    if (admitted.status === 'keyReused')
      return {
        disposition: 'refused',
        operationId: null,
        gate: 'dedup',
        failure: KEY_REUSED,
        cause: KEY_REUSED,
      };
    const { operationId } = admitted;
    if (request.origin.occurrenceKey !== undefined && !queue.recorded)
      gates.push(this.outcome('dedup', 'passed'));
    if (request.cause && !queue.recorded)
      await Promise.race([this.saveCause(operationId, request), queue.aborted]);

    await Promise.race([queue.prior, queue.aborted]);
    if (!run.controller.signal.aborted && queue.released)
      await Promise.race([queue.released, queue.aborted]);
    if (run.controller.signal.aborted) {
      await this.finishCancelled(run, operationId);
      return { disposition: 'cancelled', operationId };
    }
    if (this.stopping) return { disposition: 'held', operationId };
    gates.push(this.outcome('busyTarget', queue.waited ? 'waited' : 'passed'));
    if (request.client && !request.client.attached()) {
      await Promise.race([
        request.client.whenAttached(run.controller.signal),
        queue.aborted,
      ]);
      if (run.controller.signal.aborted) {
        gates.push(this.outcome('client', 'cancelled'));
        await this.finishCancelled(run, operationId);
        return { disposition: 'cancelled', operationId };
      }
      gates.push(this.outcome('client', 'waited'));
    }
    if (this.stopping) return { disposition: 'held', operationId };
    const begin = async (): Promise<void> => {
      run.controller.signal.throwIfAborted();
      if (run.started) return;
      if (this.stopping) throw new Error('No more runs are started.');
      run.started = true;
      await this.operations.transition(operationId, 'running');
    };
    if (!request.beginsItself) await begin();

    const artifacts: InitiatedWorkArtifact[] = [];
    const control: InitiatedWorkExecuteControl = {
      begin,
      operationId,
      signal: run.controller.signal,
      recordGate: (gate, decision, details) => {
        gates.push(this.outcome(gate, decision, details));
      },
      recordArtifact: (artifact) => {
        artifacts.push(artifact);
      },
    };
    let execution: InitiatedWorkExecution<T>;
    try {
      execution = await request.execute(control);
    } catch (error) {
      if (run.controller.signal.aborted) {
        await this.finishCancelled(run, operationId);
        return { disposition: 'cancelled', operationId };
      }
      if (this.stopping && !run.started)
        return { disposition: 'held', operationId };
      await this.operations
        .finish(operationId, {
          status: 'failed',
          error: {
            ...RUN_FAILED,
            details: { disposition: 'ran', gates, artifacts, result: null },
          },
        })
        .catch((recordError: unknown) => {
          this.onError(recordError, 'record-failed-run');
        });
      throw error;
    }
    if (run.controller.signal.aborted) {
      await this.finishCancelled(run, operationId);
      return {
        disposition: 'ran',
        operationId,
        value: execution.value,
        cancelled: true,
      };
    }
    if (this.stopping && !run.started)
      return { disposition: 'held', operationId };
    const record: InitiatedWorkRunRecord = {
      disposition: execution.result.status === 'stopped' ? 'skipped' : 'ran',
      gates,
      artifacts,
      result: execution.result,
    };
    await this.operations
      .finish(operationId, { status: 'completed', outcome: record })
      .catch((error: unknown) => {
        this.onError(error, 'record-run');
      });
    return {
      disposition: 'ran',
      operationId,
      value: execution.value,
      cancelled: false,
    };
  }

  private async finishCancelled(
    run: LiveRun,
    operationId: string,
  ): Promise<void> {
    const intent = run.cancelRequest;
    await this.operations
      .finishCancelled(
        operationId,
        intent
          ? {
              requestedAt: new Date(this.clock()).toISOString(),
              requestedBy: intent.requestedBy,
              reason: intent.reason,
            }
          : undefined,
      )
      .catch((error: unknown) => {
        this.onError(error, 'record-cancelled-run');
      });
  }

  private cancelLive(
    operation: OperationRecord,
    request: OperationCancelRequest,
  ): Promise<'cancelled' | 'requested'> {
    const run = Array.from(this.live).find(
      (candidate) => candidate.operationId === operation.operationId,
    );
    if (!run) {
      const key = this.recoveryKeyFor(operation.origin);
      const pending =
        key === null ? undefined : this.pendingRecoveries.get(key);
      const index =
        pending?.findIndex(
          (recovery) =>
            recovery.operation.operationId === operation.operationId,
        ) ?? -1;
      if (pending && index >= 0) {
        const [recovery] = pending.splice(index, 1);
        if (pending.length === 0 && key !== null)
          this.pendingRecoveries.delete(key);
        recovery.resolve({ status: 'cancelled' });
      }
      return Promise.resolve('cancelled');
    }
    run.cancelRequest ??= request;
    run.controller.abort();
    return Promise.resolve(run.started ? 'requested' : 'cancelled');
  }

  private recover(operation: OperationRecord): Promise<OperationRecovery> {
    if (this.daemonOwned)
      for (const run of this.live)
        if (run.operationId === operation.operationId)
          return Promise.resolve({
            status: run.started ? 'running' : 'queued',
          });
    const key = this.recoveryKeyFor(operation.origin);
    if (key === null) return Promise.resolve({ status: 'lost' });
    return new Promise<OperationRecovery>((resolve, reject) => {
      const recovery: PendingRecovery = { operation, resolve, reject };
      const resumer = this.resumers.get(key);
      if (resumer) {
        this.resumeRecovered(resumer, recovery);
        return;
      }
      const pending = this.pendingRecoveries.get(key) ?? [];
      pending.push(recovery);
      this.pendingRecoveries.set(key, pending);
    });
  }

  private resumeRecovered(
    resumer: InitiatedWorkResumer,
    { operation, resolve, reject }: PendingRecovery,
  ): void {
    const { operationId } = operation;
    let targetKey: string;
    try {
      targetKey = resumer.targetKey(operation);
    } catch (error) {
      this.onError(error, 'recover-target');
      resolve({ status: 'lost' });
      return;
    }
    const run = this.track(
      { origin: operation.origin, scope: operation.scope, targetKey },
      operationId,
    );
    let release = (): void => undefined;
    const released = new Promise<void>((resolveReleased) => {
      release = resolveReleased;
    });
    const resumption = (async (): Promise<
      | InitiatedWorkResumption<unknown>
      | { status: 'started' }
      | { status: 'ended' }
    > => {
      const current = await this.operations.get(operationId);
      const before = await this.operations.statusBeforeRestart(operationId);
      if (!current || isTerminalOperationStatus(current.status))
        return { status: 'ended' };
      if (before !== 'queued') return { status: 'started' };
      return resumer.resume(operation, run.controller.signal);
    })();
    void this.enqueue(run, async (queue) => {
      let resumed: Awaited<typeof resumption>;
      try {
        resumed = await resumption;
      } catch (error) {
        if (error instanceof OperationRecoveryUnavailableError) {
          reject(error);
          return;
        }
        this.onError(error, 'recover');
        resolve({ status: 'lost' });
        return;
      }
      if (resumed.status === 'ended') {
        resolve({ status: 'cancelled' });
        return;
      }
      if (resumed.status === 'started') {
        resolve(
          await resumer.reconcile(operation).catch((error: unknown) => {
            this.onError(error, 'reconcile');
            return { status: 'lost' as const };
          }),
        );
        return;
      }
      if (resumed.status === 'invalidated') {
        const record: InitiatedWorkRunRecord = {
          disposition: 'refused',
          gates: [],
          artifacts: [],
          result: null,
        };
        resolve({
          status: 'failed',
          error: { ...invalidatedError(resumed.message), details: record },
        });
        return;
      }
      const request: InitiatedWorkRequest<unknown> = {
        ...resumed.request,
        origin: operation.origin,
        owner: operation.owner,
        scope: operation.scope,
        targetKey,
      };
      const gates: InitiatedWorkGateOutcome[] = [];
      if (operation.origin.occurrenceKey !== undefined)
        gates.push(this.outcome('dedup', 'passed'));
      const checked = this.checkGates(request.gates, gates);
      if (checked.stopped) {
        const terminal = this.stoppedTerminal(
          checked.gates,
          checked.stopped.gate,
          checked.stopped.verdict,
        );
        resolve(terminal);
        return;
      }
      const unsubscribe = this.operations.subscribe((event) => {
        if (
          event.operation.operationId === operationId &&
          event.operation.status !== 'paused'
        )
          release();
      });
      resolve({ status: 'queued' });
      try {
        await this.runQueued(request, run, checked.gates, {
          ...queue,
          admission: Promise.resolve({ status: 'accepted', operationId }),
          recorded: true,
          released,
        });
      } catch (error) {
        this.onError(error, 'recovered-run');
      } finally {
        unsubscribe();
      }
    });
  }
}

interface QueueSlot {
  prior: Promise<void>;
  waited: boolean;
  aborted: Promise<void>;
}

interface AcceptedRun {
  run: LiveRun;
  start: (work: (queue: QueueSlot) => Promise<void>) => void;
}

interface PendingRecovery {
  operation: OperationRecord;
  resolve: (recovery: OperationRecovery) => void;
  reject: (error: OperationRecoveryUnavailableError) => void;
}
