import {
  CORE_REVIEW_QUERY_DEFINITIONS,
  REVIEW_ERROR_CODES,
  REVIEW_GRANTS,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { WorkerGitScopeError } from '../git/worker-git-branch-list';
import type {
  RecordedReviewHost,
  RecordedReviewRepository,
} from '../git/recorded-worker-git-hosts';
import { isValidId } from '../identifiers';
import {
  computeReviewFingerprint,
  reviewFingerprintRefusal,
} from './fingerprint';
import { reviewGetResult } from './review-record';
import { readCodeReviewStateProjection } from './state-read';

/*
 * `core.review.get` on the daemon (CAN-8939). It reads what Electron main's
 * adapter reads, from this data root's records: the review state file the
 * worktree row names, and the fingerprint over the repositories main lists,
 * through the daemon's read-only Git host. Both answer through the same
 * `reviewGetResult`, so the same files give the same answer.
 *
 * The daemon serves only a worktree whose every repository has a tracked
 * base branch: main otherwise resolves the remote's default branch with its
 * own cache, which the daemon doesn't hold. Such a worktree is refused with
 * `core.review.untrackedBase` before any Git runs, and main reads it in
 * process. A fingerprint Git couldn't produce completely is `unavailable`,
 * as in process, and is the answer.
 */

/**
 * The grant the daemon gives the launching desktop's proven peer only: the
 * read may lazily fetch with the user's own Git credentials, so windows and
 * other peers never get it.
 */
export const CORE_REVIEW_READ_CALLER_GRANTS = [REVIEW_GRANTS.read] as const;

/** The daemon refuses a review whose base branch isn't tracked (CAN-8939). */
export function untrackedBaseRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: REVIEW_ERROR_CODES.UNTRACKED_BASE,
    message:
      "This worktree's base branch isn't tracked, so its host reads the review.",
    details: { reason: 'UNTRACKED_BASE' },
    retry: { kind: 'never' },
  });
}

function invalidScope(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'Invalid review scope.',
    retry: { kind: 'never' },
  });
}

/** Fixed text: a records refusal never names a path. */
function unresolvedScope(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message: "This worktree's records can't be read for its review.",
      retry: { kind: 'never' },
    },
    cause,
  );
}

function trackedOnly(
  repos: readonly RecordedReviewRepository[],
): { repoId: string; repoPath: string; baseBranch: string }[] {
  return repos.map(({ repoId, repoPath, trackedBaseBranch }) => {
    if (trackedBaseBranch === null) throw untrackedBaseRefusal();
    return { repoId, repoPath, baseBranch: trackedBaseBranch };
  });
}

/** Comment threads the read leaves out are counted in the answer, not logged. */
const quiet = (): void => undefined;

/** `core.review.get` over the daemon's recorded review host. */
export function createCoreReviewReadModule(
  host: RecordedReviewHost,
): RuntimeModule {
  const get = async (
    params: { scope: { projectId: string; worktreeId: string } },
    context: CanopyHandlerContext,
  ): Promise<ReturnType<typeof reviewGetResult>> => {
    const { projectId, worktreeId } = params.scope;
    if (!isValidId(projectId) || !isValidId(worktreeId)) throw invalidScope();
    let worktree: Awaited<ReturnType<RecordedReviewHost['resolve']>>;
    try {
      worktree = await host.resolve(
        { workspaceId: projectId, worktreeId },
        context,
      );
    } catch (error) {
      context.signal.throwIfAborted();
      throw error instanceof WorkerGitScopeError
        ? unresolvedScope(error)
        : error;
    }
    const repos = trackedOnly(worktree.repos);
    const [stored, fingerprint] = await Promise.all([
      readCodeReviewStateProjection(
        projectId,
        worktreeId,
        worktree.statePath,
        quiet,
      ),
      computeReviewFingerprint(repos, host.fingerprintReader(context)).catch(
        (error: unknown) => {
          throw reviewFingerprintRefusal(error);
        },
      ),
    ]);
    return reviewGetResult(stored, fingerprint);
  };
  return defineRuntimeModule({
    name: 'core.review.read',
    plane: 'core',
    definitions: {
      queries: {
        'core.review.get': CORE_REVIEW_QUERY_DEFINITIONS['core.review.get'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: { 'core.review.get': get },
      instructions: {},
      streams: {},
    },
  });
}
