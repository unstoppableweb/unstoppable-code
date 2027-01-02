import {
  CanopyErrorPayloadSchema,
  WORKER_AGENT_TURN_FAILED_CODE,
  WORKER_AGENT_TURN_FAILED_MESSAGE,
  WorkerAgentTurnRunResultSchema,
  type CanopyErrorPayload,
  type OperationFailure,
  type OperationOrigin,
  type OperationOwner,
  type WorkerAgentTurnApproval,
  type WorkerAgentTurnControlParams,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnOutcome,
  type WorkerAgentTurnQuestion,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
  safeParseCanopySchema,
  WorkerAgentTurnSteerParamsSchema,
  type WorkerAgentTurnSteerParams,
  type WorkerAgentTurnWaitKind,
  type WorkerAgentTurnWaitResolution,
} from '@canopy/protocol/canopy-core';
import type { ChatSteeringCapabilities } from '@canopy/protocol/remote-control/shell/input-delivery';
import { stableStringify } from '@canopy/protocol/plans';
import { createHash } from 'node:crypto';

import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInvalidArgumentError,
} from '../../../runtime/errors';
import type { AdmittedTurnApprovals } from './admitted-turn-approvals';
import type {
  LocalWorkerDispatchResult,
  LocalWorkerExecution,
} from '../../operations/local-worker';
import type { OperationServicePort } from '../../operations/service';
import { MAX_KEYED_OUTCOMES } from '../../operations/keyed-outcomes';
import { helperIdempotencyKeyReusedError } from '../helpers';

export const CORE_CHAT_TURN_RUN_KIND = 'core.chat.turn.run';
export const WORKER_AGENT_TURN_RUN = 'worker.agent.turn.run';
export const WORKER_AGENT_TURN_CONTROL = 'worker.agent.turn.control';
export const WORKER_AGENT_TURN_STEER = 'worker.agent.turn.steer';

export interface TurnEventLocal {
  readonly markPersistenceSettled?: () => void;
}
export type TurnEventSink = (
  event: WorkerAgentTurnEvent,
  local?: TurnEventLocal,
) => Promise<void>;
export type ChatTurnTranscriptPort = (
  event: Extract<WorkerAgentTurnEvent, { kind: 'transcript' }>,
  local: TurnEventLocal,
) => Promise<void>;

export interface ChatTurnRunRef {
  readonly turnRunId: string;
  readonly operationId: string;
  readonly scope: WorkerAgentTurnScope;
  readonly turnId: string;
  readonly eventNamespace: string;
}
export interface ChatTurnWaitObserver {
  opened(
    run: ChatTurnRunRef,
    wait: {
      waitId: string;
      waitKind: WorkerAgentTurnWaitKind;
      question?: WorkerAgentTurnQuestion;
      approval?: WorkerAgentTurnApproval;
    },
  ): void;
  resolved(
    run: ChatTurnRunRef,
    wait: { waitId: string; resolution: WorkerAgentTurnWaitResolution },
  ): void;
  steering?(run: ChatTurnRunRef, capabilities: ChatSteeringCapabilities): void;
}
export interface CoreChatTurnApproval<Admitted> {
  admissionId: string;
  policyRevision: number;
  admitted: Admitted;
}
export interface CoreChatTurnBeginRequest<Admitted = never> {
  params: WorkerAgentTurnRunParams;
  origin: OperationOrigin;
  owner: OperationOwner;
  transcript: ChatTurnTranscriptPort;
  approval?: CoreChatTurnApproval<Admitted>;
}
export interface CoreChatTurnApprovalAuthority<Admitted> {
  currentRevision(scope: WorkerAgentTurnScope): number;
  readonly admitted: AdmittedTurnApprovals<Admitted>;
  readonly onStaleLaunch?: 'refuse' | 'dispatch-without';
}
export const CORE_CHAT_APPROVAL_POLICY_STALE = 'core.chat.approvalPolicyStale';
export const CORE_CHAT_APPROVAL_ADMISSION_MISMATCH =
  'core.chat.approvalAdmissionMismatch';

function approvalPolicyStaleError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_CHAT_APPROVAL_POLICY_STALE,
    message: 'The approval settings changed after this chat turn was admitted.',
    retry: { kind: 'never' },
  });
}
function withoutLaunch(
  params: WorkerAgentTurnRunParams,
): WorkerAgentTurnRunParams {
  const { launch, ...rest } = params;
  void launch;
  return rest;
}
function approvalAdmissionMismatchError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_CHAT_APPROVAL_ADMISSION_MISMATCH,
    message: "This chat turn's launch does not match its admitted approval.",
    retry: { kind: 'never' },
  });
}
export type CoreChatTurnRunResult =
  | { status: 'completed'; ref: ChatTurnRunRef; eventCount: number }
  | {
      status: 'failed';
      ref: ChatTurnRunRef;
      error: CanopyErrorPayload;
      eventCount: number | null;
    }
  | { status: 'cancelled'; ref: ChatTurnRunRef; eventCount: number | null };
export interface CoreChatTurnRun {
  readonly ref: ChatTurnRunRef;
  readonly settled: Promise<CoreChatTurnRunResult>;
}

export const CORE_CHAT_HOST_QUITTING = 'core.chat.hostQuitting';
const CALLER_STOPPED = 'The caller stopped this chat turn.';

function cancellationUnrecordedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'This chat turn was stopped, but its stop was not recorded.',
    retry: { kind: 'never' },
  });
}

function hostQuittingError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: CORE_CHAT_HOST_QUITTING,
    message: 'The app is quitting, so this chat turn was not started.',
    retry: { kind: 'never' },
  });
}

export class TurnEventOutOfOrderError extends Error {
  constructor() {
    super('A chat turn event arrived out of order.');
    this.name = 'TurnEventOutOfOrderError';
  }
}

const TURN_FAILED: CanopyErrorPayload = {
  kind: 'internal',
  code: WORKER_AGENT_TURN_FAILED_CODE,
  message: WORKER_AGENT_TURN_FAILED_MESSAGE,
  retry: { kind: 'never' },
};
const OUTCOME_UNKNOWN: CanopyErrorPayload = {
  kind: 'unavailable',
  code: 'core.delegation.outcomeUnknown',
  message: 'The local worker did not report how this chat turn ended.',
  retry: { kind: 'never' },
};
const NOT_DISPATCHED: CanopyErrorPayload = {
  kind: 'internal',
  message: 'This chat turn could not be dispatched.',
  retry: { kind: 'never' },
};

function isPlaneQualifiedCode(
  code: string,
): code is `core.${string}.${string}` | `worker.${string}.${string}` {
  return /^(core|worker)\.[^.]+\..+$/.test(code);
}

function toErrorPayload(failure: OperationFailure): CanopyErrorPayload {
  const { code, ...rest } = failure;
  return code !== undefined && isPlaneQualifiedCode(code)
    ? { ...rest, code }
    : rest;
}

interface LiveTurnRun {
  readonly key: string;
  readonly turnKey: string;
  readonly ref: ChatTurnRunRef;
  readonly sink: TurnEventSink;
  nextSequence: number;
  terminalOutcome: WorkerAgentTurnOutcome | null;
  readonly openWaits: Set<string>;
  steering?: ChatSteeringCapabilities;
  settled: boolean;
}

export type ChatTurnAttachedSteer = (
  params: WorkerAgentTurnSteerParams,
) => Promise<unknown>;

type AnswerWaitControl = Extract<
  WorkerAgentTurnControlParams['control'],
  { kind: 'answerWait' }
>;
type TurnWaitEvent = Extract<
  WorkerAgentTurnEvent,
  { kind: 'wait_opened' | 'wait_resolved' }
>;

export interface ChatTurnAttachedWaits {
  readonly ref: ChatTurnRunRef;
  readonly answer: (control: AnswerWaitControl) => Promise<unknown>;
}

export interface ChatTurnWaitAnswer {
  readonly operation: Pick<
    LocalWorkerDispatchResult['operation'],
    'status' | 'error'
  >;
  readonly result: unknown;
}

interface AttachedTurnRun {
  readonly steer: ChatTurnAttachedSteer;
  readonly waits?: ChatTurnAttachedWaits;
  readonly openWaits: Set<string>;
  readonly sent: Map<
    string,
    {
      readonly params: string;
      readonly outcome: Promise<{ result: unknown }>;
      settled: boolean;
    }
  >;
  steering?: ChatSteeringCapabilities;
}

export class CoreChatTurnRuns<Admitted = never> {
  private readonly byKey = new Map<string, LiveTurnRun>();
  private readonly byRunId = new Map<string, LiveTurnRun>();
  private readonly byTurn = new Map<string, LiveTurnRun>();
  private readonly reserved = new Map<
    string,
    { readonly scope: WorkerAgentTurnScope; readonly turnKey: string }
  >();
  private readonly attached = new Map<string, AttachedTurnRun>();
  private readonly waitObservers = new Set<ChatTurnWaitObserver>();
  private readonly admitting = new Set<Promise<void>>();
  private admissionClosed = false;

  constructor(
    private readonly options: {
      operations: OperationServicePort;
      localWorker: LocalWorkerExecution;
      approvals?: CoreChatTurnApprovalAuthority<Admitted>;
      onError?: (error: unknown, context: string) => void;
    },
  ) {
    options.operations.registerDomain({
      domain: 'core.chat.turn',
      kinds: [CORE_CHAT_TURN_RUN_KIND],
      restartClass: 'lost',
      cancel: () => Promise.resolve('requested'),
    });
  }

  async begin(
    request: CoreChatTurnBeginRequest<Admitted>,
    runOptions: { signal?: AbortSignal; cancelledBy?: string } = {},
  ): Promise<CoreChatTurnRun> {
    if (this.admissionClosed) throw hostQuittingError();
    let admitted: () => void = () => undefined;
    const admission = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    this.admitting.add(admission);
    try {
      return await this.open(request, runOptions);
    } finally {
      this.admitting.delete(admission);
      admitted();
    }
  }

  async closeAdmission(): Promise<readonly ChatTurnRunRef[]> {
    this.admissionClosed = true;
    await Promise.all(Array.from(this.admitting));
    return Array.from(this.byRunId.values())
      .filter((live) => !live.settled)
      .map((live) => live.ref);
  }

  private async open(
    request: CoreChatTurnBeginRequest<Admitted>,
    runOptions: { signal?: AbortSignal; cancelledBy?: string },
  ): Promise<CoreChatTurnRun> {
    const { operations } = this.options;
    const { params } = request;
    const { scope } = params;
    const turnKey = [
      scope.workspaceId,
      scope.worktreeId,
      scope.chatId,
      params.turnId,
    ].join('\u0000');
    const key = `${turnKey}\u0000${params.eventNamespace}`;
    if (this.byKey.has(key) || this.reserved.has(key))
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.turnRunActive',
        message: 'This chat turn is already running.',
        retry: { kind: 'never' },
      });
    let approval = this.checkApproval(request);
    const { signal } = runOptions;
    if (signal?.aborted) throw canopyCancelledError(CALLER_STOPPED);
    const reservation = { scope, turnKey };
    this.reserved.set(key, reservation);
    try {
      const { operation } = await operations.admit({
        kind: CORE_CHAT_TURN_RUN_KIND,
        status: 'running',
        origin: request.origin,
        owner: request.owner,
        scope: {
          workspaceId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
      });
      const parentOperationId = operation.operationId;
      const ref: ChatTurnRunRef = {
        turnRunId: params.turnRunId,
        operationId: parentOperationId,
        scope,
        turnId: params.turnId,
        eventNamespace: params.eventNamespace,
      };
      if (signal?.aborted) return await this.notStarted(ref, runOptions);
      if (
        approval &&
        this.dispatchesStaleWithout() &&
        this.isStale(approval, scope)
      )
        approval = null;
      const refusal = approval ? this.admitApproval(approval, params) : null;
      if (refusal) {
        await this.finish(parentOperationId, {
          status: 'failed',
          error: refusal.payload,
        });
        throw refusal;
      }
      if (signal?.aborted) {
        if (approval)
          this.options.approvals?.admitted.release(approval.admissionId);
        return await this.notStarted(ref, runOptions);
      }
      const live: LiveTurnRun = {
        key,
        turnKey,
        ref,
        sink: (event, local) => this.emit(live, request, event, local),
        nextSequence: 0,
        terminalOutcome: null,
        openWaits: new Set(),
        settled: false,
      };
      this.byKey.set(key, live);
      this.byRunId.set(params.turnRunId, live);
      this.byTurn.set(turnKey, live);

      const onAbort = (): void => {
        void operations
          .cancel(parentOperationId, {
            reason: CALLER_STOPPED,
            requestedBy: runOptions.cancelledBy ?? 'core',
          })
          .catch(() => undefined);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const settled = this.options.localWorker
        .dispatch({
          parentOperationId,
          operation: WORKER_AGENT_TURN_RUN,
          params: approval || !params.launch ? params : withoutLaunch(params),
          idempotencyKey: params.turnRunId,
        })
        .then(
          (dispatched) => this.settleDispatched(live, dispatched),
          (error: unknown) => this.settleRefused(live, error, signal),
        )
        .then((result) => {
          signal?.removeEventListener('abort', onAbort);
          if (approval)
            this.options.approvals?.admitted.release(approval.admissionId);
          this.release(live);
          return result;
        });
      void settled.then(() => {
        if (this.byRunId.get(params.turnRunId) === live)
          this.byRunId.delete(params.turnRunId);
      });
      return { ref, settled };
    } finally {
      if (this.reserved.get(key) === reservation) this.reserved.delete(key);
    }
  }

  private async notStarted(
    ref: ChatTurnRunRef,
    runOptions: { cancelledBy?: string },
  ): Promise<CoreChatTurnRun> {
    const { operations } = this.options;
    let failure: unknown = null;
    try {
      await operations.finishCancelled(ref.operationId, {
        requestedAt: new Date().toISOString(),
        requestedBy: runOptions.cancelledBy ?? 'core',
        reason: CALLER_STOPPED,
      });
    } catch (error) {
      failure = error;
    }
    if ((await operations.get(ref.operationId))?.status !== 'cancelled') {
      if (failure instanceof Error) throw failure;
      throw cancellationUnrecordedError();
    }
    const settled = Promise.resolve<CoreChatTurnRunResult>({
      status: 'cancelled',
      ref,
      eventCount: null,
    });
    return { ref, settled };
  }

  sinkFor(turnRunId: string): TurnEventSink | null {
    return this.byRunId.get(turnRunId)?.sink ?? null;
  }

  findLive(scope: WorkerAgentTurnScope, turnId: string): ChatTurnRunRef | null {
    const turnKey = [
      scope.workspaceId,
      scope.worktreeId,
      scope.chatId,
      turnId,
    ].join('\u0000');
    return this.byTurn.get(turnKey)?.ref ?? null;
  }

  liveScopesForChat(chatId: string): WorkerAgentTurnScope[] {
    const scopes = new Map<string, WorkerAgentTurnScope>();
    for (const live of this.byKey.values()) {
      const { scope } = live.ref;
      if (live.settled || scope.chatId !== chatId) continue;
      scopes.set(`${scope.workspaceId}\u0000${scope.worktreeId}`, scope);
    }
    for (const { scope } of this.reserved.values()) {
      if (scope.chatId !== chatId) continue;
      scopes.set(`${scope.workspaceId}\u0000${scope.worktreeId}`, scope);
    }
    return [...scopes.values()];
  }

  isAdmitting(scope: WorkerAgentTurnScope, turnId: string): boolean {
    const turnKey = [
      scope.workspaceId,
      scope.worktreeId,
      scope.chatId,
      turnId,
    ].join('\u0000');
    for (const reservation of this.reserved.values())
      if (reservation.turnKey === turnKey) return true;
    return false;
  }

  control(
    turnRunId: string,
    control: WorkerAgentTurnControlParams['control'],
    idempotencyKey: string,
  ): Promise<LocalWorkerDispatchResult> | null {
    const live = this.byRunId.get(turnRunId);
    if (!live || live.settled) return null;
    return this.options.localWorker.dispatch({
      parentOperationId: live.ref.operationId,
      operation: WORKER_AGENT_TURN_CONTROL,
      params: { turnRunId, control },
      idempotencyKey,
    });
  }

  answerWait(
    turnRunId: string,
    waitId: string,
    response: AnswerWaitControl['response'],
    idempotencyKey: string,
  ): Promise<ChatTurnWaitAnswer> | null {
    const control: AnswerWaitControl = {
      kind: 'answerWait',
      waitId,
      response,
    };
    const attached = this.byRunId.has(turnRunId)
      ? undefined
      : this.attached.get(turnRunId);
    if (attached?.waits) return this.answerAttached(attached.waits, control);
    return this.control(turnRunId, control, idempotencyKey);
  }

  private async answerAttached(
    waits: ChatTurnAttachedWaits,
    control: AnswerWaitControl,
  ): Promise<ChatTurnWaitAnswer> {
    try {
      const result = await waits.answer(control);
      return { operation: { status: 'completed', error: null }, result };
    } catch (error) {
      if (!(error instanceof CanopyOperationError)) throw error;
      return {
        operation: { status: 'failed', error: error.payload },
        result: undefined,
      };
    }
  }

  steer(
    turnRunId: string,
    steer: Omit<WorkerAgentTurnSteerParams, 'turnRunId'>,
    idempotencyKey: string,
  ): Promise<Pick<LocalWorkerDispatchResult, 'result'>> | null {
    const live = this.byRunId.get(turnRunId);
    if (!live || live.settled) {
      const attached = live ? undefined : this.attached.get(turnRunId);
      if (!attached) return null;
      return this.steerAttached(attached, { ...steer, turnRunId });
    }
    return this.options.localWorker.dispatch({
      parentOperationId: live.ref.operationId,
      operation: WORKER_AGENT_TURN_STEER,
      params: { ...steer, turnRunId },
      idempotencyKey,
    });
  }

  private steerAttached(
    attached: AttachedTurnRun,
    params: WorkerAgentTurnSteerParams,
  ): Promise<{ result: unknown }> {
    const parsed = safeParseCanopySchema(
      WorkerAgentTurnSteerParamsSchema,
      params,
    );
    if (!parsed.success)
      return Promise.reject(
        canopyInvalidArgumentError('Invalid operation parameters.'),
      );
    const fingerprint = createHash('sha256')
      .update(stableStringify(parsed.data) ?? 'null')
      .digest('hex');
    const { attemptId } = parsed.data;
    const sent = attached.sent.get(attemptId);
    if (sent)
      return sent.params === fingerprint
        ? sent.outcome
        : Promise.reject(helperIdempotencyKeyReusedError());
    const outcome = attached.steer(parsed.data).then((result) => ({ result }));
    const entry = { params: fingerprint, outcome, settled: false };
    attached.sent.set(attemptId, entry);
    const trim = (): void => {
      for (const [id, kept] of attached.sent) {
        if (attached.sent.size <= MAX_KEYED_OUTCOMES) return;
        if (kept.settled) attached.sent.delete(id);
      }
    };
    const settle = (): void => {
      entry.settled = true;
      trim();
    };
    outcome.then(settle, settle);
    trim();
    return outcome;
  }

  steeringOf(turnRunId: string): ChatSteeringCapabilities | undefined {
    const live = this.byRunId.get(turnRunId);
    if (!live) return this.attached.get(turnRunId)?.steering;
    return live.settled ? undefined : live.steering;
  }

  attach(
    turnRunId: string,
    steer: ChatTurnAttachedSteer,
    waits?: ChatTurnAttachedWaits,
  ): { readonly sink: TurnEventSink; detach(): void } | null {
    if (this.byRunId.has(turnRunId) || this.attached.has(turnRunId))
      return null;
    const entry: AttachedTurnRun = {
      steer,
      sent: new Map(),
      openWaits: new Set(),
      ...(waits && { waits }),
    };
    this.attached.set(turnRunId, entry);
    return {
      sink: (event) => {
        if (
          event.turnRunId !== turnRunId ||
          this.attached.get(turnRunId) !== entry
        )
          return Promise.resolve();
        if (event.kind === 'steering') {
          const { turnRunId: _run, sequence, kind, ...caps } = event;
          void [_run, sequence, kind];
          entry.steering = caps;
        } else if (
          waits &&
          (event.kind === 'wait_opened' || event.kind === 'wait_resolved')
        )
          this.announceWait(waits.ref, entry.openWaits, event);
        return Promise.resolve();
      },
      detach: (): void => {
        if (this.attached.get(turnRunId) !== entry) return;
        this.attached.delete(turnRunId);
        if (waits) this.cancelWaits(waits.ref, entry.openWaits);
      },
    };
  }

  observeWaits(observer: ChatTurnWaitObserver): () => void {
    this.waitObservers.add(observer);
    return (): void => {
      this.waitObservers.delete(observer);
    };
  }

  private dispatchesStaleWithout(): boolean {
    return this.options.approvals?.onStaleLaunch === 'dispatch-without';
  }

  private isStale(
    approval: CoreChatTurnApproval<Admitted>,
    scope: WorkerAgentTurnScope,
  ): boolean {
    const authority = this.options.approvals;
    return (
      !authority || authority.currentRevision(scope) !== approval.policyRevision
    );
  }

  private checkApproval(
    request: CoreChatTurnBeginRequest<Admitted>,
  ): CoreChatTurnApproval<Admitted> | null {
    const { approval } = request;
    const launched = request.params.launch?.approval;
    if (!approval && !launched) return null;
    if (
      !approval ||
      !launched ||
      !this.options.approvals ||
      launched.admissionId !== approval.admissionId ||
      launched.policyRevision !== approval.policyRevision
    )
      throw approvalAdmissionMismatchError();
    if (this.isStale(approval, request.params.scope)) {
      if (this.dispatchesStaleWithout()) return null;
      throw approvalPolicyStaleError();
    }
    return approval;
  }

  private admitApproval(
    approval: CoreChatTurnApproval<Admitted>,
    params: WorkerAgentTurnRunParams,
  ): CanopyOperationError | null {
    const authority = this.options.approvals;
    if (!authority || this.isStale(approval, params.scope))
      return approvalPolicyStaleError();
    return authority.admitted.add(
      approval.admissionId,
      { turnRunId: params.turnRunId, scope: params.scope },
      approval.policyRevision,
      approval.admitted,
    )
      ? null
      : approvalAdmissionMismatchError();
  }

  private emit(
    live: LiveTurnRun,
    request: CoreChatTurnBeginRequest<Admitted>,
    event: WorkerAgentTurnEvent,
    local: TurnEventLocal | undefined,
  ): Promise<void> {
    if (
      event.turnRunId !== live.ref.turnRunId ||
      event.sequence !== live.nextSequence
    )
      return Promise.reject(new TurnEventOutOfOrderError());
    live.nextSequence += 1;
    switch (event.kind) {
      case 'transcript':
        return request.transcript(event, local ?? {});
      case 'wait_opened':
      case 'wait_resolved':
        if (!live.settled) this.announceWait(live.ref, live.openWaits, event);
        return Promise.resolve();
      case 'steering': {
        const { turnRunId, sequence, kind, ...caps } = event;
        void [turnRunId, sequence, kind];
        if (!live.settled) {
          live.steering = caps;
          this.notifyWaits((observer) => observer.steering?.(live.ref, caps));
        }
        return Promise.resolve();
      }
      case 'terminal':
        if (!live.settled && live.terminalOutcome === null)
          live.terminalOutcome = event.outcome;
        return Promise.resolve();
      case 'accepted':
        return Promise.resolve();
    }
  }

  private announceWait(
    ref: ChatTurnRunRef,
    openWaits: Set<string>,
    event: TurnWaitEvent,
  ): void {
    const { waitId } = event;
    if (event.kind === 'wait_resolved') {
      if (openWaits.delete(waitId))
        this.notifyWaits((observer) =>
          observer.resolved(ref, { waitId, resolution: event.resolution }),
        );
      return;
    }
    if (openWaits.has(waitId)) return;
    openWaits.add(waitId);
    this.notifyWaits((observer) =>
      observer.opened(ref, {
        waitId,
        waitKind: event.waitKind,
        ...(event.question && { question: event.question }),
        ...(event.approval && { approval: event.approval }),
      }),
    );
  }

  private cancelWaits(ref: ChatTurnRunRef, openWaits: Set<string>): void {
    for (const waitId of openWaits)
      this.notifyWaits((observer) =>
        observer.resolved(ref, { waitId, resolution: 'cancelled' }),
      );
    openWaits.clear();
  }

  private notifyWaits(call: (observer: ChatTurnWaitObserver) => void): void {
    for (const observer of this.waitObservers) {
      try {
        call(observer);
      } catch (error) {
        this.options.onError?.(error, 'turn wait observer');
      }
    }
  }

  private async settleDispatched(
    live: LiveTurnRun,
    dispatched: LocalWorkerDispatchResult,
  ): Promise<CoreChatTurnRunResult> {
    const parsed = WorkerAgentTurnRunResultSchema.safeParse(dispatched.result);
    const result = parsed.success ? parsed.data : null;
    const status =
      live.terminalOutcome ??
      result?.status ??
      (dispatched.operation.status === 'cancelled' ? 'cancelled' : 'failed');
    const eventCount = result?.eventCount ?? null;
    const { ref } = live;
    if (status === 'completed') {
      await this.finish(ref.operationId, {
        status: 'completed',
        ...(result ? { outcome: result } : {}),
      });
      return {
        status: 'completed',
        ref,
        eventCount: eventCount ?? live.nextSequence,
      };
    }
    if (status === 'cancelled') {
      await this.finish(ref.operationId, { status: 'cancelled' });
      return { status: 'cancelled', ref, eventCount };
    }
    const error =
      live.terminalOutcome === 'failed' || result?.status === 'failed'
        ? TURN_FAILED
        : dispatched.operation.error
          ? toErrorPayload(dispatched.operation.error)
          : OUTCOME_UNKNOWN;
    await this.finish(ref.operationId, { status: 'failed', error });
    return { status: 'failed', ref, error, eventCount };
  }

  private async settleRefused(
    live: LiveTurnRun,
    error: unknown,
    signal: AbortSignal | undefined,
  ): Promise<CoreChatTurnRunResult> {
    this.options.onError?.(error, 'chat turn dispatch');
    const { ref } = live;
    const current = await this.options.operations
      .get(ref.operationId)
      .catch(() => null);
    if (signal?.aborted || current?.cancellation) {
      await this.finish(ref.operationId, { status: 'cancelled' });
      return { status: 'cancelled', ref, eventCount: null };
    }
    let failure = NOT_DISPATCHED;
    try {
      if (error instanceof CanopyOperationError) {
        const parsed = CanopyErrorPayloadSchema.safeParse(error.payload);
        if (parsed.success) {
          failure = {
            kind: parsed.data.kind,
            ...(parsed.data.code === undefined
              ? {}
              : { code: parsed.data.code }),
            message: NOT_DISPATCHED.message,
            retry: { kind: 'never' },
          };
        }
      }
    } catch {}
    await this.finish(ref.operationId, { status: 'failed', error: failure });
    return { status: 'failed', ref, error: failure, eventCount: null };
  }

  private async finish(
    operationId: string,
    terminal: Parameters<OperationServicePort['finish']>[1],
  ): Promise<void> {
    try {
      await this.options.operations.finish(operationId, terminal);
    } catch (error) {
      this.options.onError?.(error, 'chat turn finish');
    }
  }

  private release(live: LiveTurnRun): void {
    this.cancelWaits(live.ref, live.openWaits);
    live.settled = true;
    if (this.byKey.get(live.key) === live) this.byKey.delete(live.key);
    if (this.byTurn.get(live.turnKey) !== live) return;
    let newest: LiveTurnRun | undefined;
    for (const other of this.byKey.values())
      if (other.turnKey === live.turnKey) newest = other;
    if (newest) this.byTurn.set(live.turnKey, newest);
    else this.byTurn.delete(live.turnKey);
  }
}
