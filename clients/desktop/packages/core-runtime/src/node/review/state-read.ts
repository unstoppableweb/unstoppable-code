import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  emptyCodeReviewFile,
  isReviewCommentThread,
  normalizeCodeReviewFile,
  type CodeReviewFile,
  type CodeReviewStateMutationFailure,
} from '../../review/code-review-records';
import { readReviewStateText } from './state-text-read';

export function codeReviewStatePath(worktreeDataDir: string): string {
  return join(worktreeDataDir, 'code-review.json');
}

export type ReviewStateWarn = (
  message: string,
  details: Record<string, unknown>,
) => void;

export interface ReviewStateProjection {
  review: CodeReviewFile;
  mutationFailure?: CodeReviewStateMutationFailure;
  skippedCommentThreads?: number;
}

export interface StoredReview {
  readonly file: CodeReviewFile;
  readonly mutationError?: CodeReviewStateAdmissionError;
  readonly unreadable: readonly unknown[];
}

export class CodeReviewStateAdmissionError extends Error {
  readonly code = 'code_review_state_unavailable';
  readonly namespace = 'code_review_state';

  constructor(
    readonly projectId: string,
    readonly worktreeId: string,
    readonly filePath: string,
    readonly reason: CodeReviewStateMutationFailure['reason'],
    readonly underlyingError?: unknown,
  ) {
    super(
      "Couldn't update this code review because code-review.json could not be read safely. Keep the original file and repair it before trying again.",
    );
    this.name = 'CodeReviewStateAdmissionError';
  }
}

export const skippedThreadCounts = new Map<string, number>();
export const scopeKey = (projectId: string, worktreeId: string): string =>
  `${projectId}\u0000${worktreeId}`;

export async function readProjectedState(
  projectId: string,
  worktreeId: string,
  filePath: string,
  warn: ReviewStateWarn,
): Promise<StoredReview> {
  const refused = (
    reason: CodeReviewStateMutationFailure['reason'],
    cause?: unknown,
    file = emptyCodeReviewFile(),
    unreadable: readonly unknown[] = [],
  ): StoredReview => ({
    file,
    unreadable,
    mutationError: new CodeReviewStateAdmissionError(
      projectId,
      worktreeId,
      filePath,
      reason,
      cause,
    ),
  });
  let raw: string | null;
  try {
    raw = await readReviewStateText(filePath);
  } catch (error) {
    recordSkipped(projectId, worktreeId, 0);
    return refused('read_failed', error);
  }
  recordSkipped(projectId, worktreeId, 0);
  if (raw === null) return { file: emptyCodeReviewFile(), unreadable: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return refused('invalid_json', error);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return refused('lossy_state');
  }
  if (!('version' in parsed) || parsed.version !== 1) {
    return refused('unsupported_version');
  }
  const file = normalizeCodeReviewFile(parsed);
  const unreadable =
    'commentThreads' in parsed && Array.isArray(parsed.commentThreads)
      ? parsed.commentThreads.filter(
          (thread: unknown) => !isReviewCommentThread(thread),
        )
      : [];
  recordSkipped(projectId, worktreeId, unreadable.length);
  if (unreadable.length > 0)
    warn(
      `[code-review] skipped ${unreadable.length} unreadable comment thread${unreadable.length === 1 ? '' : 's'}`,
      { projectId, worktreeId, skipped: unreadable.length },
    );
  if (
    !('commentThreads' in parsed) ||
    !Array.isArray(parsed.commentThreads) ||
    !isDeepStrictEqual({ ...parsed, commentThreads: file.commentThreads }, file)
  ) {
    return refused('lossy_state', undefined, file, unreadable);
  }
  return { file, unreadable };
}

export function recordSkipped(
  projectId: string,
  worktreeId: string,
  skipped: number,
): void {
  if (skipped > 0)
    skippedThreadCounts.set(scopeKey(projectId, worktreeId), skipped);
  else skippedThreadCounts.delete(scopeKey(projectId, worktreeId));
}

export async function readCodeReviewStateProjection(
  projectId: string,
  worktreeId: string,
  filePath: string,
  warn: ReviewStateWarn,
): Promise<ReviewStateProjection> {
  const { file, unreadable, mutationError } = await readProjectedState(
    projectId,
    worktreeId,
    filePath,
    warn,
  );
  return {
    review: file,
    ...(unreadable.length > 0
      ? { skippedCommentThreads: unreadable.length }
      : {}),
    ...(mutationError
      ? {
          mutationFailure: {
            code: mutationError.code,
            reason: mutationError.reason,
            message: mutationError.message,
          },
        }
      : {}),
  };
}
