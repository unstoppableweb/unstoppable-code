import {
  CORE_REVIEW_QUERY_DEFINITIONS,
  REVIEW_ERROR_CODES,
  REVIEW_GRANTS,
  type CodeReviewRecord,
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
import { reviewGetResult, reviewRecord } from './review-record';
import { readCodeReviewStateProjection } from './state-read';
import { readReviewStateText } from './state-text-read';

export const CORE_REVIEW_READ_CALLER_GRANTS = [REVIEW_GRANTS.read] as const;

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

const quiet = (): void => undefined;

async function listsCommentThreads(statePath: string): Promise<boolean> {
  try {
    const stored: unknown = JSON.parse(
      (await readReviewStateText(statePath)) ?? 'null',
    );
    return (
      typeof stored === 'object' &&
      stored !== null &&
      'commentThreads' in stored &&
      Array.isArray(stored.commentThreads)
    );
  } catch {
    return false;
  }
}

export async function readStoredReview(
  scope: { readonly projectId: string; readonly worktreeId: string },
  resolveStatePath: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<string>,
): Promise<CodeReviewRecord> {
  const { projectId, worktreeId } = scope;
  if (!isValidId(projectId) || !isValidId(worktreeId)) throw invalidScope();
  let statePath: string;
  try {
    statePath = await resolveStatePath({ workspaceId: projectId, worktreeId });
  } catch (error) {
    throw error instanceof WorkerGitScopeError ? unresolvedScope(error) : error;
  }
  const { review, mutationFailure } = await readCodeReviewStateProjection(
    projectId,
    worktreeId,
    statePath,
    quiet,
  );
  if (
    mutationFailure &&
    (mutationFailure.reason !== 'lossy_state' ||
      !(await listsCommentThreads(statePath)))
  )
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: REVIEW_ERROR_CODES.DAMAGED_STATE,
      message: "This worktree's code review file can't be read.",
      details: {
        reason: 'DAMAGED_STATE',
        stateFailure: mutationFailure.reason,
      },
      retry: { kind: 'never' },
    });
  return reviewRecord(review).review;
}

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
