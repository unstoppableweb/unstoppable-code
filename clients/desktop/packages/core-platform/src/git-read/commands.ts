import path from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  isWorkerGitFactRef,
  isWorkerGitFactRefShape,
  GIT_BLOB_READ_MAX_BYTES,
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  GIT_OBJECT_ID_PATTERN,
  gitChangeSetRangeArgs,
  gitChangeSetReadArgs,
  isGitChangeSetRevision,
  isSafeGitBlobPath,
  type GitChangeSetRange,
  type GitChangeSetRead,
  type GitConventionalDefaultBranch,
  type GitRepositoryRead,
  type GitReviewFingerprintRead,
  gitReviewFingerprintReadArgs,
  isGitReviewFingerprintReadKind,
  parseGitReviewFingerprintRead,
  REVIEW_PATCH_GIT_ALLOW_PROTOCOL,
  splitBaseContainsSubcommand,
  REVIEW_PATCH_MAX_BYTES,
} from '@canopy/core-runtime/node/git';
import { LIBUV_REQUIRED_KEYS, windowsExecutable } from '../supervision/shared';

export type GitReadEnvironment = Readonly<Record<string, string>>;

export type GitReadCommand =
  | { readonly kind: 'git-symbolic-head'; readonly executable: string }
  | {
      readonly kind: 'git-ref-object';
      readonly executable: string;
      readonly ref: string;
      readonly isolated?: true;
    }
  | {
      readonly kind: 'git-origin-ref-object';
      readonly executable: string;
      readonly ref: string;
    }
  | {
      readonly kind: 'git-merge-base';
      readonly executable: string;
      readonly ref: string;
      readonly timeoutMs?: 15_000;
      readonly isolated?: true;
    }
  | { readonly kind: 'git-head-commit'; readonly executable: string }
  | { readonly kind: 'git-version'; readonly executable: string }
  | {
      readonly kind: 'git-bare-init-smoke';
      readonly executable: string;
      readonly temporaryRoot: string;
    }
  | {
      readonly kind: 'git-check-ignore';
      readonly executable: string;
      readonly input: Uint8Array;
      readonly version?: string;
      readonly identity?: string;
    }
  | {
      readonly kind: 'git-ls-files-ignored';
      readonly executable: string;
      readonly version?: string;
      readonly identity?: string;
    }
  | { readonly kind: 'xcode-select-print-path' }
  | { readonly kind: 'macos-login-shell-path' }
  | { readonly kind: 'linux-login-shell-path'; readonly shell: string }
  | { readonly kind: 'getent-passwd'; readonly uid: number }
  | { readonly kind: 'where-git' }
  | { readonly kind: 'where-winget' }
  | { readonly kind: 'git-branch-refs'; readonly executable: string }
  | { readonly kind: 'git-common-dir'; readonly executable: string }
  | { readonly kind: 'git-worktree-list'; readonly executable: string }
  | { readonly kind: 'git-origin-url'; readonly executable: string }
  | { readonly kind: 'git-remote-names'; readonly executable: string }
  | { readonly kind: 'git-hooks-folder'; readonly executable: string }
  | {
      readonly kind: 'git-dir';
      readonly executable: string;
      readonly directory?: string;
    }
  | {
      readonly kind: 'git-toplevel';
      readonly executable: string;
      readonly directory?: string;
    }
  | {
      readonly kind: 'git-remote-head';
      readonly executable: string;
      readonly silent?: true;
      readonly isolated?: true;
    }
  | {
      readonly kind: 'git-origin-head';
      readonly executable: string;
      readonly isolated?: true;
    }
  | {
      readonly kind: 'git-origin-branch';
      readonly executable: string;
      readonly branch: GitConventionalDefaultBranch;
      readonly isolated?: true;
    }
  | { readonly kind: 'git-inside-work-tree'; readonly executable: string }
  | {
      readonly kind: 'git-diff-name-status';
      readonly executable: string;
      readonly range: GitChangeSetRange;
    }
  | {
      readonly kind: 'git-diff-numstat';
      readonly executable: string;
      readonly range: GitChangeSetRange;
      readonly filePath?: string;
      readonly isolated?: true;
    }
  | { readonly kind: 'git-untracked-files'; readonly executable: string }
  | { readonly kind: 'git-unmerged-files'; readonly executable: string }
  | {
      readonly kind: 'git-review-read';
      readonly executable: string;
      readonly read: GitReviewFingerprintRead;
    }
  | {
      readonly kind: 'git-object-exists';
      readonly executable: string;
      readonly object: string;
    }
  | {
      readonly kind: 'git-blob-size';
      readonly executable: string;
      readonly revision: string;
      readonly filePath: string;
    }
  | {
      readonly kind: 'git-blob-content';
      readonly executable: string;
      readonly revision: string;
      readonly filePath: string;
      readonly maxBytes: number;
      readonly truncateAtMaxBytes: boolean;
    };

export type GitReadCommandKind = GitReadCommand['kind'];

type RepositoryCommandKind = Exclude<RepositoryManifestKind, 'git-review-read'>;

type RepositoryManifestKind =
  | 'git-symbolic-head'
  | 'git-ref-object'
  | 'git-origin-ref-object'
  | 'git-merge-base'
  | 'git-head-commit'
  | 'git-branch-refs'
  | 'git-common-dir'
  | 'git-worktree-list'
  | 'git-origin-url'
  | 'git-remote-names'
  | 'git-hooks-folder'
  | 'git-dir'
  | 'git-toplevel'
  | 'git-remote-head'
  | 'git-origin-head'
  | 'git-origin-branch'
  | 'git-inside-work-tree'
  | 'git-diff-name-status'
  | 'git-diff-numstat'
  | 'git-untracked-files'
  | 'git-unmerged-files'
  | 'git-object-exists'
  | 'git-blob-size'
  | 'git-blob-content'
  | 'git-review-read';

export interface SelectedGit {
  readonly executable: string;
  readonly version: string | undefined;
  readonly identity?: string;
}

export interface ExecutableStats {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export function executableIdentity(found: ExecutableStats): string {
  return [found.dev, found.ino, found.size, found.mtimeMs, found.ctimeMs].join(
    ':',
  );
}

export interface GitReadPlan {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: GitReadEnvironment;
  readonly maxBuffer: number;
  readonly timeoutMs: number | undefined;
  readonly killMode: 'graceful' | 'force';
  readonly input: Uint8Array | undefined;
  readonly binary?: boolean;
  readonly truncateOnMaxBuffer?: boolean;
}

export type GitReadErrorCode =
  | 'invalid_request'
  | 'unsupported_command'
  | 'command_not_found'
  | 'timeout'
  | 'deadline_exceeded'
  | 'output_limit'
  | 'exit_status'
  | 'cleanup_unconfirmed';

const MESSAGES: Readonly<Record<GitReadErrorCode, string>> = {
  invalid_request: 'Git read request is invalid.',
  unsupported_command: 'Git read command is unavailable on this host.',
  command_not_found: 'Git read command was not found on the supplied PATH.',
  timeout: 'Git read command timed out.',
  deadline_exceeded: 'Git read request deadline exceeded.',
  output_limit: 'Git read command output exceeded its limit.',
  exit_status: 'Git read command failed.',
  cleanup_unconfirmed: 'Git read command cleanup did not complete.',
};

export class GitReadError extends Error {
  override readonly name = 'GitReadError';
  readonly code: GitReadErrorCode;
  readonly stream: 'stdout' | 'stderr' | undefined;
  readonly exitCode: number | null | undefined;
  readonly signal: string | null | undefined;
  readonly failure: unknown;
  readonly expired: 'timeout' | 'deadline_exceeded' | undefined;
  readonly lazyFetchBlocked: boolean;
  readonly directoryUnentered: boolean;

  constructor(
    code: GitReadErrorCode,
    detail: {
      readonly stream?: 'stdout' | 'stderr';
      readonly exitCode?: number | null;
      readonly signal?: string | null;
      readonly failure?: unknown;
      readonly expired?: 'timeout' | 'deadline_exceeded';
      readonly lazyFetchBlocked?: boolean;
      readonly directoryUnentered?: boolean;
    } = {},
  ) {
    super(MESSAGES[code]);
    this.code = code;
    this.failure = detail.failure;
    this.expired = code === 'cleanup_unconfirmed' ? detail.expired : undefined;
    this.stream = detail.stream;
    this.exitCode = detail.exitCode;
    this.signal = detail.signal;
    this.lazyFetchBlocked = detail.lazyFetchBlocked === true;
    this.directoryUnentered =
      code === 'exit_status' && detail.directoryUnentered === true;
  }
}

export function gitReadExpiryOf(
  error: unknown,
): 'timeout' | 'deadline_exceeded' | undefined {
  return error instanceof GitReadError &&
    (error.code === 'timeout' || error.code === 'deadline_exceeded')
    ? error.code
    : undefined;
}

const VALIDATION_TIMEOUT_MS = 5_000;
const DEFAULT_BRANCH_TIMEOUT_MS = 30_000;
const REPOSITORY_MAX_BUFFER = 8 * 1024 * 1024;
const CHANGE_SET_MAX_BUFFER = 32 * 1024 * 1024;
const HEALTH_TIMEOUT_MS = 5_000;
const LOGIN_SHELL_TIMEOUT_MS = 10_000;
const GETENT_TIMEOUT_MS = 1_000;
const NODE_DEFAULT_MAX_BUFFER = 1024 * 1024;
const IGNORED_LISTING_MAX_BUFFER = 64 * 1024 * 1024;
const LINUX_PATH_MARKER = '__CANOPY_LOGIN_PATH__';

const BLOCKED_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
]);
const LINUX_STARTUP_KEYS = new Set([
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
]);

export function linuxProbeEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  const kept = Object.entries(environment).filter(([key]) => {
    const name = key.toUpperCase();
    return (
      !name.startsWith('LD_') &&
      !name.startsWith('DYLD_') &&
      !name.startsWith('BASH_FUNC_') &&
      !LINUX_STARTUP_KEYS.has(name) &&
      !BLOCKED_ENV_KEYS.has(name)
    );
  });
  return Object.freeze(Object.fromEntries(kept));
}

export function bareInitEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...Object.fromEntries(
      Object.entries(environment).filter(([key]) => !key.startsWith('GIT_')),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  });
}

const REPOSITORY_HOSTS: readonly PlatformOperatingSystem[] = [
  'darwin',
  'linux',
  'win32',
];

export const REPOSITORY_CLOSURE: Readonly<
  Record<
    RepositoryManifestKind,
    {
      readonly workingTree: boolean;
      readonly helpers:
        | 'none'
        | 'transport'
        | 'filters-or-lazy-fetch'
        | 'lazy-fetch';
    }
  >
> = Object.freeze({
  'git-symbolic-head': { workingTree: false, helpers: 'none' },
  'git-ref-object': { workingTree: false, helpers: 'lazy-fetch' },
  'git-origin-ref-object': { workingTree: false, helpers: 'lazy-fetch' },
  'git-merge-base': { workingTree: false, helpers: 'lazy-fetch' },
  'git-head-commit': { workingTree: false, helpers: 'lazy-fetch' },
  'git-branch-refs': { workingTree: false, helpers: 'none' },
  'git-common-dir': { workingTree: false, helpers: 'none' },
  'git-worktree-list': { workingTree: false, helpers: 'none' },
  'git-origin-url': { workingTree: false, helpers: 'none' },
  'git-remote-names': { workingTree: false, helpers: 'none' },
  'git-hooks-folder': { workingTree: false, helpers: 'none' },
  'git-dir': { workingTree: false, helpers: 'none' },
  'git-toplevel': { workingTree: false, helpers: 'none' },
  'git-remote-head': { workingTree: false, helpers: 'transport' },
  'git-origin-head': { workingTree: false, helpers: 'none' },
  'git-origin-branch': { workingTree: false, helpers: 'none' },
  'git-inside-work-tree': { workingTree: false, helpers: 'none' },
  'git-diff-name-status': {
    workingTree: true,
    helpers: 'filters-or-lazy-fetch',
  },
  'git-diff-numstat': { workingTree: true, helpers: 'filters-or-lazy-fetch' },
  'git-untracked-files': { workingTree: true, helpers: 'none' },
  'git-unmerged-files': { workingTree: true, helpers: 'none' },
  'git-object-exists': { workingTree: false, helpers: 'lazy-fetch' },
  'git-blob-size': { workingTree: false, helpers: 'lazy-fetch' },
  'git-blob-content': { workingTree: false, helpers: 'lazy-fetch' },
  'git-review-read': { workingTree: true, helpers: 'filters-or-lazy-fetch' },
});

export function requiresWindowsContainment(command: GitReadCommand): boolean {
  return (
    command.kind === 'git-blob-size' ||
    command.kind === 'git-blob-content' ||
    Reflect.get(command, 'isolated') === true
  );
}

export function isRepositoryCommand(
  kind: GitReadCommandKind,
): kind is RepositoryManifestKind {
  return Object.prototype.hasOwnProperty.call(REPOSITORY_CLOSURE, kind);
}

const AVAILABLE: Readonly<
  Record<GitReadCommandKind, readonly PlatformOperatingSystem[]>
> = {
  'git-symbolic-head': REPOSITORY_HOSTS,
  'git-ref-object': REPOSITORY_HOSTS,
  'git-origin-ref-object': REPOSITORY_HOSTS,
  'git-merge-base': REPOSITORY_HOSTS,
  'git-head-commit': REPOSITORY_HOSTS,
  'git-version': ['darwin', 'linux', 'win32'],
  'git-bare-init-smoke': ['darwin'],
  'git-check-ignore': ['darwin', 'linux', 'win32'],
  'git-ls-files-ignored': ['darwin', 'linux', 'win32'],
  'xcode-select-print-path': ['darwin'],
  'macos-login-shell-path': ['darwin'],
  'linux-login-shell-path': ['linux'],
  'getent-passwd': ['linux'],
  'where-git': ['win32'],
  'where-winget': ['win32'],
  'git-branch-refs': REPOSITORY_HOSTS,
  'git-common-dir': REPOSITORY_HOSTS,
  'git-worktree-list': REPOSITORY_HOSTS,
  'git-origin-url': REPOSITORY_HOSTS,
  'git-remote-names': REPOSITORY_HOSTS,
  'git-hooks-folder': REPOSITORY_HOSTS,
  'git-dir': REPOSITORY_HOSTS,
  'git-toplevel': REPOSITORY_HOSTS,
  'git-remote-head': REPOSITORY_HOSTS,
  'git-origin-head': REPOSITORY_HOSTS,
  'git-origin-branch': REPOSITORY_HOSTS,
  'git-inside-work-tree': REPOSITORY_HOSTS,
  'git-diff-name-status': REPOSITORY_HOSTS,
  'git-diff-numstat': REPOSITORY_HOSTS,
  'git-untracked-files': REPOSITORY_HOSTS,
  'git-unmerged-files': REPOSITORY_HOSTS,
  'git-object-exists': REPOSITORY_HOSTS,
  'git-blob-size': REPOSITORY_HOSTS,
  'git-blob-content': REPOSITORY_HOSTS,
  'git-review-read': REPOSITORY_HOSTS,
};

export function nonInteractiveEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...Object.fromEntries(
      Object.entries(environment).filter(
        ([key]) =>
          !['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE'].includes(
            key.toUpperCase(),
          ),
      ),
    ),
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  });
}

export const GIT_CHANGE_SET_COMMAND_PREFIX: readonly string[] = Object.freeze([
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=',
]);

export const GIT_LAZY_FETCH_DISABLED_WARNING =
  'lazy fetching disabled; some objects may not be available';

const TRANSPORT_REFUSED = /^fatal: transport '[^'\n]*' not allowed$/m;

const FETCH_REFUSED_VALUE = 'canopy-activity-read-no-fetch';

export function lazyFetchRefused(stderr: string): boolean {
  return (
    stderr.includes(GIT_LAZY_FETCH_DISABLED_WARNING) ||
    stderr.includes(FETCH_REFUSED_VALUE) ||
    TRANSPORT_REFUSED.test(stderr)
  );
}

export const GIT_ACTIVITY_OBJECT_READ_PREFIX: readonly string[] = Object.freeze(
  [
    ...GIT_CHANGE_SET_COMMAND_PREFIX,
    '-c',
    'core.askPass=',
    '-c',
    'protocol.allow=never',
    '-c',
    `fetch.recurseSubmodules=${FETCH_REFUSED_VALUE}`,
  ],
);

export const GIT_DIRECTORY_ENTRY_FAILURE = "cannot change to '";

function enteredEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...Object.fromEntries(
      Object.entries(nonInteractiveEnvironment(environment)).filter(
        ([key]) => !['LC_ALL', 'LANGUAGE'].includes(key.toUpperCase()),
      ),
    ),
    LC_ALL: 'C',
  });
}

function changeSetEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...nonInteractiveEnvironment(environment),
    GIT_NO_LAZY_FETCH: '1',
  });
}

function blobReadEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...Object.fromEntries(
      Object.entries(changeSetEnvironment(environment)).filter(
        ([key]) =>
          !key.toUpperCase().includes('ASKPASS') &&
          key.toUpperCase() !== 'GIT_ALLOW_PROTOCOL',
      ),
    ),
    GIT_ALLOW_PROTOCOL: '',
  });
}

function isolatedRefOptions(
  isolated: true | undefined,
  environment: GitReadEnvironment,
): {
  readonly prefix: readonly string[];
  readonly env?: GitReadEnvironment;
} {
  return isolated === true
    ? {
        prefix: GIT_ACTIVITY_OBJECT_READ_PREFIX,
        env: blobReadEnvironment(environment),
      }
    : { prefix: [] };
}

function reviewCommandFor(
  os: PlatformOperatingSystem,
  value: unknown,
): (executable: string) => GitReadCommand {
  const read = parseGitReviewFingerprintRead(value);
  if (read === undefined) throw invalid();
  if (!AVAILABLE['git-review-read'].includes(os))
    throw new GitReadError('unsupported_command');
  return (file) => ({ kind: 'git-review-read', executable: file, read });
}

function reviewPatchEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...withoutAskpass(environment),
    GIT_ALLOW_PROTOCOL: REVIEW_PATCH_GIT_ALLOW_PROTOCOL,
  });
}

export function withoutAskpass(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...Object.fromEntries(
      Object.entries(nonInteractiveEnvironment(environment)).filter(
        ([key]) => !key.toUpperCase().includes('ASKPASS'),
      ),
    ),
    SSH_ASKPASS_REQUIRE: 'never',
  });
}

function reviewReadOptions(
  read: GitReviewFingerprintRead,
  environment: GitReadEnvironment,
): Pick<GitReadPlan, 'maxBuffer' | 'env' | 'killMode'> {
  return read.kind === 'review-patch' || read.kind === 'split-patch'
    ? {
        maxBuffer: REVIEW_PATCH_MAX_BYTES,
        env: reviewPatchEnvironment(environment),
        killMode: 'force',
      }
    : {
        maxBuffer: REVIEW_PATCH_MAX_BYTES,
        env: changeSetEnvironment(environment),
        killMode: 'graceful',
      };
}

export function gitRepositoryCommandFor(
  os: PlatformOperatingSystem,
  read: unknown,
): (executable: string) => GitReadCommand {
  const field = (key: string): unknown => Reflect.get(Object(read), key);
  const kind = field('kind');
  if (typeof kind === 'string' && isGitReviewFingerprintReadKind(kind))
    return reviewCommandFor(os, read);
  const command =
    typeof kind === 'string' ? REPOSITORY_COMMANDS.get(kind) : undefined;
  if (command === undefined) throw invalid();
  const available = (): void => {
    if (!AVAILABLE[command].includes(os))
      throw new GitReadError('unsupported_command');
  };
  switch (command) {
    case 'git-remote-head': {
      available();
      const silent = field('silent') === true;
      const isolated = field('isolated') === true;
      return (file) => ({
        kind: command,
        executable: file,
        ...(silent && { silent: true }),
        ...(isolated && { isolated: true }),
      });
    }
    case 'git-ref-object': {
      const ref = factRef(field('ref'));
      const isolated = field('isolated') === true;
      available();
      return (file) => ({
        kind: command,
        executable: file,
        ref,
        ...(isolated && { isolated: true }),
      });
    }
    case 'git-merge-base': {
      const ref = factRef(field('ref'));
      const isolated = field('isolated') === true;
      const longer = field('timeoutMs') === 15_000;
      available();
      return (file) => ({
        kind: command,
        executable: file,
        ref,
        ...(longer && { timeoutMs: 15_000 }),
        ...(isolated && { isolated: true }),
      });
    }
    case 'git-origin-head': {
      const isolated = field('isolated') === true;
      available();
      return (file) => ({
        kind: command,
        executable: file,
        ...(isolated && { isolated: true }),
      });
    }
    case 'git-origin-ref-object': {
      const ref = originRef(field('branchRef'));
      available();
      return (file) => ({ kind: command, executable: file, ref });
    }
    case 'git-origin-branch': {
      const branch = conventionalBranch(field('branch'));
      const isolated = field('isolated') === true;
      available();
      return (file) => ({
        kind: command,
        executable: file,
        branch,
        ...(isolated && { isolated: true }),
      });
    }
    case 'git-diff-name-status':
    case 'git-diff-numstat': {
      const range = changeSetRange(field('range'));
      const filePath =
        kind === 'path-numstat' ? blobPath(field('filePath'), os) : undefined;
      available();
      return (file) => ({
        kind: command,
        executable: file,
        range,
        ...(filePath !== undefined && { filePath, isolated: true }),
      });
    }
    case 'git-object-exists': {
      const object = revision(field('object'));
      available();
      return (file) => ({ kind: command, executable: file, object });
    }
    case 'git-blob-size': {
      const rev = revision(field('revision'));
      const filePath = blobPath(field('filePath'), os);
      available();
      return (file) => ({
        kind: command,
        executable: file,
        revision: rev,
        filePath,
      });
    }
    case 'git-blob-content': {
      const rev = revision(field('revision'));
      const filePath = blobPath(field('filePath'), os);
      const maxBytes = blobMaxBytes(field('maxBytes'));
      const truncateAtMaxBytes = field('truncateAtMaxBytes');
      if (typeof truncateAtMaxBytes !== 'boolean') throw invalid();
      available();
      return (file) => ({
        kind: command,
        executable: file,
        revision: rev,
        filePath,
        maxBytes,
        truncateAtMaxBytes,
      });
    }
    case 'git-dir':
    case 'git-toplevel': {
      const raw = field('directory');
      const directory =
        raw === undefined ? undefined : enteredDirectory(os, raw);
      available();
      return (file) => ({
        kind: command,
        executable: file,
        ...(directory !== undefined && { directory }),
      });
    }
    default:
      available();
      return (file) => ({ kind: command, executable: file });
  }
}

export const WINDOWS_FSMONITOR_DISCHARGE: readonly string[] = Object.freeze([
  '-c',
  'core.fsmonitor=false',
]);

export const AUDITED_GIT_FOR_WINDOWS = Object.freeze({ min: 36, max: 56 });

export function fsmonitorDischargeAudited(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const minor = /^git version 2\.(\d+)\.\d+\.windows\.\d+$/.exec(version)?.[1];
  return (
    minor !== undefined &&
    Number(minor) >= AUDITED_GIT_FOR_WINDOWS.min &&
    Number(minor) <= AUDITED_GIT_FOR_WINDOWS.max
  );
}

export function readsWorkingTree(kind: GitReadCommandKind): boolean {
  return (
    kind === 'git-check-ignore' ||
    kind === 'git-ls-files-ignored' ||
    (isRepositoryCommand(kind) && REPOSITORY_CLOSURE[kind].workingTree)
  );
}

export function dischargesFsmonitor(args: readonly string[]): boolean {
  return WINDOWS_FSMONITOR_DISCHARGE.every((arg, index) => args[index] === arg);
}

function dischargeApplies(
  executable: string,
  version: string | undefined,
): boolean {
  const name = path.win32.basename(executable).toLowerCase();
  return (
    (name === 'git.exe' || name === 'git') && fsmonitorDischargeAudited(version)
  );
}

const hasNul = (value: string): boolean => value.includes('\0');
const invalid = (): GitReadError => new GitReadError('invalid_request');

function executable(value: unknown): string {
  if (typeof value !== 'string' || value === '' || hasNul(value))
    throw invalid();
  return value;
}

function scratchDirectory(
  os: PlatformOperatingSystem,
  scratch: string | undefined,
): string {
  if (scratch === undefined || !isHostAbsolute(os, scratch)) throw invalid();
  return scratch;
}

function inputBytes(input: unknown): Uint8Array {
  if (!(input instanceof Uint8Array)) throw invalid();
  return input;
}

function linuxShell(shell: unknown): string {
  if (
    typeof shell !== 'string' ||
    !path.posix.isAbsolute(shell) ||
    /[\0\r\n]/.test(shell)
  )
    throw invalid();
  return shell;
}

function conventionalBranch(branch: unknown): GitConventionalDefaultBranch {
  const found = GIT_CONVENTIONAL_DEFAULT_BRANCHES.find(
    (candidate) => candidate === branch,
  );
  if (found === undefined) throw invalid();
  return found;
}

function factRef(value: unknown): string {
  if (typeof value !== 'string' || !isWorkerGitFactRef(value)) throw invalid();
  return value;
}

const ORIGIN_REF_MAX = 4096;

function originRef(branchRef: unknown): string {
  if (typeof branchRef !== 'string' || !branchRef.startsWith('refs/heads/'))
    throw invalid();
  return originRefArg(
    `refs/remotes/origin/${branchRef.slice('refs/heads/'.length)}`,
  );
}

function originRefArg(ref: string): string {
  if (
    !ref.startsWith('refs/remotes/origin/') ||
    ref.length > ORIGIN_REF_MAX ||
    !isWorkerGitFactRefShape(ref)
  )
    throw invalid();
  return ref;
}

function revision(value: unknown): string {
  if (!isGitChangeSetRevision(value)) throw invalid();
  return value;
}

function blobPath(value: unknown, os: PlatformOperatingSystem): string {
  if (!isSafeGitBlobPath(value)) throw invalid();
  return os === 'win32' ? value.replace(/\\/g, '/') : value;
}

function blobMaxBytes(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > GIT_BLOB_READ_MAX_BYTES
  )
    throw invalid();
  return value;
}

function changeSetRange(value: unknown): GitChangeSetRange {
  const field = (key: string): unknown => Reflect.get(Object(value), key);
  const kind = field('kind');
  if (kind === 'worktree')
    return Object.freeze({ kind, base: revision(field('base')) });
  if (kind === 'objects') {
    const base = field('base');
    if (typeof base !== 'string' || !GIT_OBJECT_ID_PATTERN.test(base))
      throw invalid();
    return Object.freeze({ kind, base, head: revision(field('head')) });
  }
  throw invalid();
}

const REPOSITORY_COMMANDS: ReadonlyMap<string, RepositoryCommandKind> = new Map<
  GitRepositoryRead['kind'],
  RepositoryCommandKind
>([
  ['symbolic-head', 'git-symbolic-head'],
  ['ref-object', 'git-ref-object'],
  ['origin-ref-object', 'git-origin-ref-object'],
  ['merge-base', 'git-merge-base'],
  ['head-commit', 'git-head-commit'],
  ['branch-refs', 'git-branch-refs'],
  ['common-dir', 'git-common-dir'],
  ['worktree-list', 'git-worktree-list'],
  ['origin-url', 'git-origin-url'],
  ['remote-names', 'git-remote-names'],
  ['hooks-folder', 'git-hooks-folder'],
  ['git-dir', 'git-dir'],
  ['toplevel', 'git-toplevel'],
  ['remote-head', 'git-remote-head'],
  ['origin-head', 'git-origin-head'],
  ['origin-branch', 'git-origin-branch'],
  ['inside-work-tree', 'git-inside-work-tree'],
  ['diff-name-status', 'git-diff-name-status'],
  ['diff-numstat', 'git-diff-numstat'],
  ['path-numstat', 'git-diff-numstat'],
  ['untracked-files', 'git-untracked-files'],
  ['unmerged-files', 'git-unmerged-files'],
  ['object-exists', 'git-object-exists'],
  ['blob-size', 'git-blob-size'],
  ['blob-content', 'git-blob-content'],
]);

function enteredDirectory(os: PlatformOperatingSystem, value: unknown): string {
  if (typeof value !== 'string' || !isHostAbsolute(os, value)) throw invalid();
  return value;
}

function enterArgs(
  os: PlatformOperatingSystem,
  command: { readonly directory?: unknown },
): readonly string[] {
  return command.directory === undefined
    ? []
    : ['-C', enteredDirectory(os, command.directory)];
}

function accountUid(uid: unknown): string {
  if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 0)
    throw invalid();
  return String(uid);
}

export function isHostAbsolute(
  os: PlatformOperatingSystem,
  value: string,
): boolean {
  if (hasNul(value)) return false;
  return os === 'win32'
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?![?.][\\/])[^\\/])/.test(value)
    : path.posix.isAbsolute(value);
}

export function windowsEnvironmentValue(
  environment: GitReadEnvironment,
  name: string,
): string | undefined {
  const upper = name.toUpperCase();
  const [key] = Object.keys(environment)
    .filter((candidate) => candidate.toUpperCase() === upper)
    .sort();
  return key === undefined ? undefined : environment[key];
}

export function searchPath(
  os: PlatformOperatingSystem,
  environment: GitReadEnvironment,
): string | undefined {
  return os === 'win32'
    ? windowsEnvironmentValue(environment, 'PATH')
    : environment.PATH;
}

export function isBareCommand(
  os: PlatformOperatingSystem,
  file: string,
): boolean {
  if (file === '' || file === '.' || file === '..' || hasNul(file))
    return false;
  return os === 'win32' ? !/[\\/:]/.test(file) : !file.includes('/');
}

function windowsPathEntries(value: string): string[] {
  const entries: string[] = [];
  let end = 0;
  while (end < value.length) {
    if (end !== 0 || value.startsWith(';')) end += 1;
    const start = end;
    const quote = value.charAt(start);
    let from = start;
    if (quote === '"' || quote === "'") {
      const close = value.indexOf(quote, start + 1);
      from = close === -1 ? value.length : close;
    }
    const separator = value.indexOf(';', from);
    end = separator === -1 ? value.length : separator;
    if (end === start) continue;
    let entry = value.slice(start, end);
    if (/^["']/.test(entry)) entry = entry.slice(1);
    if (/["']$/.test(entry)) entry = entry.slice(0, -1);
    entries.push(entry);
  }
  return entries;
}

export function searchDirectories(
  os: PlatformOperatingSystem,
  value: string | undefined,
): string[] {
  if (!value) return [];
  const entries = os === 'win32' ? windowsPathEntries(value) : value.split(':');
  return entries.filter((entry) => isHostAbsolute(os, entry));
}

function requireResolvable(
  os: PlatformOperatingSystem,
  plan: GitReadPlan,
): GitReadPlan {
  if (isHostAbsolute(os, plan.file)) return plan;
  if (
    !isBareCommand(os, plan.file) ||
    searchDirectories(os, searchPath(os, plan.env)).length === 0
  )
    throw invalid();
  return plan;
}

function usableSystemRoot(value: string): boolean {
  try {
    windowsExecutable(value, 'taskkill.exe');
    return true;
  } catch {
    return false;
  }
}

export function windowsChildEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  const kept = new Map<string, readonly [string, string]>();
  const entries = Object.entries(environment).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const [key, value] of entries)
    if (!kept.has(key.toUpperCase())) kept.set(key.toUpperCase(), [key, value]);
  for (const key of LIBUV_REQUIRED_KEYS)
    if (!kept.has(key)) kept.set(key, [key, '']);
  const value = (key: string): string => kept.get(key)?.[1] ?? '';
  if (
    searchDirectories('win32', value('PATH')).length === 0 ||
    !usableSystemRoot(value('SYSTEMROOT'))
  )
    throw invalid();
  return Object.freeze(Object.fromEntries(kept.values()));
}

export function validateEnvironment(environment: unknown): GitReadEnvironment {
  if (typeof environment !== 'object' || environment === null) throw invalid();
  const entries = Object.entries(environment);
  for (const [key, value] of entries)
    if (typeof value !== 'string' || key === '' || hasNul(key) || hasNul(value))
      throw invalid();
  return Object.freeze(Object.fromEntries(entries));
}

export function planGitReadCommand(
  os: PlatformOperatingSystem,
  command: GitReadCommand,
  environment: GitReadEnvironment,
  scratch?: string,
): GitReadPlan {
  if (!AVAILABLE[command.kind]?.includes(os))
    throw new GitReadError('unsupported_command');
  const linux = os === 'linux';
  const plan = (
    file: string,
    args: readonly string[],
    { env = environment, ...fields }: Partial<GitReadPlan> = {},
  ): GitReadPlan =>
    requireResolvable(
      os,
      Object.freeze({
        file,
        args: Object.freeze([...args]),
        env: os === 'win32' ? windowsChildEnvironment(env) : env,
        maxBuffer: NODE_DEFAULT_MAX_BUFFER,
        timeoutMs: VALIDATION_TIMEOUT_MS,
        killMode: 'graceful',
        input: undefined,
        ...fields,
      }),
    );
  const repository = (
    { executable: file }: { readonly executable: unknown },
    args: readonly string[],
    {
      timeoutMs,
      maxBuffer = REPOSITORY_MAX_BUFFER,
      killMode = 'graceful',
      env = nonInteractiveEnvironment(environment),
    }: Partial<
      Pick<GitReadPlan, 'timeoutMs' | 'maxBuffer' | 'killMode' | 'env'>
    > = {},
  ): GitReadPlan =>
    plan(executable(file), args, {
      env,
      maxBuffer,
      timeoutMs,
      killMode,
    });
  const changeSet = (
    command: { readonly executable: unknown },
    read: GitChangeSetRead,
  ): GitReadPlan =>
    repository(
      command,
      [
        ...GIT_CHANGE_SET_COMMAND_PREFIX,
        ...gitChangeSetReadArgs(read),
        ...(read.kind === 'diff-name-status' || read.kind === 'diff-numstat'
          ? ['--no-ext-diff']
          : []),
      ],
      {
        maxBuffer: CHANGE_SET_MAX_BUFFER,
        env: changeSetEnvironment(environment),
      },
    );
  switch (command.kind) {
    case 'git-version':
      return plan(
        executable(command.executable),
        ['--version'],
        linux
          ? { env: linuxProbeEnvironment(environment), killMode: 'force' }
          : {},
      );
    case 'git-bare-init-smoke':
      return plan(
        executable(command.executable),
        [
          '-c',
          'init.templateDir=',
          'init',
          '--bare',
          scratchDirectory(os, scratch),
        ],
        { env: bareInitEnvironment(environment), maxBuffer: 8192 },
      );
    case 'git-check-ignore':
      return plan(
        executable(command.executable),
        [
          ...(os === 'win32' &&
          dischargeApplies(command.executable, command.version)
            ? WINDOWS_FSMONITOR_DISCHARGE
            : []),
          'check-ignore',
          '-z',
          '--stdin',
        ],
        {
          maxBuffer: 8 * 1024 * 1024,
          timeoutMs: undefined,
          input: inputBytes(command.input),
        },
      );
    case 'git-ls-files-ignored':
      return plan(
        executable(command.executable),
        [
          ...(os === 'win32' &&
          dischargeApplies(command.executable, command.version)
            ? WINDOWS_FSMONITOR_DISCHARGE
            : []),
          'ls-files',
          '--others',
          '--ignored',
          '--exclude-standard',
          '--directory',
          '-z',
        ],
        { maxBuffer: IGNORED_LISTING_MAX_BUFFER, timeoutMs: undefined },
      );
    case 'xcode-select-print-path':
      return plan('/usr/bin/xcode-select', ['--print-path'], {
        maxBuffer: 4096,
      });
    case 'macos-login-shell-path':
      return plan(
        environment.SHELL || '/bin/zsh',
        ['-lic', 'exec /usr/bin/printf \'%s\\n\' "$PATH"'],
        { timeoutMs: LOGIN_SHELL_TIMEOUT_MS, killMode: 'force' },
      );
    case 'linux-login-shell-path':
      return plan(
        linuxShell(command.shell),
        ['-lic', `exec /usr/bin/printf '${LINUX_PATH_MARKER}%s\\n' "$PATH"`],
        {
          env: linuxProbeEnvironment(environment),
          maxBuffer: 64 * 1024,
          timeoutMs: LOGIN_SHELL_TIMEOUT_MS,
          killMode: 'force',
        },
      );
    case 'getent-passwd':
      return plan('/usr/bin/getent', ['passwd', accountUid(command.uid)], {
        env: linuxProbeEnvironment(environment),
        maxBuffer: 16 * 1024,
        timeoutMs: GETENT_TIMEOUT_MS,
        killMode: 'force',
      });
    case 'where-git':
      return plan('where.exe', ['git']);
    case 'where-winget':
      return plan('where.exe', ['winget']);
    case 'git-symbolic-head':
      return repository(command, ['symbolic-ref', '--quiet', 'HEAD'], {
        timeoutMs: 5000,
      });
    case 'git-ref-object': {
      const { prefix, env } = isolatedRefOptions(command.isolated, environment);
      return repository(
        command,
        [
          ...prefix,
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${factRef(command.ref)}^{object}`,
        ],
        { timeoutMs: 5000, ...(env && { env }) },
      );
    }
    case 'git-origin-ref-object':
      return repository(
        command,
        [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${originRefArg(command.ref)}^{object}`,
        ],
        { timeoutMs: 5000 },
      );
    case 'git-merge-base': {
      const { prefix, env } = isolatedRefOptions(command.isolated, environment);
      return repository(
        command,
        [...prefix, 'merge-base', '--', factRef(command.ref), 'HEAD'],
        { timeoutMs: command.timeoutMs ?? 5000, ...(env && { env }) },
      );
    }
    case 'git-branch-refs':
      return repository(command, [
        'for-each-ref',
        '--format=%(refname)%09%(refname:short)%(HEAD)',
        'refs/heads/',
        'refs/remotes/origin/',
      ]);
    case 'git-head-commit':
      return repository(
        command,
        ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
        {
          timeoutMs: 2000,
          maxBuffer: 4096,
        },
      );
    case 'git-common-dir':
      return repository(command, ['rev-parse', '--git-common-dir']);
    case 'git-worktree-list':
      return repository(command, ['worktree', 'list', '--porcelain']);
    case 'git-origin-url':
      return repository(command, ['remote', 'get-url', 'origin']);
    case 'git-remote-names':
      return repository(command, ['remote']);
    case 'git-hooks-folder':
      return repository(command, ['rev-parse', '--git-path', 'hooks']);
    case 'git-dir':
    case 'git-toplevel':
      return repository(
        command,
        [
          ...enterArgs(os, command),
          'rev-parse',
          command.kind === 'git-dir' ? '--git-dir' : '--show-toplevel',
        ],
        command.directory === undefined
          ? {}
          : { env: enteredEnvironment(environment) },
      );
    case 'git-remote-head': {
      const silent = command.silent === true || command.isolated === true;
      return repository(
        command,
        [
          ...(command.isolated === true ? GIT_CHANGE_SET_COMMAND_PREFIX : []),
          ...(silent ? ['-c', 'core.askPass='] : []),
          'ls-remote',
          '--symref',
          'origin',
          'HEAD',
        ],
        {
          timeoutMs: DEFAULT_BRANCH_TIMEOUT_MS,
          killMode: 'force',
          ...(silent && { env: withoutAskpass(environment) }),
        },
      );
    }
    case 'git-origin-head': {
      const { prefix, env } = isolatedRefOptions(command.isolated, environment);
      return repository(
        command,
        [...prefix, 'symbolic-ref', 'refs/remotes/origin/HEAD'],
        {
          timeoutMs: DEFAULT_BRANCH_TIMEOUT_MS,
          killMode: 'force',
          ...(env && { env }),
        },
      );
    }
    case 'git-origin-branch': {
      const { prefix, env } = isolatedRefOptions(command.isolated, environment);
      return repository(
        command,
        [
          ...prefix,
          'rev-parse',
          '--verify',
          `refs/remotes/origin/${conventionalBranch(command.branch)}`,
        ],
        { timeoutMs: DEFAULT_BRANCH_TIMEOUT_MS, ...(env && { env }) },
      );
    }
    case 'git-inside-work-tree':
      return repository(command, ['rev-parse', '--is-inside-work-tree'], {
        timeoutMs: HEALTH_TIMEOUT_MS,
        maxBuffer: NODE_DEFAULT_MAX_BUFFER,
      });
    case 'git-review-read': {
      const read = parseGitReviewFingerprintRead(command.read);
      if (read === undefined) throw invalid();
      if (read.kind === 'split-base-contains')
        return repository(
          command,
          [
            ...GIT_ACTIVITY_OBJECT_READ_PREFIX,
            ...splitBaseContainsSubcommand(read),
          ],
          {
            ...reviewReadOptions(read, environment),
            env: blobReadEnvironment(environment),
          },
        );
      return repository(
        command,
        gitReviewFingerprintReadArgs(read),
        reviewReadOptions(read, environment),
      );
    }
    case 'git-blob-size':
      return repository(
        command,
        [
          ...GIT_ACTIVITY_OBJECT_READ_PREFIX,
          'cat-file',
          '-s',
          '--end-of-options',
          `${revision(command.revision)}:${blobPath(command.filePath, os)}`,
        ],
        {
          maxBuffer: 256,
          env: blobReadEnvironment(environment),
          killMode: 'force',
        },
      );
    case 'git-blob-content':
      return plan(
        executable(command.executable),
        [
          ...GIT_ACTIVITY_OBJECT_READ_PREFIX,
          'cat-file',
          'blob',
          '--end-of-options',
          `${revision(command.revision)}:${blobPath(command.filePath, os)}`,
        ],
        {
          env: blobReadEnvironment(environment),
          maxBuffer: blobMaxBytes(command.maxBytes),
          timeoutMs: undefined,
          killMode: 'force',
          binary: true,
          truncateOnMaxBuffer: command.truncateAtMaxBytes === true,
        },
      );
    case 'git-diff-numstat':
      if (command.filePath !== undefined)
        return repository(
          command,
          [
            ...GIT_ACTIVITY_OBJECT_READ_PREFIX,
            '--literal-pathspecs',
            'diff',
            ...gitChangeSetRangeArgs(changeSetRange(command.range)),
            '--numstat',
            '-z',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--',
            blobPath(command.filePath, os),
          ],
          {
            maxBuffer: 16 * 1024,
            env: blobReadEnvironment(environment),
            killMode: 'force',
          },
        );
      return changeSet(command, changeSetReadOf(command));
    default:
      return changeSet(command, changeSetReadOf(command));
  }
}

type ChangeSetCommand = Extract<
  GitReadCommand,
  {
    kind:
      | 'git-diff-name-status'
      | 'git-diff-numstat'
      | 'git-untracked-files'
      | 'git-unmerged-files'
      | 'git-object-exists';
  }
>;

function changeSetReadOf(command: ChangeSetCommand): GitChangeSetRead {
  switch (command.kind) {
    case 'git-diff-name-status':
      return {
        kind: 'diff-name-status',
        range: changeSetRange(command.range),
      };
    case 'git-diff-numstat':
      return { kind: 'diff-numstat', range: changeSetRange(command.range) };
    case 'git-untracked-files':
      return { kind: 'untracked-files' };
    case 'git-unmerged-files':
      return { kind: 'unmerged-files' };
    case 'git-object-exists':
      return { kind: 'object-exists', object: revision(command.object) };
  }
}
