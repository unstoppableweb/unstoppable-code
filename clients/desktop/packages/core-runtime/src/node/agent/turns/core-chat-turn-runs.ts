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
  /** In-process only: the router's persistence acknowledgement for this frame. */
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
      /** What a `question` wait asks, when its worker sent it (CAN-9909 S2). */
      question?: WorkerAgentTurnQuestion;
      /** What an `approval` wait asks to run (CAN-9909 S3-i). */
      approval?: WorkerAgentTurnApproval;
    },
  ): void;
  resolved(
    run: ChatTurnRunRef,
    wait: { waitId: string; resolution: WorkerAgentTurnWaitResolution },
  ): void;
  /** What the live turn takes now, on each change (CAN-9909 S1). */
  steering?(run: ChatTurnRunRef, capabilities: ChatSteeringCapabilities): void;
}
/** The approval a turn with a launch was admitted against. */
export interface CoreChatTurnApproval<Admitted> {
  /** The id the launch carries; the serving host reads the approval by it. */
  admissionId: string;
  /** The approval authority revision the caller resolved it at. */
  policyRevision: number;
  admitted: Admitted;
}
/**
 * A turn the worker serves from its launch (CAN-6995 S1b-2c): the core is
 * its one writer of the accepted marker, and its host-class members cross
 * as data the serving host parses.
 */
export interface CoreChatTurnServing {
  readonly hostMembers: unknown;
}
export interface CoreChatTurnBeginRequest<Admitted = never> {
  params: WorkerAgentTurnRunParams;
  origin: OperationOrigin;
  owner: OperationOwner;
  transcript: ChatTurnTranscriptPort;
  /** Required when params carry a launch. */
  approval?: CoreChatTurnApproval<Admitted>;
  /** Requires a launch, its approval and an accepted writer. */
  serving?: CoreChatTurnServing;
  /** A served run's accepted-marker writer, supplied by its dispatch. */
  acceptedWriter?: ChatTurnAcceptedWriter;
}
/**
 * Writes a served turn's accepted marker durably. The core calls it once per
 * run and counts the turn accepted only after it resolves.
 */
export type ChatTurnAcceptedWriter = (
  run: ChatTurnRunRef,
  providerId: string,
) => Promise<void>;
export const CORE_CHAT_TURN_SERVING_UNAVAILABLE =
  'core.chat.turnServingUnavailable';
/** The host's approval authority: its revision, and the admitted approvals. */
export interface CoreChatTurnApprovalAuthority<Admitted> {
  /** The revision of the approval policy that governs this chat. */
  currentRevision(scope: WorkerAgentTurnScope): number;
  readonly admitted: AdmittedTurnApprovals<Admitted>;
  /**
   * What a launch whose revision has moved gets: 'refuse' (the default) fails
   * the turn; 'dispatch-without' dispatches it without the launch or an
   * admitted approval, so the worker serves it as a turn with no launch.
   */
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
function turnServingUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_CHAT_TURN_SERVING_UNAVAILABLE,
    message: 'This chat turn cannot be served from its launch.',
    retry: { kind: 'never' },
  });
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
  /** Resolves once the parent operation is finished. Never rejects. */
  readonly settled: Promise<CoreChatTurnRunResult>;
  /**
   * A served run only: resolves to 'accepted' once the core has written its
   * accepted marker, or to the run's result if it settles first. Never
   * rejects.
   */
  readonly accepted?: Promise<
    'accepted' | CoreChatTurnRunResult | CoreChatTurnAcceptFailure
  >;
}

/** A served run's accepted marker could not be written. The provider has the prompt and the turn runs on. */
export interface CoreChatTurnAcceptFailure {
  readonly status: 'accept_failed';
  readonly error: unknown;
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
  /** The latest `steering` envelope (CAN-9909 S1). */
  steering?: ChatSteeringCapabilities;
  settled: boolean;
  /** A served run's marker writer; a staged run has none, so its host writes. */
  readonly writeMarker: ChatTurnAcceptedWriter | null;
  acceptedWritten: boolean;
  acceptedWriting: boolean;
  readonly providerId: string;
  readonly serving: CoreChatTurnServing | null;
  /** Settles a served run's `accepted`; the first call wins. */
  readonly accept: (
    outcome: 'accepted' | CoreChatTurnRunResult | CoreChatTurnAcceptFailure,
  ) => void;
}

/** An attached run's steer: the worker's answer, or its typed refusal. */
export type ChatTurnAttachedSteer = (
  params: WorkerAgentTurnSteerParams,
) => Promise<unknown>;

interface AttachedTurnRun {
  readonly steer: ChatTurnAttachedSteer;
  /**
   * One outcome per steer attempt while attached, as the worker keeps them:
   * other params under the same attempt are refused.
   */
  readonly sent: Map<
    string,
    {
      /** The params' sha256, never their text. */
      readonly params: string;
      readonly outcome: Promise<{ result: unknown }>;
      settled: boolean;
    }
  >;
  steering?: ChatSteeringCapabilities;
}

/**
 * Chat turns as core operations (CAN-4115). Each run is one
 * `core.chat.turn.run` whose `worker.agent.turn.run` child is dispatched
 * through `LocalWorkerExecution`. The worker reports the turn as a closed
 * provider-neutral envelope stream: the core checks its order, forwards each
 * transcript frame unparsed to the chat's transcript writer, tracks waits and
 * settles the run from the terminal envelope, never from a frame's payload.
 */
export class CoreChatTurnRuns<Admitted = never> {
  private readonly byKey = new Map<string, LiveTurnRun>();
  private readonly byRunId = new Map<string, LiveTurnRun>();
  private readonly byTurn = new Map<string, LiveTurnRun>();
  /** Begins awaiting admission, by key: their scope and turn key. */
  private readonly reserved = new Map<
    string,
    { readonly scope: WorkerAgentTurnScope; readonly turnKey: string }
  >();
  /** Runs started outside `begin`, attached for steering (CAN-9909). */
  private readonly attached = new Map<string, AttachedTurnRun>();
  private readonly waitObservers = new Set<ChatTurnWaitObserver>();
  private readonly admitting = new Set<Promise<void>>();
  private admissionClosed = false;

  constructor(
    private readonly options: {
      operations: OperationServicePort;
      localWorker: LocalWorkerExecution;
      /** Without it, a turn whose params carry a launch is refused. */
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

  /**
   * Refuses every later begin, waits for the begins already admitting, and
   * returns the runs still live: the set a quit records before it stops any.
   */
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
    if (
      request.serving &&
      (!params.launch || !request.approval || !request.acceptedWriter)
    )
      throw turnServingUnavailableError();
    let approval = this.checkApproval(request);
    const { signal } = runOptions;
    // A caller that already stopped gets no operation (CAN-9909 D04a).
    if (signal?.aborted) throw canopyCancelledError(CALLER_STOPPED);
    // Held until the run is live or its no-start settlement is durable.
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
      // Stopped during admission: no approval, live run or dispatch.
      if (signal?.aborted)
        return await this.notStarted(ref, request, runOptions);
      // Admission awaited: a rule saved meanwhile makes the approval stale.
      if (
        approval &&
        this.dispatchesStaleWithout(request) &&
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
      // The approval checks call back synchronously: the final boundary.
      if (signal?.aborted) {
        if (approval)
          this.options.approvals?.admitted.release(approval.admissionId);
        return await this.notStarted(ref, request, runOptions);
      }
      let accept: LiveTurnRun['accept'] = () => undefined;
      const accepted = request.serving
        ? new Promise<
            'accepted' | CoreChatTurnRunResult | CoreChatTurnAcceptFailure
          >((resolve) => {
            accept = resolve;
          })
        : undefined;
      const live: LiveTurnRun = {
        key,
        turnKey,
        ref,
        sink: (event, local) => this.emit(live, request, event, local),
        nextSequence: 0,
        terminalOutcome: null,
        openWaits: new Set(),
        settled: false,
        writeMarker: request.serving ? (request.acceptedWriter ?? null) : null,
        acceptedWritten: false,
        acceptedWriting: false,
        providerId: params.providerId,
        serving: request.serving ?? null,
        accept,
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
          live.accept(result);
          return result;
        });
      void settled.then(() => {
        if (this.byRunId.get(params.turnRunId) === live)
          this.byRunId.delete(params.turnRunId);
      });
      return { ref, settled, ...(accepted ? { accepted } : {}) };
    } finally {
      if (this.reserved.get(key) === reservation) this.reserved.delete(key);
    }
  }

  /**
   * Settles an admitted run its caller stopped before dispatch: the parent is
   * finished cancelled and no worker starts. Only a reread that finds it
   * cancelled reports so; an unconfirmed write propagates.
   */
  private async notStarted(
    ref: ChatTurnRunRef,
    request: CoreChatTurnBeginRequest<Admitted>,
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
    return { ref, settled, ...(request.serving ? { accepted: settled } : {}) };
  }

  /** A live served run's serving data; null when the run is unknown, settled or staged. */
  servingFor(turnRunId: string): CoreChatTurnServing | null {
    return this.byRunId.get(turnRunId)?.serving ?? null;
  }

  /** The worker side's sink for a live run; null when the run is unknown or settled. */
  sinkFor(turnRunId: string): TurnEventSink | null {
    return this.byRunId.get(turnRunId)?.sink ?? null;
  }

  /** The most recently begun live run of a chat turn, any namespace. */
  findLive(scope: WorkerAgentTurnScope, turnId: string): ChatTurnRunRef | null {
    const turnKey = [
      scope.workspaceId,
      scope.worktreeId,
      scope.chatId,
      turnId,
    ].join('\u0000');
    return this.byTurn.get(turnKey)?.ref ?? null;
  }

  /**
   * The distinct scopes with a live run of `chatId`, any turn: where a turn
   * cancel looks for the chat besides the search index (CAN-9199 S32a).
   */
  liveScopesForChat(chatId: string): WorkerAgentTurnScope[] {
    const scopes = new Map<string, WorkerAgentTurnScope>();
    for (const live of this.byKey.values()) {
      const { scope } = live.ref;
      if (live.settled || scope.chatId !== chatId) continue;
      scopes.set(`${scope.workspaceId}\u0000${scope.worktreeId}`, scope);
    }
    // A begin awaiting admission is a run about to start: it counts too.
    for (const { scope } of this.reserved.values()) {
      if (scope.chatId !== chatId) continue;
      scopes.set(`${scope.workspaceId}\u0000${scope.worktreeId}`, scope);
    }
    return [...scopes.values()];
  }

  /**
   * Whether a begin of this exact chat turn is awaiting ledger admission
   * (CAN-9199 S32a). It is not live yet, so `findLive` misses it, but it
   * registers as live with no await once admitted: a turn cancel fences on
   * both, or it could answer idle while the provider is about to start.
   */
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

  /**
   * One `worker.agent.turn.control` for a live run, recorded as a child of the
   * run's operation (CAN-9115). Null when the run is unknown or settled.
   */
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

  /**
   * Answers, decides or dismisses one open question or approval wait of a
   * live run (CAN-9909 S2, S3-i): a `worker.agent.turn.control{answerWait}` child of the run. Its
   * result is `{ kind: 'answerWait', outcome: 'settled' | 'not_open' }`.
   * Null when the run is unknown or settled.
   */
  answerWait(
    turnRunId: string,
    waitId: string,
    response: Extract<
      WorkerAgentTurnControlParams['control'],
      { kind: 'answerWait' }
    >['response'],
    idempotencyKey: string,
  ): Promise<LocalWorkerDispatchResult> | null {
    return this.control(
      turnRunId,
      { kind: 'answerWait', waitId, response },
      idempotencyKey,
    );
  }

  /**
   * A keyed `worker.agent.turn.steer` child of a live run, else null (CAN-9909
   * S1). An attached run has no operation: its steer goes to its own port
   * keyed by the attempt, as the worker keys a dispatched one, so one
   * attempt reaches the provider once whatever the key.
   */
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
    // Checked as a dispatched steer is: invalid params are neither kept nor sent.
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
    // Bounded as the worker's: the oldest settled outcomes go first, on
    // each add and each settle.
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

  /** A live run's latest `steering`: the provider and generation to steer at. */
  steeringOf(turnRunId: string): ChatSteeringCapabilities | undefined {
    const live = this.byRunId.get(turnRunId);
    if (!live) return this.attached.get(turnRunId)?.steering;
    return live.settled ? undefined : live.steering;
  }

  /**
   * CAN-9909: registers a run started outside `begin` (the daemon's chat
   * turn hand-off) for steering only. Its sink reads the run's `steering`
   * envelopes and drops every other frame; `steer` reaches the run through
   * `steer` here. Null when a run of this id is live or attached already.
   * The caller detaches once the run ends; nothing else removes it.
   */
  attach(
    turnRunId: string,
    steer: ChatTurnAttachedSteer,
  ): { readonly sink: TurnEventSink; detach(): void } | null {
    if (this.byRunId.has(turnRunId) || this.attached.has(turnRunId))
      return null;
    const entry: AttachedTurnRun = { steer, sent: new Map() };
    this.attached.set(turnRunId, entry);
    return {
      sink: (event) => {
        if (
          event.kind === 'steering' &&
          event.turnRunId === turnRunId &&
          this.attached.get(turnRunId) === entry
        ) {
          const { turnRunId: _run, sequence, kind, ...caps } = event;
          void [_run, sequence, kind];
          entry.steering = caps;
        }
        return Promise.resolve();
      },
      detach: (): void => {
        if (this.attached.get(turnRunId) === entry)
          this.attached.delete(turnRunId);
      },
    };
  }

  observeWaits(observer: ChatTurnWaitObserver): () => void {
    this.waitObservers.add(observer);
    return (): void => {
      this.waitObservers.delete(observer);
    };
  }

  /** A served run is never dispatched without its launch. */
  private dispatchesStaleWithout(
    request: CoreChatTurnBeginRequest<Admitted>,
  ): boolean {
    return (
      !request.serving &&
      this.options.approvals?.onStaleLaunch === 'dispatch-without'
    );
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

  /**
   * A launch must name the approval it was admitted against, at the current
   * revision. Checked before the parent operation is admitted; a stale one is
   * refused, or with 'dispatch-without' dispatched without its launch.
   */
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
      if (this.dispatchesStaleWithout(request)) return null;
      throw approvalPolicyStaleError();
    }
    return approval;
  }

  /** Records the admission; the refusal when the revision moved or the id is taken. */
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
    // Checked before any await: callbacks run in call order, so the core
    // sees every event once and in order.
    if (
      event.turnRunId !== live.ref.turnRunId ||
      event.sequence !== live.nextSequence
    )
      return Promise.reject(new TurnEventOutOfOrderError());
    live.nextSequence += 1;
    switch (event.kind) {
      case 'transcript':
        // Late frames still reach the transcript writer after settlement.
        return request.transcript(event, local ?? {});
      case 'wait_opened':
        if (!live.settled && !live.openWaits.has(event.waitId)) {
          live.openWaits.add(event.waitId);
          this.notifyWaits((observer) =>
            observer.opened(live.ref, {
              waitId: event.waitId,
              waitKind: event.waitKind,
              ...(event.question && { question: event.question }),
              ...(event.approval && { approval: event.approval }),
            }),
          );
        }
        return Promise.resolve();
      case 'wait_resolved':
        if (!live.settled && live.openWaits.delete(event.waitId))
          this.notifyWaits((observer) =>
            observer.resolved(live.ref, {
              waitId: event.waitId,
              resolution: event.resolution,
            }),
          );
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
        return this.writeAccepted(live);
    }
  }

  /** The core writes a served run's accepted marker once; the host writes a staged run's. */
  private async writeAccepted(live: LiveTurnRun): Promise<void> {
    const writer = live.writeMarker;
    if (!writer || live.settled || live.acceptedWritten || live.acceptedWriting)
      return;
    live.acceptedWriting = true;
    try {
      await writer(live.ref, live.providerId);
    } catch (error) {
      live.acceptedWriting = false;
      this.options.onError?.(error, 'turn accepted marker');
      live.accept({ status: 'accept_failed', error });
      return;
    }
    live.acceptedWriting = false;
    live.acceptedWritten = true;
    live.accept('accepted');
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
    } catch {
      // Malformed typed-looking refusals still settle with the fixed payload.
    }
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
    for (const waitId of live.openWaits)
      this.notifyWaits((observer) =>
        observer.resolved(live.ref, { waitId, resolution: 'cancelled' }),
      );
    live.openWaits.clear();
    live.settled = true;
    if (this.byKey.get(live.key) === live) this.byKey.delete(live.key);
    if (this.byTurn.get(live.turnKey) !== live) return;
    // Another namespace of this turn may still be live: map the most
    // recently begun one.
    let newest: LiveTurnRun | undefined;
    for (const other of this.byKey.values())
      if (other.turnKey === live.turnKey) newest = other;
    if (newest) this.byTurn.set(live.turnKey, newest);
    else this.byTurn.delete(live.turnKey);
  }
}
