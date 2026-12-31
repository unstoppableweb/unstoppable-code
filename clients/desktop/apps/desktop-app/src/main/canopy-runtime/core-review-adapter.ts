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
import {
  desktopReviewOperations,
  type DesktopReviewOperations,
} from './review-operations';
import {
  publishDispatchedReviewChange,
  type DispatchedReviewChange,
} from './review-update-publisher';

/*
 * Registers code review state, `core.review.*`, on the desktop dispatcher
 * (CAN-4167 PR 2c): get, arm, comment.upsert and comment.reply over
 * desktop's code-review persistence, which stays the one module that reads,
 * admits and writes the review file. The `code-review:get`, `arm` and
 * `save-comments` IPC handlers and the agent comment tools reach review
 * state through these operations. Generation (`core.review.create`) and the
 * event stream join later. `core.review.comment.resolve` isn't composed:
 * persistence has no status change it makes under its lock, and its lock
 * isn't re-entrant, so a resolve composed here would read and then save
 * outside one lock and could bring back a thread deleted between the two.
 *
 * This adapter adds only what the contract needs on top: keyed writes, the
 * typed refusals, and the review as `core.review` answers it. A stored
 * thread or annotation the contract can't carry is left out of that answer
 * and counted; the stored file is unchanged.
 */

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

/** As code-review persistence words its deletion fence's refusal. */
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

/**
 * Code-review persistence's CAN-6848 refusal, as `core.review` types it. It
 * keeps the refusal's message, and its reason in `details.stateFailure`;
 * the refusal itself is the runtime cause.
 */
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

/** The operation's threads as persistence stores them. */
function storedThreads(threads: readonly unknown[]): ReviewCommentThread[] {
  return threads.map((thread) => {
    if (!isReviewCommentThread(thread)) throw unsavableThread();
    return thread;
  });
}

export interface CoreReviewAdapterOptions {
  operations?: DesktopReviewOperations;
  publish?: (change: DispatchedReviewChange) => Promise<void>;
}

export function createCoreReviewAdapter(
  options: CoreReviewAdapterOptions = {},
): CoreReviewAdapter {
  const {
    operations = desktopReviewOperations,
    publish = publishDispatchedReviewChange,
  } = options;
  // Production (default operations and publish) routes local window and
  // renderer-relay arm and comment writes to core-daemon on macOS, Linux, and
  // Windows (CAN-9910), where the daemon dispatches back over core:review to
  // main's single-writer persistence. Tests injecting custom ports run them
  // directly.
  const useDaemonRoute =
    options.operations === undefined && options.publish === undefined;
  // A repeat under the same caller and key answers the first outcome without
  // writing again; a failed attempt may be retried under its key.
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

  /** A persistence failure as `core.review` types it. */
  const refusal = (scope: ReviewScope, error: unknown): unknown => {
    if (error instanceof CodeReviewStateAdmissionError)
      return damagedState(error);
    // Persistence's deletion fence refuses with a plain error.
    if (!(error instanceof CanopyOperationError) && operations.stopped(scope))
      return reviewStopped(error);
    return error;
  };

  /**
   * One persistence write. A worktree being removed is refused before
   * persistence is called, in the same turn, so persistence's own fence
   * check can't refuse it first with an untyped error.
   */
  const write = async <Result>(
    scope: ReviewScope,
    run: () => Promise<Result>,
  ): Promise<Result> => {
    if (operations.stopped(scope)) throw reviewStopped();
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
    await publish({ scope, review });
    return { review: reviewRecord(review).review };
  };

  return {
    queries: {
      'core.review.get': async ({ scope }) => {
        const [stored, fingerprint] = await Promise.all([
          operations.read(scope),
          operations.fingerprint(scope).catch((error: unknown) => {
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
              return await operations.arm(params.scope);
            } catch (error) {
              const typed = refusal(params.scope, error);
              // A worktree being removed arms nothing, as desktop always
              // answered.
              if (
                typed instanceof CanopyOperationError &&
                typed.payload.code === REVIEW_ERROR_CODES.STOPPED
              )
                return { status: 'stopped' };
              throw typed;
            }
          });
        return useDaemonRoute
          ? armReviewInDaemon(params, context, inProcess)
          : inProcess();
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
                operations.upsertComments({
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
        return useDaemonRoute
          ? upsertReviewCommentsInDaemon(params, context, inProcess)
          : inProcess();
      },
      'core.review.comment.reply': (params, context) => {
        const inProcess = (): Promise<{ review: CodeReviewRecord }> =>
          writes.reply.run(context, params, async () =>
            committed(
              params.scope,
              await write(params.scope, () =>
                operations.reply({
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
        return useDaemonRoute
          ? replyReviewCommentInDaemon(params, context, inProcess)
          : inProcess();
      },
    },
  };
}
