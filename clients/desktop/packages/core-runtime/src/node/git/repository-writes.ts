import { CanopyOperationError } from '../../runtime/errors';
import type { GitCheckoutDirectories } from './git-common-dir-key';
import type { GitChildEnvironment } from './repository-reads';

export {
  isSafeWorkerGitRelativePath,
  isSafeWorkerGitRemoteUrl,
  WORKER_GIT_CHECKOUT_MAX_PATHS,
  WORKER_GIT_PATCH_MAX_CHARS,
} from '@canopy/protocol/canopy-core';

export const SESSION_LARGE_PATCH_MAX_BYTES = 32 * 1024 * 1024;

export type GitRepositoryWrite =
  | {
      readonly kind:
        | 'session-diff'
        | 'session-untracked'
        | 'session-ahead'
        | 'session-state'
        | 'session-refs';
    }
  | { readonly kind: 'session-new-file'; readonly path: string }
  | {
      readonly kind: 'session-index-modes';
      readonly paths: readonly string[];
    }
  | {
      readonly kind: 'session-large-patch';
      readonly patch: string;
      readonly step: 'check' | 'apply';
    }
  | { readonly kind: 'status' }
  | { readonly kind: 'local-branch'; readonly branch: string }
  | { readonly kind: 'remote-branch'; readonly branch: string }
  | {
      readonly kind: 'catalog-branch-tip';
      readonly branch: string;
      readonly remote: boolean;
    }
  | { readonly kind: 'branch-tracking-config' }
  | { readonly kind: 'fetch-origin-branch'; readonly branch: string }
  | {
      readonly kind: 'fetch-origin-bounded';
      readonly prune?: true;
      readonly askpass?: 'off';
    }
  | { readonly kind: 'check-branch-name'; readonly name: string }
  | { readonly kind: 'local-branches-under'; readonly name: string }
  | { readonly kind: 'current-branch' }
  | { readonly kind: 'symbolic-head' }
  | { readonly kind: 'checkout'; readonly branch: string }
  | {
      readonly kind: 'checkout-new-branch' | 'prepare-new-branch';
      readonly name: string;
      readonly startPoint: string;
    }
  | { readonly kind: 'rename-current-branch'; readonly name: string }
  | { readonly kind: 'delete-branch'; readonly branch: string }
  | { readonly kind: 'force-delete-branch'; readonly branch: string }
  | {
      readonly kind: 'force-delete-branch-reporting';
      readonly branch: string;
      readonly hashLength: 40 | 64;
    }
  | {
      readonly kind: 'create-branch-at';
      readonly branch: string;
      readonly commit: string;
    }
  | {
      readonly kind: 'delete-branch-ref';
      readonly branch: string;
      readonly tip: string;
    }
  | GitRepositorySyncWrite
  | { readonly kind: 'head-sha' }
  | { readonly kind: 'tracking-head-sha'; readonly branch: string }
  | { readonly kind: 'stage-all' }
  | { readonly kind: 'commit-message'; readonly message: string }
  | {
      readonly kind: 'push-head';
      readonly key: string;
      readonly branch: string;
      readonly headSha: string;
    }
  | { readonly kind: 'set-upstream'; readonly branch: string }
  | GitRepositoryMergeWrite
  | {
      readonly kind: 'worktree-add';
      readonly path: string;
      readonly branch: string;
      readonly create: boolean;
      readonly startPoint: string | null;
      readonly track?: boolean;
      readonly noGuessRemote?: boolean;
    }
  | {
      readonly kind: 'worktree-remove';
      readonly path: string;
      readonly force?: false;
    }
  | { readonly kind: 'worktree-prune' }
  | {
      readonly kind: 'shadow-worktree-add';
      readonly path: string;
      readonly branch: string;
    }
  | { readonly kind: 'shadow-checkout-detached'; readonly branch: string }
  | GitRepositoryCheckoutWrite;

export type GitRepositorySyncWrite =
  | { readonly kind: 'fetch-origin'; readonly prune: boolean }
  | { readonly kind: 'pull-fast-forward'; readonly branch: string }
  | { readonly kind: 'pull-rebase'; readonly branch: string }
  | {
      readonly kind: 'rebase-state-path';
      readonly name: 'rebase-merge' | 'rebase-apply';
    }
  | { readonly kind: 'stash-list' }
  | { readonly kind: 'porcelain-status' };

export type GitRepositoryWriteFailureReason =
  | 'authFailed'
  | 'nonFastForward'
  | 'hookRejected'
  | 'nothingToCommit'
  | 'gpgFailed'
  | 'other';

export interface GitRepositoryWriteOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly failure?: GitRepositoryWriteFailureReason;
  readonly originUnavailable?: boolean;
  readonly commitOutput?: string;
}

type GitRepositoryWriteFailureDetails = {
  readonly gitFailure?: GitRepositoryWriteFailureReason;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly errno?: string;
  readonly stage?: 'spawn';
  readonly phase?: 'precondition' | 'stage' | 'commit';
  readonly commitOutput?: string;
};

export type GitRepositoryWriteFailureCode =
  | 'git_unavailable'
  | 'invalid_request'
  | 'unsupported_command'
  | 'timeout'
  | 'exit_status'
  | 'stopped'
  | 'cancelled';

const GIT_REPOSITORY_WRITE_FAILURE_MESSAGES: Record<
  GitRepositoryWriteFailureCode,
  string
> = {
  git_unavailable: 'Git is unavailable.',
  invalid_request: 'The Git command was rejected.',
  unsupported_command: 'The Git command is not supported on this host.',
  timeout: 'Git timed out.',
  exit_status: 'Git exited with an unexpected status.',
  stopped: 'The Git host stopped.',
  cancelled: 'The Git command was cancelled before it started.',
};

export class GitRepositoryWriteError extends Error {
  readonly code: GitRepositoryWriteFailureCode;
  readonly details: GitRepositoryWriteFailureDetails | undefined;

  constructor(
    code: GitRepositoryWriteFailureCode,
    details?: GitRepositoryWriteFailureDetails,
    cause?: unknown,
  ) {
    super(GIT_REPOSITORY_WRITE_FAILURE_MESSAGES[code]);
    this.name = 'GitRepositoryWriteError';
    this.code = code;
    this.details = details;
    if (cause !== undefined) Object.assign(this, { cause });
  }
}

export function omitCommitOutput(
  details: GitRepositoryWriteFailureDetails,
): GitRepositoryWriteFailureDetails {
  const copy: {
    -readonly [
      K in keyof GitRepositoryWriteFailureDetails
    ]: GitRepositoryWriteFailureDetails[K];
  } = { ...details };
  delete copy.commitOutput;
  return copy;
}

export function gitWriteExitError(
  output: GitRepositoryWriteOutput,
): GitRepositoryWriteError {
  return new GitRepositoryWriteError('exit_status', {
    gitFailure: output.failure ?? 'other',
    exitCode: output.exitCode,
    ...(output.commitOutput !== undefined && {
      commitOutput: output.commitOutput,
    }),
  });
}

export function gitWriteDetailsOf(error: unknown): {
  readonly details?: GitRepositoryWriteFailureDetails;
} {
  return error instanceof GitRepositoryWriteError && error.details
    ? { details: { ...error.details } }
    : {};
}

export function gitWriteOperationError(error: unknown): unknown {
  const { details } = gitWriteDetailsOf(error);
  if (details === undefined) return error;
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The operation failed.',
      details,
      retry: { kind: 'never' },
    },
    error,
  );
}

export interface GitRepositoryWritePort {
  run(
    this: void,
    write: GitRepositoryWrite,
    cwd: string,
    environment?: GitChildEnvironment,
    signal?: AbortSignal,
    directories?: GitCheckoutDirectories,
  ): Promise<GitRepositoryWriteOutput>;
}

export function requestsGitCredentialSignIn(
  environment: GitChildEnvironment | undefined,
): boolean {
  if (environment === undefined) return false;
  let named = false;
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() !== 'GCM_INTERACTIVE') continue;
    if (value !== 'auto') return false;
    named = true;
  }
  return named;
}

export type GitRepositoryMergeWrite =
  | { readonly kind: 'merge-worktree-list' }
  | {
      readonly kind: 'merge-worktree-add';
      readonly path: string;
      readonly branch: string;
    }
  | { readonly kind: 'merge-worktree-remove'; readonly path: string }
  | { readonly kind: 'merge-local'; readonly branch: string }
  | { readonly kind: 'merge-abort' }
  | { readonly kind: 'merge-head' };

export type GitRepositoryCheckoutWrite =
  | {
      readonly kind: 'restore-from-head';
      readonly paths: readonly string[];
    }
  | {
      readonly kind: 'remove-paths';
      readonly paths: readonly string[];
    }
  | {
      readonly kind: 'checkout-paths-from-ref';
      readonly ref: string;
      readonly paths: readonly string[];
    }
  | {
      readonly kind: 'reset-hard';
      readonly ref: string;
      readonly disableHooks?: boolean;
    }
  | {
      readonly kind: 'clean-fd';
      readonly disableHooks?: boolean;
    }
  | {
      readonly kind: 'delete-head-ref';
      readonly disableHooks?: boolean;
    }
  | {
      readonly kind: 'read-tree-empty';
      readonly disableHooks?: boolean;
    }
  | {
      readonly kind: 'read-tree-reset';
      readonly treeSha: string;
      readonly disableHooks?: boolean;
    }
  | {
      readonly kind: 'update-turn-ref';
      readonly namespace: 'trees' | 'pairs';
      readonly workspaceId: string;
      readonly storageKey: string;
      readonly refSuffix: string;
      readonly treeSha: string;
    }
  | {
      readonly kind: 'apply-patch';
      readonly patch: string;
      readonly mode: 'index' | 'three-way' | 'reverse';
      readonly unidiffZero?: boolean;
    }
  | { readonly kind: 'unmerged-files' }
  | { readonly kind: 'remote-get-origin-url' }
  | { readonly kind: 'remote-add-origin'; readonly remoteUrl: string }
  | { readonly kind: 'remote-remove-origin' }
  | { readonly kind: 'rev-list-head-count' }
  | {
      readonly kind: 'pull-origin-allow-unrelated';
      readonly branch: string;
      readonly strategy: 'theirs' | 'ours';
    }
  | {
      readonly kind: 'push-origin-upstream';
      readonly targetBranch?: string;
    }
  | { readonly kind: 'remote-symbolic-head' }
  | { readonly kind: 'ls-remote-symref-head' }
  | { readonly kind: 'remote-set-head'; readonly branch: string };
