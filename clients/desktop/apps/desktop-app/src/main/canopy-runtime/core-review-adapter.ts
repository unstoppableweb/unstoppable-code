import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
} from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  reviewFingerprintRefusal,
  reviewGetResult,
  reviewRecord,
} from '@canopy/core-runtime/node/review';
import {
  REVIEW_ERROR_CODES,
  type CodeReviewRecord,
  type ReviewScope,
} from '@canopy/protocol/canopy-core';
import {
  isReviewCommentThread,
  type CodeReviewFile,
  type CodeReviewGenerationResult,
  type ReviewCommentThread,
} from '@canopy/desktop-shared/types';
import { CodeReviewStateAdmissionError } from '../lib/code-review-persistence';
import {
  armReviewInDaemon,
  replyReviewCommentInDaemon,
  upsertReviewCommentsInDaemon,
} from '../lib/daemon-review-route';
import type { DesktopInstructionDefinitions } from './desktop-instruction-definitions';
import type { DesktopQueryDefinitions } from './desktop-query-definitions';
import { desktopReviewOperations } from './review-operations';
import { publishDispatchedReviewChange } from './review-update-publisher';

type ReviewQueryName = 'core.review.get';
type ReviewInstructionName =
  | 'core.review.arm'
  | 'core.review.comment.upsert'
  | 'core.review.comment.reply';

export interface CoreReviewAdapter {
  queries: Pick<
    CanopyDispatcherHandlerMap<DesktopQueryDefinitions>,
    ReviewQueryName
  >;
  instructions: Pick<
    CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>,
    ReviewInstructionName
  >;
}

const REVIEW_STOPPED_MESSAGE =
  'Code review state is being removed for this worktree.';

function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

function reviewStopped(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: REVIEW_ERROR_CODES.STOPPED,
      message: REVIEW_STOPPED_MESSAGE,
      details: { reason: 'STOPPED' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function damagedState(
  refusal: CodeReviewStateAdmissionError,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: REVIEW_ERROR_CODES.DAMAGED_STATE,
      message: refusal.message,
      details: { reason: 'DAMAGED_STATE', stateFailure: refusal.reason },
      retry: { kind: 'never' },
    },
    refusal,
  );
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

function unsavableThread(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'This comment thread could not be saved.',
    retry: { kind: 'never' },
  });
}

function storedThreads(threads: readonly unknown[]): ReviewCommentThread[] {
  return threads.map((thread) => {
    if (!isReviewCommentThread(thread)) throw unsavableThread();
    return thread;
  });
}

export function createCoreReviewAdapter(): CoreReviewAdapter {
  const forget = (): boolean => true;
  const arms = new KeyedOutcomes<CodeReviewGenerationResult>({
    reusedError: keyReused,
    forget,
  });
  const writes = {
    upsert: new KeyedOutcomes<{ review: CodeReviewRecord }>({
      reusedError: keyReused,
      forget,
    }),
    reply: new KeyedOutcomes<{ review: CodeReviewRecord }>({
      reusedError: keyReused,
      forget,
    }),
  };

  const refusal = (scope: ReviewScope, error: unknown): unknown => {
    if (error instanceof CodeReviewStateAdmissionError)
      return damagedState(error);
    if (
      !(error instanceof CanopyOperationError) &&
      desktopReviewOperations.stopped(scope)
    )
      return reviewStopped(error);
    return error;
  };

  const write = async <Result>(
    scope: ReviewScope,
    run: () => Promise<Result>,
  ): Promise<Result> => {
    if (desktopReviewOperations.stopped(scope)) throw reviewStopped();
    try {
      return await run();
    } catch (error) {
      throw refusal(scope, error);
    }
  };

  const committed = async (
    scope: ReviewScope,
    review: CodeReviewFile | null,
  ): Promise<{ review: CodeReviewRecord }> => {
    if (!review) throw threadNotFound();
    await publishDispatchedReviewChange({ scope, review });
    return { review: reviewRecord(review).review };
  };

  return {
    queries: {
      'core.review.get': async ({ scope }) => {
        const [stored, fingerprint] = await Promise.all([
          desktopReviewOperations.read(scope),
          desktopReviewOperations.fingerprint(scope).catch((error: unknown) => {
            throw reviewFingerprintRefusal(error);
          }),
        ]);
        return reviewGetResult(stored, fingerprint);
      },
    },
    instructions: {
      'core.review.arm': (params, context) => {
        const inProcess = (): Promise<CodeReviewGenerationResult> =>
          arms.run(context, params, async () => {
            try {
              return await desktopReviewOperations.arm(params.scope);
            } catch (error) {
              const typed = refusal(params.scope, error);
              if (
                typed instanceof CanopyOperationError &&
                typed.payload.code === REVIEW_ERROR_CODES.STOPPED
              )
                return { status: 'stopped' };
              throw typed;
            }
          });
        return armReviewInDaemon(params, context, inProcess);
      },
      'core.review.comment.upsert': (params, context) => {
        const commentThreads = storedThreads(params.commentThreads);
        const baseCommentThreads =
          params.baseCommentThreads === undefined
            ? undefined
            : storedThreads(params.baseCommentThreads);
        const inProcess = (): Promise<{ review: CodeReviewRecord }> =>
          writes.upsert.run(context, params, async () =>
            committed(
              params.scope,
              await write(params.scope, () =>
                desktopReviewOperations.upsertComments({
                  scope: params.scope,
                  commentThreads,
                  ...(params.baseCommentThreadIds === undefined
                    ? {}
                    : { baseCommentThreadIds: params.baseCommentThreadIds }),
                  ...(baseCommentThreads === undefined
                    ? {}
                    : { baseCommentThreads }),
                }),
              ),
            ),
          );
        return upsertReviewCommentsInDaemon(params, context, inProcess);
      },
      'core.review.comment.reply': (params, context) => {
        const inProcess = (): Promise<{ review: CodeReviewRecord }> =>
          writes.reply.run(context, params, async () =>
            committed(
              params.scope,
              await write(params.scope, () =>
                desktopReviewOperations.reply({
                  scope: params.scope,
                  threadId: params.threadId,
                  body: params.body,
                  ...(params.resolve === undefined
                    ? {}
                    : { resolve: params.resolve }),
                }),
              ),
            ),
          );
        return replyReviewCommentInDaemon(params, context, inProcess);
      },
    },
  };
}
