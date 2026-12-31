import {
  CORE_REVIEW_INSTRUCTION_DEFINITIONS,
  REVIEW_ERROR_CODES,
  REVIEW_GRANTS,
  type CodeReviewRecord,
  type ReviewArmParams,
  type ReviewCommentReplyParams,
  type ReviewCommentUpsertParams,
  type ReviewScope,
  type ReviewStateFailure,
  type ReviewViewSetOpenParams,
  type ReviewViewSetOpenResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isValidId } from '../identifiers';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import {
  REVIEW_POLL_INTERVAL_MS,
  type ReviewGenerationResult,
} from './scheduler';

/*
 * `core.review.create`, `core.review.view.setOpen`, `core.review.arm`,
 * `core.review.comment.upsert` and `core.review.comment.reply` on core-daemon
 * (CAN-9910).
 *
 * The daemon owns keyed orchestration for manual refreshes, arming, comment
 * upserts, and comment replies, plus open-view consumer tracking and the
 * single 25-second poll clock. Electron main remains the single writer of
 * `code_review_state`, so the daemon dispatches review mutations and batched
 * poll ticks back to the launching desktop owner over the proven-peer owner
 * channel (`core:review`).
 */

/** Thrown when no execution harness is available for the configured review model. */
export class ReviewModelUnavailableError extends Error {
  public constructor(
    message = 'No execution harness is available for the configured review model.',
  ) {
    super(message);
    this.name = 'ReviewModelUnavailableError';
  }
}

/** Granted only to the launching desktop's proven peer, never windows or other peers. */
export const CORE_REVIEW_WRITE_CALLER_GRANTS = [REVIEW_GRANTS.write] as const;

export const DAEMON_REVIEW_MAX_OPEN_SCOPES = 128;
export const DAEMON_REVIEW_MAX_CONSUMERS_PER_SCOPE = 64;
const DAEMON_REVIEW_POLL_INTERVAL_MS = REVIEW_POLL_INTERVAL_MS;

export type DaemonReviewRefreshOutcome =
  | { readonly outcome: 'result'; readonly result: ReviewGenerationResult }
  | {
      readonly outcome: 'refused';
      readonly reason: 'DAMAGED_STATE';
      readonly stateFailure: ReviewStateFailure;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'MODEL_UNAVAILABLE' | 'STOPPED';
    }
  | { readonly outcome: 'failed' };

export type DaemonReviewCommentUpsertOutcome =
  | { readonly outcome: 'result'; readonly review: CodeReviewRecord }
  | {
      readonly outcome: 'refused';
      readonly reason: 'DAMAGED_STATE';
      readonly stateFailure: ReviewStateFailure;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'STOPPED' | 'INVALID_THREAD';
    }
  | { readonly outcome: 'failed' };

export type DaemonReviewCommentReplyOutcome =
  | { readonly outcome: 'result'; readonly review: CodeReviewRecord }
  | {
      readonly outcome: 'refused';
      readonly reason: 'DAMAGED_STATE';
      readonly stateFailure: ReviewStateFailure;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'STOPPED' | 'THREAD_NOT_FOUND';
    }
  | { readonly outcome: 'failed' };

const preDispatchErrors = new WeakSet<object>();

/**
 * Tags an error thrown before any owner refresh was dispatched, so
 * `KeyedOutcomes` forgets the entry and allows a same-key retry.
 */
export function markReviewPreDispatchError<E extends object>(error: E): E {
  preDispatchErrors.add(error);
  return error;
}

function isReviewPreDispatchError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && preDispatchErrors.has(error)
  );
}

export interface DaemonReviewControlClock<
  Timer = ReturnType<typeof setInterval>,
> {
  setInterval(run: () => void, ms: number): Timer;
  clearInterval(handle: Timer): void;
}

export interface DaemonReviewControlHost<
  Timer = ReturnType<typeof setInterval>,
> {
  refresh(
    scope: ReviewScope,
    signal: AbortSignal,
    deadlineAt?: string,
  ): Promise<DaemonReviewRefreshOutcome>;
  arm(
    scope: ReviewScope,
    signal: AbortSignal,
    deadlineAt?: string,
  ): Promise<DaemonReviewRefreshOutcome>;
  upsertComments(
    params: ReviewCommentUpsertParams,
    signal: AbortSignal,
    deadlineAt?: string,
  ): Promise<DaemonReviewCommentUpsertOutcome>;
  replyComment(
    params: ReviewCommentReplyParams,
    signal: AbortSignal,
    deadlineAt?: string,
  ): Promise<DaemonReviewCommentReplyOutcome>;
  /** Verifies that an owner capable of receiving poll ticks is connected. */
  assertPollReady?(): void;
  pollTick(scopes: readonly ReviewScope[], signal: AbortSignal): Promise<void>;
  /** Clears tracked open views when the desktop owner connection resets. */
  onOwnerReset?(listener: () => void): () => void;
  clock?: DaemonReviewControlClock<Timer>;
  pollIntervalMs?: number;
  onPollError?: (error: unknown) => void;
}

export interface CoreReviewControlModule {
  readonly module: RuntimeModule;
  dispose(): void;
  openScopeCount(): number;
}

function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

function invalidArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function damagedState(stateFailure: ReviewStateFailure): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: REVIEW_ERROR_CODES.DAMAGED_STATE,
    message: 'The stored code review cannot be written safely.',
    details: { reason: 'DAMAGED_STATE', stateFailure },
    retry: { kind: 'never' },
  });
}

function modelUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: REVIEW_ERROR_CODES.MODEL_UNAVAILABLE,
    message:
      'No execution harness is available for the configured review model.',
    details: { reason: 'MODEL_UNAVAILABLE' },
    retry: { kind: 'never' },
  });
}

function reviewStopped(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: REVIEW_ERROR_CODES.STOPPED,
    message: 'Code review state is being removed for this worktree.',
    details: { reason: 'STOPPED' },
    retry: { kind: 'never' },
  });
}

function threadNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: REVIEW_ERROR_CODES.THREAD_NOT_FOUND,
    message: 'Comment thread not found.',
    details: { reason: 'THREAD_NOT_FOUND' },
    retry: { kind: 'never' },
  });
}

function scopeKeyOf(scope: ReviewScope): string {
  return `${scope.projectId}/${scope.worktreeId}`;
}

const defaultClock: DaemonReviewControlClock = {
  setInterval: (run, ms) => {
    const handle = setInterval(run, ms);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle),
};

export function createCoreReviewControlModule<
  Timer = ReturnType<typeof setInterval>,
>(host: DaemonReviewControlHost<Timer>): CoreReviewControlModule {
  const customClock = host.clock;
  const pollIntervalMs = host.pollIntervalMs ?? DAEMON_REVIEW_POLL_INTERVAL_MS;
  // A repeat under the same caller and key replays the settled result without
  // re-running generation. Only failures proven to occur before any owner
  // refresh was dispatched are forgotten for same-key retry; once the owner
  // may have started work, the keyed outcome is retained through settlement.
  const forgetPreDispatch = (error: unknown): boolean =>
    isReviewPreDispatchError(error);
  const creates = new KeyedOutcomes<ReviewGenerationResult>({
    reusedError: keyReused,
    forget: forgetPreDispatch,
  });
  const arms = new KeyedOutcomes<ReviewGenerationResult>({
    reusedError: keyReused,
    forget: forgetPreDispatch,
  });
  const upserts = new KeyedOutcomes<{ review: CodeReviewRecord }>({
    reusedError: keyReused,
    forget: forgetPreDispatch,
  });
  const replies = new KeyedOutcomes<{ review: CodeReviewRecord }>({
    reusedError: keyReused,
    forget: forgetPreDispatch,
  });

  const openScopes = new Map<
    string,
    { scope: ReviewScope; consumers: Set<string> }
  >();
  let customPollTimer: Timer | null = null;
  let defaultPollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight = false;
  let pollAbort: AbortController | null = null;
  let disposed = false;

  const stopPoll = (): void => {
    if (customClock && customPollTimer !== null) {
      customClock.clearInterval(customPollTimer);
      customPollTimer = null;
    }
    if (defaultPollTimer !== null) {
      defaultClock.clearInterval(defaultPollTimer);
      defaultPollTimer = null;
    }
    if (pollAbort !== null) {
      pollAbort.abort(new DOMException('Aborted', 'AbortError'));
      pollAbort = null;
    }
    pollInFlight = false;
  };

  const clearOpenViews = (): void => {
    openScopes.clear();
    stopPoll();
  };

  const unsubscribeReset = host.onOwnerReset?.(() => {
    clearOpenViews();
  });

  const runPollTick = (): void => {
    if (disposed || pollInFlight || openScopes.size === 0) return;
    const scopes = Array.from(openScopes.values(), ({ scope }) => ({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    }));
    const controller = new AbortController();
    pollAbort = controller;
    pollInFlight = true;
    void host
      .pollTick(scopes, controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) host.onPollError?.(error);
      })
      .finally(() => {
        if (pollAbort === controller) {
          pollAbort = null;
          pollInFlight = false;
        }
      });
  };

  const ensurePollStarted = (): void => {
    if (
      customPollTimer !== null ||
      defaultPollTimer !== null ||
      disposed ||
      openScopes.size === 0
    )
      return;
    if (customClock) {
      customPollTimer = customClock.setInterval(runPollTick, pollIntervalMs);
    } else {
      defaultPollTimer = defaultClock.setInterval(runPollTick, pollIntervalMs);
    }
  };

  const mapGenerationOutcome = (
    answer: DaemonReviewRefreshOutcome,
  ): ReviewGenerationResult => {
    if (answer.outcome === 'result') return answer.result;
    if (answer.outcome === 'refused') {
      if (answer.reason === 'STOPPED') return { status: 'stopped' };
      if (answer.reason === 'DAMAGED_STATE')
        throw damagedState(answer.stateFailure);
      throw modelUnavailable();
    }
    throw new CanopyOperationError({
      kind: 'internal',
      message: 'Code review generation failed.',
      retry: { kind: 'never' },
    });
  };

  const assertActiveScope = (
    scope: ReviewScope,
    context: CanopyHandlerContext,
  ): void => {
    if (!isValidId(scope.projectId) || !isValidId(scope.worktreeId))
      throw invalidArgument('Invalid review scope.');
    if (disposed)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The background code-review service is shutting down.',
        retry: { kind: 'same_idempotency_key' },
      });
    context.signal.throwIfAborted();
  };

  const create = (
    params: { scope: ReviewScope },
    context: CanopyHandlerContext,
  ): Promise<ReviewGenerationResult> => {
    assertActiveScope(params.scope, context);
    return creates.run(context, params, async () =>
      mapGenerationOutcome(
        await host.refresh(
          params.scope,
          context.signal,
          context.metadata.deadlineAt,
        ),
      ),
    );
  };

  const arm = (
    params: ReviewArmParams,
    context: CanopyHandlerContext,
  ): Promise<ReviewGenerationResult> => {
    assertActiveScope(params.scope, context);
    return arms.run(context, params, async () =>
      mapGenerationOutcome(
        await host.arm(
          params.scope,
          context.signal,
          context.metadata.deadlineAt,
        ),
      ),
    );
  };

  const upsertComments = (
    params: ReviewCommentUpsertParams,
    context: CanopyHandlerContext,
  ): Promise<{ review: CodeReviewRecord }> => {
    assertActiveScope(params.scope, context);
    return upserts.run(context, params, async () => {
      const answer = await host.upsertComments(
        params,
        context.signal,
        context.metadata.deadlineAt,
      );
      if (answer.outcome === 'result') return { review: answer.review };
      if (answer.outcome === 'refused') {
        if (answer.reason === 'STOPPED') throw reviewStopped();
        if (answer.reason === 'DAMAGED_STATE')
          throw damagedState(answer.stateFailure);
        throw invalidArgument('This comment thread could not be saved.');
      }
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'The code review comments were not saved.',
        retry: { kind: 'never' },
      });
    });
  };

  const replyComment = (
    params: ReviewCommentReplyParams,
    context: CanopyHandlerContext,
  ): Promise<{ review: CodeReviewRecord }> => {
    assertActiveScope(params.scope, context);
    return replies.run(context, params, async () => {
      const answer = await host.replyComment(
        params,
        context.signal,
        context.metadata.deadlineAt,
      );
      if (answer.outcome === 'result') return { review: answer.review };
      if (answer.outcome === 'refused') {
        if (answer.reason === 'THREAD_NOT_FOUND') throw threadNotFound();
        if (answer.reason === 'STOPPED') throw reviewStopped();
        if (answer.reason === 'DAMAGED_STATE')
          throw damagedState(answer.stateFailure);
      }
      throw new CanopyOperationError({
        kind: 'internal',
        message: 'The code review reply was not saved.',
        retry: { kind: 'never' },
      });
    });
  };

  const setViewOpen = (
    params: ReviewViewSetOpenParams,
  ): Promise<ReviewViewSetOpenResult> => {
    const { scope, open, consumerId } = params;
    if (!isValidId(scope.projectId) || !isValidId(scope.worktreeId))
      throw invalidArgument('Invalid review scope.');
    if (consumerId !== undefined && !isValidId(consumerId))
      throw invalidArgument('Invalid review consumerId.');
    if (disposed)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The background code-review service is shutting down.',
        retry: { kind: 'same_request' },
      });
    const key = scopeKeyOf(scope);
    const consumer = consumerId !== undefined ? `id:${consumerId}` : 'legacy';
    if (open) {
      host.assertPollReady?.();
      let entry = openScopes.get(key);
      if (!entry) {
        if (openScopes.size >= DAEMON_REVIEW_MAX_OPEN_SCOPES)
          throw new CanopyOperationError({
            kind: 'resource_exhausted',
            message: 'Too many open code review scopes.',
            retry: { kind: 'never' },
          });
        entry = {
          scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
          consumers: new Set(),
        };
        openScopes.set(key, entry);
      }
      if (!entry.consumers.has(consumer)) {
        if (entry.consumers.size >= DAEMON_REVIEW_MAX_CONSUMERS_PER_SCOPE)
          throw new CanopyOperationError({
            kind: 'resource_exhausted',
            message: 'Too many open code review consumers for this worktree.',
            retry: { kind: 'never' },
          });
        entry.consumers.add(consumer);
      }
      ensurePollStarted();
      return Promise.resolve({ openConsumers: entry.consumers.size });
    }
    const entry = openScopes.get(key);
    if (entry) {
      entry.consumers.delete(consumer);
      if (entry.consumers.size === 0) openScopes.delete(key);
    }
    if (openScopes.size === 0) stopPoll();
    return Promise.resolve({ openConsumers: entry?.consumers.size ?? 0 });
  };

  const module = defineRuntimeModule({
    name: 'core.review.control',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.review.create':
          CORE_REVIEW_INSTRUCTION_DEFINITIONS['core.review.create'],
        'core.review.view.setOpen':
          CORE_REVIEW_INSTRUCTION_DEFINITIONS['core.review.view.setOpen'],
        'core.review.arm':
          CORE_REVIEW_INSTRUCTION_DEFINITIONS['core.review.arm'],
        'core.review.comment.upsert':
          CORE_REVIEW_INSTRUCTION_DEFINITIONS['core.review.comment.upsert'],
        'core.review.comment.reply':
          CORE_REVIEW_INSTRUCTION_DEFINITIONS['core.review.comment.reply'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.review.create': create,
        'core.review.view.setOpen': setViewOpen,
        'core.review.arm': arm,
        'core.review.comment.upsert': upsertComments,
        'core.review.comment.reply': replyComment,
      },
      streams: {},
    },
  });

  return {
    module,
    dispose(): void {
      disposed = true;
      unsubscribeReset?.();
      clearOpenViews();
    },
    openScopeCount: () => openScopes.size,
  };
}
