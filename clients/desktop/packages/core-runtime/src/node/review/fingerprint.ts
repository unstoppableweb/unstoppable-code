import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '../../runtime/errors';
import {
  isReviewBranchName,
  type GitReviewFingerprintRead,
} from '../git/review-fingerprint-reads';

/** One repository of a review, with its effective base branch. */
export interface ReviewFingerprintRepo {
  readonly repoId: string;
  readonly repoPath: string;
  readonly baseBranch: string | null;
}

/**
 * The worktree's changes couldn't be read completely, for example because a
 * partial clone's missing objects couldn't be fetched. No fingerprint is
 * made from what was read.
 */
export class ReviewFingerprintUnavailableError extends Error {
  constructor(readonly underlyingError?: unknown) {
    super(
      "Couldn't read this worktree's changes completely, so the review can't tell whether it is up to date.",
    );
    this.name = 'ReviewFingerprintUnavailableError';
  }
}

/** A fingerprint refusal as `core.review.get` answers it; any other error as is. */
export function reviewFingerprintRefusal(error: unknown): unknown {
  if (!(error instanceof ReviewFingerprintUnavailableError)) return error;
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: error.message,
      retry: { kind: 'same_request' },
    },
    error,
  );
}

/**
 * How one host runs the fingerprint's reads. `run` answers stdout, or null
 * when Git refused a read the fingerprint can do without (a missing HEAD,
 * ref or merge base) or a patch was over REVIEW_PATCH_MAX_BYTES. A
 * patch Git couldn't produce, or a read the host couldn't run at all,
 * rejects with {@link ReviewFingerprintUnavailableError}.
 */
export interface ReviewFingerprintReader {
  run(read: GitReviewFingerprintRead, repoPath: string): Promise<string | null>;
  /** The repository's remote default branch, or null. */
  defaultBranch(repoPath: string): Promise<string | null>;
}

/**
 * Bumped when the hashed inputs change, so a stored fingerprint from another
 * version never matches. v2 (CAN-8939): reads without external diff or
 * textconv programs.
 */
const REVIEW_FINGERPRINT_VERSION = 'review-fingerprint-v2';

async function existingBranchRef(
  reader: ReviewFingerprintReader,
  repoPath: string,
  branch: string,
): Promise<string | null> {
  if (!isReviewBranchName(branch)) return null;
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
    if (
      (await reader.run({ kind: 'review-ref-exists', ref }, repoPath)) !== null
    )
      return ref;
  }
  return null;
}

/**
 * The ref a review compares against: the base branch on origin, then
 * locally, else the remote default branch the same way.
 */
async function comparisonRef(
  reader: ReviewFingerprintReader,
  repo: ReviewFingerprintRepo,
): Promise<string | null> {
  if (repo.baseBranch) {
    const explicit = await existingBranchRef(
      reader,
      repo.repoPath,
      repo.baseBranch,
    );
    if (explicit) return explicit;
  }
  const fallback = await reader.defaultBranch(repo.repoPath);
  return fallback ? existingBranchRef(reader, repo.repoPath, fallback) : null;
}

async function untrackedSignature(
  repoPath: string,
  file: string,
): Promise<string> {
  try {
    const info = await lstat(join(repoPath, file));
    return `${file}:${info.size}:${Math.floor(info.mtimeMs)}`;
  } catch {
    // The file vanished mid-scan.
    return `${file}:missing`;
  }
}

/**
 * A worktree's review fingerprint: one hash over each repository's base
 * branch, HEAD, merge base, branch diff and untracked files. Electron main
 * and the daemon both compute it here, through their own Git hosts.
 */
export async function computeReviewFingerprint(
  repos: readonly ReviewFingerprintRepo[],
  reader: ReviewFingerprintReader,
): Promise<string> {
  const hash = createHash('sha256');
  hash.update(REVIEW_FINGERPRINT_VERSION);
  hash.update('\0');
  const sorted = [...repos].sort((a, b) => a.repoId.localeCompare(b.repoId));
  for (const repo of sorted) {
    const [head, ref, untracked] = await Promise.all([
      reader.run({ kind: 'review-head' }, repo.repoPath),
      comparisonRef(reader, repo),
      reader.run({ kind: 'review-untracked' }, repo.repoPath),
    ]);
    const mergeBase = ref
      ? (
          await reader.run({ kind: 'review-merge-base', ref }, repo.repoPath)
        )?.trim() || null
      : null;
    // With no commit yet there is nothing to diff against, so no patch is
    // read and it hashes as empty, as Electron main always hashed it.
    const patch =
      head === null
        ? ''
        : ((await reader.run(
            { kind: 'review-patch', base: mergeBase ?? 'HEAD' },
            repo.repoPath,
          )) ?? '');
    hash.update(repo.repoId);
    hash.update('\0');
    hash.update(repo.baseBranch ?? '');
    hash.update('\0');
    hash.update(head?.trim() ?? '');
    hash.update('\0');
    hash.update(mergeBase ?? '');
    hash.update('\0');
    hash.update(patch);
    hash.update('\0');
    const files = (untracked ?? '')
      .split('\0')
      .filter((file) => file.length > 0)
      .sort();
    for (const file of files) {
      hash.update(await untrackedSignature(repo.repoPath, file));
      hash.update('\n');
    }
  }
  return hash.digest('hex');
}
