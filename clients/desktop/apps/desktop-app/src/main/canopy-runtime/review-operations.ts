import type {
  CodeReviewFile,
  CodeReviewGenerationResult,
  CodeReviewGetResponse,
  ReviewCommentThread,
} from '@canopy/desktop-shared/types';
import type { ReviewScope } from '@canopy/protocol/canopy-core';
import { computeReviewFingerprint } from '@canopy/core-runtime/node/review';
import { listReviewRepos, type ReviewRepoRef } from '../lib/code-review-diff';
import { gitReviewFingerprintReads } from '../lib/git';
import { isCodeReviewScopeStopped } from '../lib/code-review-deletion-fence';
import {
  appendReviewCommentReply,
  readCodeReviewStateProjection,
  saveCodeReviewComments,
} from '../lib/code-review-persistence';

export type DesktopReviewRead = Pick<
  CodeReviewGetResponse,
  'review' | 'mutationFailure' | 'skippedCommentThreads'
>;

export interface ReviewCommentsUpsert {
  scope: ReviewScope;
  commentThreads: ReviewCommentThread[];
  baseCommentThreadIds?: string[];
  baseCommentThreads?: ReviewCommentThread[];
}

export interface ReviewCommentReply {
  scope: ReviewScope;
  threadId: string;
  body: string;
  resolve?: boolean;
}

export interface DesktopReviewOperations {
  read(scope: ReviewScope): Promise<DesktopReviewRead>;
  fingerprint(scope: ReviewScope): Promise<string>;
  stopped(scope: ReviewScope): boolean;
  arm(scope: ReviewScope): Promise<CodeReviewGenerationResult>;
  upsertComments(input: ReviewCommentsUpsert): Promise<CodeReviewFile>;
  reply(input: ReviewCommentReply): Promise<CodeReviewFile | null>;
}

function saved(file: CodeReviewFile | null): CodeReviewFile {
  if (!file) throw new Error('The code review comments were not saved.');
  return file;
}

export function reviewGetFingerprint(
  repos: readonly ReviewRepoRef[],
): Promise<string> {
  return computeReviewFingerprint(
    repos.map(({ repoId, repoPath, baseBranch }) => ({
      repoId,
      repoPath,
      baseBranch: baseBranch ?? null,
    })),
    gitReviewFingerprintReads({ refuseIncompletePatch: true }),
  );
}

export const desktopReviewOperations: DesktopReviewOperations = {
  read: (scope) =>
    readCodeReviewStateProjection(scope.projectId, scope.worktreeId),
  fingerprint: async (scope) =>
    reviewGetFingerprint(
      await listReviewRepos(scope.projectId, scope.worktreeId),
    ),
  stopped: (scope) =>
    isCodeReviewScopeStopped(scope.projectId, scope.worktreeId),
  arm: async (scope) => {
    const { armCodeReview } = await import('./core-review-scheduler');
    return armCodeReview(scope, () => null);
  },
  upsertComments: async ({ scope, ...threads }) =>
    saved(await saveCodeReviewComments({ ...scope, ...threads })),
  reply: async ({ scope, threadId, body, resolve }) => {
    const result = await appendReviewCommentReply({
      ...scope,
      threadId,
      body,
      ...(resolve === undefined ? {} : { resolve }),
    });
    return result.ok && result.review ? result.review : null;
  },
};
