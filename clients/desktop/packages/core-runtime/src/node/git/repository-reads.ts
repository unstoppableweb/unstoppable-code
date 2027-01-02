export {
  isWorkerGitFactRef,
  isWorkerGitFactRefShape,
} from '@canopy/protocol/canopy-core';
import type { GitIgnoreHostFailureCode } from '../filesystem/read-only-directory-inputs';
import type { GitChangeSetRange, GitChangeSetRead } from './change-set';
import type { GitReviewFingerprintRead } from './review-fingerprint-reads';

export const GIT_BLOB_READ_MAX_BYTES = 6 * 1024 * 1024;

export function isSafeGitBlobPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    /[\0\r\n]/.test(value) ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  const segments = value.split(/[\\/]+/);
  return (
    segments.length > 0 &&
    segments.every(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    )
  );
}

export type GitBlobRead =
  | {
      readonly kind: 'blob-size';
      readonly revision: string;
      readonly filePath: string;
    }
  | {
      readonly kind: 'blob-content';
      readonly revision: string;
      readonly filePath: string;
      readonly maxBytes: number;
      readonly truncateAtMaxBytes: boolean;
    };

export const GIT_CONVENTIONAL_DEFAULT_BRANCHES = [
  'main',
  'master',
  'develop',
] as const;

export type GitConventionalDefaultBranch =
  (typeof GIT_CONVENTIONAL_DEFAULT_BRANCHES)[number];

export type GitIsolatedRead = true;

export type GitRepositoryRead =
  | { readonly kind: 'head-commit' }
  | { readonly kind: 'branch-refs' }
  | { readonly kind: 'common-dir' }
  | { readonly kind: 'worktree-list' }
  | { readonly kind: 'origin-url' }
  | { readonly kind: 'remote-names' }
  | { readonly kind: 'git-dir'; readonly directory?: string }
  | { readonly kind: 'toplevel'; readonly directory?: string }
  | { readonly kind: 'hooks-folder' }
  | {
      readonly kind: 'remote-head';
      readonly silent?: true;
      readonly isolated?: true;
    }
  | { readonly kind: 'origin-head'; readonly isolated?: GitIsolatedRead }
  | {
      readonly kind: 'origin-branch';
      readonly branch: GitConventionalDefaultBranch;
      readonly isolated?: GitIsolatedRead;
    }
  | { readonly kind: 'inside-work-tree' }
  | GitReviewFingerprintRead
  | { readonly kind: 'symbolic-head' }
  | {
      readonly kind: 'ref-object';
      readonly ref: string;
      readonly isolated?: GitIsolatedRead;
    }
  | { readonly kind: 'origin-ref-object'; readonly branchRef: string }
  | {
      readonly kind: 'merge-base';
      readonly ref: string;
      readonly timeoutMs?: 15_000;
      readonly isolated?: GitIsolatedRead;
    }
  | GitChangeSetRead
  | {
      readonly kind: 'path-numstat';
      readonly range: GitChangeSetRange;
      readonly filePath: string;
    }
  | GitBlobRead;

export interface GitRepositoryBlobReadRequest {
  readonly cwd: string;
  readonly read: Extract<GitBlobRead, { readonly kind: 'blob-content' }>;
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  readonly signal: AbortSignal;
  readonly environment?: GitChildEnvironment;
}

export interface GitRepositoryBlobReadResult {
  readonly data: Buffer;
  readonly truncated: boolean;
}

export interface GitRepositoryReadRequest {
  readonly cwd: string;
  readonly read: GitRepositoryRead;
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  readonly signal: AbortSignal;
  readonly environment?: GitChildEnvironment;
}

export type GitChildEnvironment = Readonly<Record<string, string>>;

export interface GitRepositoryReadInvocation {
  readonly signal: AbortSignal;
  readonly environment: GitChildEnvironment | undefined;
}

const GIT_REPOSITORY_READ_FAILURE_MESSAGES: Record<
  GitIgnoreHostFailureCode,
  string
> = {
  git_unavailable: 'Git is unavailable.',
  selection_rejected: 'The selected Git executable cannot be accessed.',
  invalid_request: 'The Git repository read was rejected.',
  environment_invalid: 'The Git host environment is invalid.',
  unsupported_command: 'The Git command is not supported on this host.',
  timeout: 'Git timed out.',
  deadline_exceeded: 'The Git repository read deadline was exceeded.',
  output_limit: 'Git output exceeded its limit.',
  exit_status: 'Git exited with an unexpected status.',
  cleanup_unconfirmed: 'Git process cleanup could not be confirmed.',
  stopped: 'The Git host stopped.',
};

export class GitRepositoryReadError extends Error {
  readonly code: GitIgnoreHostFailureCode;
  readonly exitCode: number | null | undefined;
  readonly lazyFetchBlocked: boolean;
  readonly expired: 'timeout' | 'deadline_exceeded' | undefined;
  readonly directoryUnentered: boolean;
  readonly notGitRepository: boolean;

  constructor(
    code: GitIgnoreHostFailureCode,
    detail: {
      readonly exitCode?: number | null;
      readonly lazyFetchBlocked?: boolean;
      readonly directoryUnentered?: boolean;
      readonly notGitRepository?: boolean;
      readonly expired?: 'timeout' | 'deadline_exceeded';
    } = {},
  ) {
    super(GIT_REPOSITORY_READ_FAILURE_MESSAGES[code]);
    this.name = 'GitRepositoryReadError';
    this.code = code;
    this.exitCode = code === 'exit_status' ? detail.exitCode : undefined;
    this.lazyFetchBlocked =
      code === 'exit_status' && detail.lazyFetchBlocked === true;
    this.expired = code === 'cleanup_unconfirmed' ? detail.expired : undefined;
    this.directoryUnentered =
      code === 'exit_status' && detail.directoryUnentered === true;
    this.notGitRepository =
      code === 'exit_status' && detail.notGitRepository === true;
  }
}

export type GitExecutableSelectionOrigin =
  | 'saved'
  | 'override'
  | 'discovery-cache'
  | 'login-path'
  | 'system'
  | 'discovered'
  | 'unvalidated';

export type GitExecutableSelectionFacts = (
  | {
      readonly ready: true;
      readonly version: string | null;
      readonly path?: string | null;
      readonly origin: GitExecutableSelectionOrigin;
      readonly override: boolean;
    }
  | {
      readonly ready: false;
      readonly code: GitIgnoreHostFailureCode;
      readonly explicit: boolean;
    }
) & {
  readonly wingetAvailable?: boolean;
};

export interface GitExecutableSelectionRequest {
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  readonly recheck: boolean;
  readonly signal: AbortSignal;
}

export interface GitRepositoryReadPort {
  readRepository(
    this: void,
    request: GitRepositoryReadRequest,
  ): Promise<string>;
  readRepositoryBytes?(
    this: void,
    request: GitRepositoryBlobReadRequest,
  ): Promise<GitRepositoryBlobReadResult>;
  selectExecutable(
    this: void,
    request: GitExecutableSelectionRequest,
  ): Promise<GitExecutableSelectionFacts>;
}

export interface GitRepositoryReader {
  read(
    this: void,
    read: GitRepositoryRead,
    cwd: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string>;
  readBlob?(
    this: void,
    read: Extract<GitBlobRead, { readonly kind: 'blob-content' }>,
    cwd: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<GitRepositoryBlobReadResult>;
  selectExecutable(
    this: void,
    request: { readonly recheck: boolean; readonly signal: AbortSignal },
  ): Promise<GitExecutableSelectionFacts>;
}
