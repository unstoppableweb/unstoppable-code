import { GIT_OBJECT_ID_PATTERN, isGitChangeSetRevision } from './change-set';

/**
 * The Git reads a review fingerprint makes (CAN-8939). Electron main and the
 * daemon run exactly these argv, so both compute the same fingerprint: no
 * external diff or textconv program runs, and no fsmonitor. The patch read
 * may fetch a partial clone's missing objects on both hosts, as Electron main
 * always has; the daemon's other reads keep lazy fetch off.
 */
export type GitReviewFingerprintRead =
  | { readonly kind: 'review-head' }
  | { readonly kind: 'review-ref-exists'; readonly ref: string }
  | { readonly kind: 'review-merge-base'; readonly ref: string }
  | { readonly kind: 'review-patch'; readonly base: string }
  | { readonly kind: 'review-untracked' };

/** A patch longer than this hashes as an empty diff on both sides. */
export const REVIEW_PATCH_MAX_BYTES = 8 * 1024 * 1024;

const REVIEW_READ_PREFIX = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=',
] as const;

const COMPARISON_REF_PREFIXES = ['refs/remotes/origin/', 'refs/heads/'];

/**
 * A branch name the reads may pass to Git: what `check-ref-format --branch`
 * accepts, minus anything Git could read as an option or a revision range.
 */
export function isReviewBranchName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.endsWith('.') &&
    !value.endsWith('.lock') &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.includes('@{') &&
    !value.split('/').some((part) => part.startsWith('.')) &&
    [...value].every(
      (char) =>
        char.charCodeAt(0) > 0x20 &&
        char.charCodeAt(0) !== 0x7f &&
        !'~^:?*[\\'.includes(char),
    )
  );
}

/** `refs/remotes/origin/<branch>` or `refs/heads/<branch>`, validated. */
export function isReviewComparisonRef(value: string): boolean {
  const prefix = COMPARISON_REF_PREFIXES.find((p) => value.startsWith(p));
  return prefix !== undefined && isReviewBranchName(value.slice(prefix.length));
}

const REVIEW_READ_KINDS: ReadonlySet<string> = new Set<
  GitReviewFingerprintRead['kind']
>([
  'review-head',
  'review-ref-exists',
  'review-merge-base',
  'review-patch',
  'review-untracked',
]);

/** One of the {@link GitReviewFingerprintRead} kinds. */
export function isGitReviewFingerprintReadKind(kind: string): boolean {
  return REVIEW_READ_KINDS.has(kind);
}

/**
 * A fresh, frozen copy of a review read, or undefined when the value isn't
 * one: an unknown kind, a ref outside `refs/remotes/origin/` and
 * `refs/heads/`, or a base other than `HEAD` or a full object id. Each field
 * is read once, so a caller's getters can't change the read later.
 */
export function parseGitReviewFingerprintRead(
  value: unknown,
): GitReviewFingerprintRead | undefined {
  const field = (key: string): unknown => Reflect.get(Object(value), key);
  const kind = field('kind');
  switch (kind) {
    case 'review-head':
    case 'review-untracked':
      return Object.freeze({ kind });
    case 'review-ref-exists':
    case 'review-merge-base': {
      const ref = field('ref');
      return typeof ref === 'string' && isReviewComparisonRef(ref)
        ? Object.freeze({ kind, ref })
        : undefined;
    }
    case 'review-patch': {
      const base = field('base');
      return isGitChangeSetRevision(base)
        ? Object.freeze({ kind, base })
        : undefined;
    }
    default:
      return undefined;
  }
}

function revisionArgument(value: string): string {
  if (value !== 'HEAD' && !GIT_OBJECT_ID_PATTERN.test(value))
    throw new Error('A review patch compares against HEAD or an object id.');
  return value;
}

function comparisonRef(value: string): string {
  if (!isReviewComparisonRef(value))
    throw new Error('A review read names a validated branch ref.');
  return value;
}

/** The argv of a {@link GitReviewFingerprintRead}, after the Git executable. */
export function gitReviewFingerprintReadArgs(
  read: GitReviewFingerprintRead,
): string[] {
  switch (read.kind) {
    case 'review-head':
      return [
        ...REVIEW_READ_PREFIX,
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD^{commit}',
      ];
    case 'review-ref-exists':
      return [
        ...REVIEW_READ_PREFIX,
        'show-ref',
        '--verify',
        '--quiet',
        '--end-of-options',
        comparisonRef(read.ref),
      ];
    case 'review-merge-base':
      return [
        ...REVIEW_READ_PREFIX,
        '-c',
        'core.warnAmbiguousRefs=false',
        'merge-base',
        '--end-of-options',
        comparisonRef(read.ref),
        'HEAD',
      ];
    case 'review-patch':
      return [
        ...REVIEW_READ_PREFIX,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--end-of-options',
        revisionArgument(read.base),
      ];
    case 'review-untracked':
      return [
        ...REVIEW_READ_PREFIX,
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ];
  }
}
