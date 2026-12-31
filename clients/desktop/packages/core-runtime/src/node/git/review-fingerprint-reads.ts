import { GIT_OBJECT_ID_PATTERN, isGitChangeSetRevision } from './change-set';

/**
 * The Git reads a review fingerprint makes (CAN-8939). Electron main and the
 * daemon run exactly these argv, so both compute the same fingerprint: no
 * external diff or textconv program runs, and no fsmonitor. The patch read
 * may fetch a partial clone's missing objects on both hosts, as Electron main
 * always has; the daemon's other reads keep lazy fetch off.
 */
export type GitReviewFingerprintRead =
  | {
      readonly kind: 'split-patch';
      readonly base: string;
      readonly head: string;
    }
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
  'split-patch',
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
    case 'split-patch': {
      const base = field('base');
      const head = field('head');
      return typeof base === 'string' &&
        typeof head === 'string' &&
        GIT_OBJECT_ID_PATTERN.test(base) &&
        GIT_OBJECT_ID_PATTERN.test(head)
        ? Object.freeze({ kind, base, head })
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

/** The only transports the patch's lazy fetch may use (CAN-8939). */
const REVIEW_PATCH_TRANSPORTS = ['file', 'git', 'http', 'https', 'ssh'];

/**
 * `GIT_ALLOW_PROTOCOL` for the patch's read, set last over any inherited
 * value by both hosts. Git then takes this list alone and ignores every
 * `protocol.*` setting, so `ext`, `fd` and any other remote helper are
 * refused whatever the user's config, or the environment the host inherited,
 * allows.
 */
export const REVIEW_PATCH_GIT_ALLOW_PROTOCOL =
  REVIEW_PATCH_TRANSPORTS.join(':');

/**
 * The patch's transport settings, the same list as
 * {@link REVIEW_PATCH_GIT_ALLOW_PROTOCOL}. On their own they are a default
 * narrowing only: a user's explicit `protocol.<name>.allow` or an inherited
 * `GIT_ALLOW_PROTOCOL` would win over them, which is why the environment
 * variable is set too. The empty `core.askPass` stops a configured askpass
 * helper, and Git's fallback to `SSH_ASKPASS`, from running for the fetch.
 */
const REVIEW_PATCH_PROTOCOLS: readonly string[] = Object.freeze([
  '-c',
  'protocol.allow=never',
  ...REVIEW_PATCH_TRANSPORTS.flatMap((name) => [
    '-c',
    `protocol.${name}.allow=always`,
  ]),
  '-c',
  'core.askPass=',
]);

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
    case 'split-patch':
      return [
        ...REVIEW_READ_PREFIX,
        ...REVIEW_PATCH_PROTOCOLS,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '-M',
        '--end-of-options',
        revisionArgument(read.base),
        revisionArgument(read.head),
        '--',
      ];
    case 'review-patch':
      return [
        ...REVIEW_READ_PREFIX,
        ...REVIEW_PATCH_PROTOCOLS,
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
