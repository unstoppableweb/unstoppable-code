import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  CORE_REVIEW_WRITE_CALLER_GRANTS,
  createCoreReviewControlModule,
  markReviewPreDispatchError,
  type CoreReviewControlModule,
  type DaemonReviewCommentReplyOutcome,
  type DaemonReviewCommentUpsertOutcome,
  type DaemonReviewControlHost,
  type DaemonReviewRefreshOutcome,
} from '@canopy/core-runtime/node/review/daemon-review-control';
import {
  CodeReviewRecordSchema,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type CodeReviewRecord,
  type ReviewCommentReplyParams,
  type ReviewCommentUpsertParams,
  type ReviewScope,
} from '@canopy/protocol/canopy-core';

export { CORE_REVIEW_WRITE_CALLER_GRANTS };

export interface ReviewControlBroker {
  servesOwner: PipelineOwnerChannel['broker']['servesOwner'];
  raiseOwner: PipelineOwnerChannel['broker']['raiseOwner'];
}

export interface ReviewControlOwner {
  readonly broker: ReviewControlBroker;
  readonly ownerSubscribed: PipelineOwnerChannel['ownerSubscribed'];
  readonly onOwnerEpochEnd: PipelineOwnerChannel['onOwnerEpochEnd'];
}

const REFRESH_ACTION = 'owner.review.refresh';
const POLL_TICK_ACTION = 'owner.review.pollTick';
const ARM_ACTION = 'owner.review.arm';
const COMMENT_UPSERT_ACTION = 'owner.review.comment.upsert';
const COMMENT_REPLY_ACTION = 'owner.review.comment.reply';
const REFRESH_DEFAULT_DEADLINE_MS = 600_000;
const COMMENT_DEFAULT_DEADLINE_MS = 30_000;
const POLL_TICK_DEADLINE_MS = 15_000;
const OWNER_REVIEW_MAX_BODY_CHARS = 4_194_304;
const OWNER_REVIEW_MAX_THREAD_ID_CHARS = 4_096;
const PUBLIC_REVIEW_GENERATION_ERROR = 'Unable to generate diagrams.';

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Aborted', 'AbortError');
}

function operationCancelled(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message,
    retry: { kind: 'never' },
  });
}

function ownerUnavailable(
  retry: 'same_idempotency_key' | 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop code-review host is unavailable.',
    retry: { kind: retry },
  });
}

function ownerPollUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop code-review host is unavailable.',
    retry: { kind: 'same_request' },
  });
}

function ownerUnserved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The desktop code-review host does not serve code review control.',
    retry: { kind: 'never' },
  });
}

function operationTimedOut(
  message: string,
  retry: 'same_idempotency_key' | 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'deadline_exceeded',
    message,
    retry: { kind: retry },
  });
}

function effectiveTimeoutMs(
  deadlineAt: string | undefined,
  maxMs: number,
  timeoutMessage: string,
): number {
  if (deadlineAt === undefined) return maxMs;
  const remaining = Date.parse(deadlineAt) - Date.now();
  if (!Number.isFinite(remaining)) return maxMs;
  if (remaining <= 0)
    throw markReviewPreDispatchError(
      operationTimedOut(timeoutMessage, 'same_idempotency_key'),
    );
  return Math.min(maxMs, Math.max(1, Math.trunc(remaining)));
}

function parseOwnerReviewJson(raw: string): CodeReviewRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const checked = CodeReviewRecordSchema.safeParse(parsed);
  return checked.success ? checked.data : null;
}

/**
 * CAN-9910: owner-channel adapter for `owner.review.{refresh,pollTick,arm,
 * comment.upsert,comment.reply}` under the reserved `core:review` scope.
 */
export function createDaemonReviewControlHost(
  owner: ReviewControlOwner,
  options: {
    readonly refreshDeadlineMs?: number;
    readonly commentDeadlineMs?: number;
    readonly pollTickDeadlineMs?: number;
  } = {},
): DaemonReviewControlHost {
  const refreshRev = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[REFRESH_ACTION];
  const pollRev = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[POLL_TICK_ACTION];
  const armRev = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[ARM_ACTION];
  const upsertRev =
    WORKER_PIPELINE_OWNER_SERVED_REVISIONS[COMMENT_UPSERT_ACTION];
  const replyRev = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[COMMENT_REPLY_ACTION];
  const maxRefreshMs = options.refreshDeadlineMs ?? REFRESH_DEFAULT_DEADLINE_MS;
  const maxCommentMs = options.commentDeadlineMs ?? COMMENT_DEFAULT_DEADLINE_MS;
  const pollMs = options.pollTickDeadlineMs ?? POLL_TICK_DEADLINE_MS;
  const { broker, ownerSubscribed } = owner;

  const servesRefresh = (): boolean =>
    ownerSubscribed() && broker.servesOwner(REFRESH_ACTION, refreshRev);
  const servesPollTick = (): boolean =>
    ownerSubscribed() && broker.servesOwner(POLL_TICK_ACTION, pollRev);
  const servesArm = (): boolean =>
    ownerSubscribed() && broker.servesOwner(ARM_ACTION, armRev);
  const servesUpsert = (): boolean =>
    ownerSubscribed() && broker.servesOwner(COMMENT_UPSERT_ACTION, upsertRev);
  const servesReply = (): boolean =>
    ownerSubscribed() && broker.servesOwner(COMMENT_REPLY_ACTION, replyRev);

  const raiseKeyed = async (
    actionServes: () => boolean,
    jobId: string,
    requestPayload: Parameters<typeof broker.raiseOwner>[0]['request'],
    signal: AbortSignal,
    budgetMs: number,
    messages: {
      readonly cancelled: string;
      readonly timedOut: string;
      readonly failed: string;
    },
  ): Promise<Awaited<ReturnType<typeof broker.raiseOwner>>> => {
    const timeoutSignal = AbortSignal.timeout(budgetMs);
    const bound = AbortSignal.any([signal, timeoutSignal]);
    const request: Parameters<typeof broker.raiseOwner>[0] = {
      requestId: randomUUID(),
      executionId: 'core:review',
      jobId,
      stepId: jobId,
      childExecutionId: null,
      attempt: 0,
      iteration: 0,
      owner: null,
      deadlineAt: new Date(Date.now() + budgetMs).toISOString(),
      request: requestPayload,
    };
    try {
      return await broker.raiseOwner(request, bound);
    } catch (error) {
      if (signal.aborted) throw operationCancelled(messages.cancelled);
      if (timeoutSignal.aborted)
        throw operationTimedOut(messages.timedOut, 'never');
      if (error instanceof PipelineHostUnavailableError || !actionServes())
        throw ownerUnavailable('never');
      throw new CanopyOperationError(
        {
          kind: 'internal',
          message: messages.failed,
          retry: { kind: 'never' },
        },
        error,
      );
    }
  };

  const toGenerationOutcome = (
    value: Extract<
      Extract<
        Awaited<ReturnType<typeof broker.raiseOwner>>['result'],
        { status: 'owner' }
      >['value'],
      { kind: 'review.refresh' | 'review.arm' }
    > | null,
  ): DaemonReviewRefreshOutcome => {
    if (!value) return { outcome: 'failed' };
    if (value.outcome === 'result' && value.status !== undefined) {
      if (value.status === 'error') {
        return {
          outcome: 'result',
          result: {
            status: 'error',
            error: PUBLIC_REVIEW_GENERATION_ERROR,
          },
        };
      }
      return { outcome: 'result', result: { status: value.status } };
    }
    if (value.outcome === 'refused') {
      if (
        value.reason === 'DAMAGED_STATE' &&
        value.stateFailure !== undefined
      ) {
        return {
          outcome: 'refused',
          reason: 'DAMAGED_STATE',
          stateFailure: value.stateFailure,
        };
      }
      if (value.reason === 'MODEL_UNAVAILABLE' || value.reason === 'STOPPED') {
        return { outcome: 'refused', reason: value.reason };
      }
    }
    return { outcome: 'failed' };
  };

  return {
    async refresh(
      scope: ReviewScope,
      signal: AbortSignal,
      deadlineAt?: string,
    ): Promise<DaemonReviewRefreshOutcome> {
      if (signal.aborted) throw markReviewPreDispatchError(abortError(signal));
      if (!ownerSubscribed())
        throw markReviewPreDispatchError(
          ownerUnavailable('same_idempotency_key'),
        );
      if (!servesRefresh()) throw markReviewPreDispatchError(ownerUnserved());
      const budgetMs = effectiveTimeoutMs(
        deadlineAt,
        maxRefreshMs,
        'Code review generation timed out.',
      );
      const response = await raiseKeyed(
        servesRefresh,
        '_refresh',
        { action: REFRESH_ACTION, scope },
        signal,
        budgetMs,
        {
          cancelled: 'Code review generation was cancelled.',
          timedOut: 'Code review generation timed out.',
          failed: 'Code review generation failed.',
        },
      );
      const value =
        response.result.status === 'owner' ? response.result.value : null;
      return toGenerationOutcome(
        value?.kind === 'review.refresh' ? value : null,
      );
    },

    async arm(
      scope: ReviewScope,
      signal: AbortSignal,
      deadlineAt?: string,
    ): Promise<DaemonReviewRefreshOutcome> {
      if (signal.aborted) throw markReviewPreDispatchError(abortError(signal));
      if (!ownerSubscribed())
        throw markReviewPreDispatchError(
          ownerUnavailable('same_idempotency_key'),
        );
      if (!servesArm()) throw markReviewPreDispatchError(ownerUnserved());
      const budgetMs = effectiveTimeoutMs(
        deadlineAt,
        maxRefreshMs,
        'Code review generation timed out.',
      );
      const response = await raiseKeyed(
        servesArm,
        '_arm',
        { action: ARM_ACTION, scope },
        signal,
        budgetMs,
        {
          cancelled: 'Code review arming was cancelled.',
          timedOut: 'Code review generation timed out.',
          failed: 'Code review generation failed.',
        },
      );
      const value =
        response.result.status === 'owner' ? response.result.value : null;
      return toGenerationOutcome(value?.kind === 'review.arm' ? value : null);
    },

    async upsertComments(
      params: ReviewCommentUpsertParams,
      signal: AbortSignal,
      deadlineAt?: string,
    ): Promise<DaemonReviewCommentUpsertOutcome> {
      if (signal.aborted) throw markReviewPreDispatchError(abortError(signal));
      if (
        params.baseCommentThreadIds?.some(
          (threadId) => threadId.length > OWNER_REVIEW_MAX_THREAD_ID_CHARS,
        )
      ) {
        throw markReviewPreDispatchError(
          new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'A base comment thread id exceeds the maximum length.',
            retry: { kind: 'never' },
          }),
        );
      }
      if (!ownerSubscribed())
        throw markReviewPreDispatchError(
          ownerUnavailable('same_idempotency_key'),
        );
      if (!servesUpsert()) throw markReviewPreDispatchError(ownerUnserved());
      const budgetMs = effectiveTimeoutMs(
        deadlineAt,
        maxCommentMs,
        'Saving code review comments timed out.',
      );
      const response = await raiseKeyed(
        servesUpsert,
        '_comment_upsert',
        {
          action: COMMENT_UPSERT_ACTION,
          scope: params.scope,
          commentThreads: params.commentThreads,
          ...(params.baseCommentThreadIds === undefined
            ? {}
            : { baseCommentThreadIds: params.baseCommentThreadIds }),
          ...(params.baseCommentThreads === undefined
            ? {}
            : { baseCommentThreads: params.baseCommentThreads }),
        },
        signal,
        budgetMs,
        {
          cancelled: 'Saving code review comments was cancelled.',
          timedOut: 'Saving code review comments timed out.',
          failed: 'The code review comments were not saved.',
        },
      );
      const value =
        response.result.status === 'owner' ? response.result.value : null;
      if (value?.kind !== 'review.comment.upsert') return { outcome: 'failed' };
      if (value.outcome === 'result' && value.reviewJson !== undefined) {
        const review = parseOwnerReviewJson(value.reviewJson);
        return review ? { outcome: 'result', review } : { outcome: 'failed' };
      }
      if (value.outcome === 'refused') {
        if (
          value.reason === 'DAMAGED_STATE' &&
          value.stateFailure !== undefined
        ) {
          return {
            outcome: 'refused',
            reason: 'DAMAGED_STATE',
            stateFailure: value.stateFailure,
          };
        }
        if (value.reason === 'STOPPED' || value.reason === 'INVALID_THREAD') {
          return { outcome: 'refused', reason: value.reason };
        }
      }
      return { outcome: 'failed' };
    },

    async replyComment(
      params: ReviewCommentReplyParams,
      signal: AbortSignal,
      deadlineAt?: string,
    ): Promise<DaemonReviewCommentReplyOutcome> {
      if (signal.aborted) throw markReviewPreDispatchError(abortError(signal));
      if (params.body.length > OWNER_REVIEW_MAX_BODY_CHARS) {
        throw markReviewPreDispatchError(
          new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'The comment reply exceeds the maximum size.',
            retry: { kind: 'never' },
          }),
        );
      }
      if (!ownerSubscribed())
        throw markReviewPreDispatchError(
          ownerUnavailable('same_idempotency_key'),
        );
      if (!servesReply()) throw markReviewPreDispatchError(ownerUnserved());
      const budgetMs = effectiveTimeoutMs(
        deadlineAt,
        maxCommentMs,
        'Saving the code review reply timed out.',
      );
      const response = await raiseKeyed(
        servesReply,
        '_comment_reply',
        {
          action: COMMENT_REPLY_ACTION,
          scope: params.scope,
          threadId: params.threadId,
          body: params.body,
          ...(params.resolve === undefined ? {} : { resolve: params.resolve }),
        },
        signal,
        budgetMs,
        {
          cancelled: 'Saving the code review reply was cancelled.',
          timedOut: 'Saving the code review reply timed out.',
          failed: 'The code review reply was not saved.',
        },
      );
      const value =
        response.result.status === 'owner' ? response.result.value : null;
      if (value?.kind !== 'review.comment.reply') return { outcome: 'failed' };
      if (value.outcome === 'result' && value.reviewJson !== undefined) {
        const review = parseOwnerReviewJson(value.reviewJson);
        return review ? { outcome: 'result', review } : { outcome: 'failed' };
      }
      if (value.outcome === 'refused') {
        if (
          value.reason === 'DAMAGED_STATE' &&
          value.stateFailure !== undefined
        ) {
          return {
            outcome: 'refused',
            reason: 'DAMAGED_STATE',
            stateFailure: value.stateFailure,
          };
        }
        if (value.reason === 'STOPPED' || value.reason === 'THREAD_NOT_FOUND') {
          return { outcome: 'refused', reason: value.reason };
        }
      }
      return { outcome: 'failed' };
    },

    assertPollReady(): void {
      if (!ownerSubscribed()) throw ownerPollUnavailable();
      if (!servesPollTick()) throw ownerUnserved();
    },

    async pollTick(
      scopes: readonly ReviewScope[],
      signal: AbortSignal,
    ): Promise<void> {
      if (signal.aborted || scopes.length === 0 || !servesPollTick()) return;
      const bound = AbortSignal.any([signal, AbortSignal.timeout(pollMs)]);
      const request: Parameters<typeof broker.raiseOwner>[0] = {
        requestId: randomUUID(),
        executionId: 'core:review',
        jobId: '_poll',
        stepId: '_poll',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + pollMs).toISOString(),
        request: { action: POLL_TICK_ACTION, scopes: [...scopes] },
      };
      try {
        await broker.raiseOwner(request, bound);
      } catch (error) {
        if (error instanceof PipelineHostUnavailableError || !servesPollTick())
          return;
        throw error;
      }
    },

    onOwnerReset(listener: () => void): () => void {
      return owner.onOwnerEpochEnd(() => {
        listener();
      });
    },

    onPollError(error: unknown): void {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message: 'code review poll tick failed', error: error instanceof Error ? error.name : 'unknown' })}\n`,
      );
    },
  };
}

export function createDaemonReviewControlModule(
  owner: ReviewControlOwner,
): CoreReviewControlModule {
  return createCoreReviewControlModule(createDaemonReviewControlHost(owner));
}
