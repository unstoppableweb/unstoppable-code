import { GIT_OBJECT_ID_PATTERN, isGitChangeSetRevision } from './change-set';

export type GitReviewFingerprintRead =
  | {
      readonly kind: 'split-patch';
      readonly base: string;
      readonly head: string;
    }
  | {
      readonly kind: 'split-base-contains';
      readonly ancestor: string;
      readonly descendant: string;
    }
  | { readonly kind: 'review-head' }
  | { readonly kind: 'review-ref-exists'; readonly ref: string }
  | { readonly kind: 'review-merge-base'; readonly ref: string }
  | { readonly kind: 'review-patch'; readonly base: string }
  | { readonly kind: 'review-untracked' };

export const REVIEW_PATCH_MAX_BYTES = 8 * 1024 * 1024;

const REVIEW_READ_PREFIX = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=',
] as const;

const COMPARISON_REF_PREFIXES = ['refs/remotes/origin/', 'refs/heads/'];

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

export function isReviewComparisonRef(value: string): boolean {
  const prefix = COMPARISON_REF_PREFIXES.find((p) => value.startsWith(p));
  return prefix !== undefined && isReviewBranchName(value.slice(prefix.length));
}

const REVIEW_READ_KINDS: ReadonlySet<string> = new Set<
  GitReviewFingerprintRead['kind']
>([
  'split-patch',
  'split-base-contains',
  'review-head',
  'review-ref-exists',
  'review-merge-base',
  'review-patch',
  'review-untracked',
]);

export function isGitReviewFingerprintReadKind(kind: string): boolean {
  return REVIEW_READ_KINDS.has(kind);
}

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
    case 'split-base-contains': {
      const ancestor = field('ancestor');
      const descendant = field('descendant');
      return typeof ancestor === 'string' &&
        typeof descendant === 'string' &&
        GIT_OBJECT_ID_PATTERN.test(ancestor) &&
        GIT_OBJECT_ID_PATTERN.test(descendant)
        ? Object.freeze({ kind, ancestor, descendant })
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

function objectIdArgument(value: string): string {
  if (!GIT_OBJECT_ID_PATTERN.test(value))
    throw new Error('A split base check compares two object ids.');
  return value;
}

export function splitBaseContainsSubcommand(
  read: Extract<GitReviewFingerprintRead, { kind: 'split-base-contains' }>,
): string[] {
  return [
    'merge-base',
    '--is-ancestor',
    '--end-of-options',
    objectIdArgument(read.ancestor),
    objectIdArgument(read.descendant),
  ];
}

function comparisonRef(value: string): string {
  if (!isReviewComparisonRef(value))
    throw new Error('A review read names a validated branch ref.');
  return value;
}

const REVIEW_PATCH_TRANSPORTS = ['file', 'git', 'http', 'https', 'ssh'];

export const REVIEW_PATCH_GIT_ALLOW_PROTOCOL =
  REVIEW_PATCH_TRANSPORTS.join(':');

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
    case 'split-base-contains':
      return [...REVIEW_READ_PREFIX, ...splitBaseContainsSubcommand(read)];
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
