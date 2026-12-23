import { CanopyOperationError } from '../../runtime/errors';
import type { GitChildEnvironment } from './repository-reads';

export {
  isSafeWorkerGitRelativePath,
  isSafeWorkerGitRemoteUrl,
  WORKER_GIT_CHECKOUT_MAX_PATHS,
  WORKER_GIT_PATCH_MAX_CHARS,
} from '@canopy/protocol/canopy-core';

/**
 * The fixed commands the `worker.git` mutations run through a Git write host,
 * beyond the read host's repository reads. Each names one command; nothing
 * else is expressible. Values are branch names, start points, object IDs,
 * commit messages and a host-local credential audience key, never argv.
 * Merge-worktree paths come only from trusted host resolution.
 */
export type GitRepositoryWrite =
  /** `status --porcelain --untracked-files=normal` */
  | { readonly kind: 'status' }
  /** `show-ref --verify --quiet refs/heads/<branch>` */
  | { readonly kind: 'local-branch'; readonly branch: string }
  /** `show-ref --verify --quiet refs/remotes/origin/<branch>` */
  | { readonly kind: 'remote-branch'; readonly branch: string }
  | {
      readonly kind: 'catalog-branch-tip';
      readonly branch: string;
      readonly remote: boolean;
    }
  | { readonly kind: 'branch-tracking-config' }
  /**
   * `fetch --no-tags origin refs/heads/<branch>:refs/remotes/origin/<branch>`,
   * non-interactive and bounded at 10 seconds, which contacts `origin`.
   */
  | { readonly kind: 'fetch-origin-branch'; readonly branch: string }
  /**
   * `fetch origin`, as main's worktree repair fetches before reading branch
   * facts, within the origin fetch refspec; non-interactive and bounded at
   * 10 seconds (CAN-10303). With `askpass: 'off'`, which the admission's
   * existing-branch check (CAN-10863) and an origin base's resolution
   * (CAN-10904) set, no askpass helper runs, as main's same fetches run.
   */
  | {
      readonly kind: 'fetch-origin-bounded';
      readonly prune?: true;
      readonly askpass?: 'off';
    }
  /** `check-ref-format --branch <name>` */
  | { readonly kind: 'check-branch-name'; readonly name: string }
  /** `for-each-ref --format=%(refname) refs/heads/<name>/` */
  | { readonly kind: 'local-branches-under'; readonly name: string }
  /** `rev-parse --abbrev-ref HEAD` */
  | { readonly kind: 'current-branch' }
  /** `symbolic-ref --quiet HEAD` */
  | { readonly kind: 'symbolic-head' }
  /** Effect: `checkout <branch>`; never killed once started. */
  | { readonly kind: 'checkout'; readonly branch: string }
  /** Effect: `checkout -b <name> <startPoint>`; never killed once started. */
  | {
      readonly kind: 'checkout-new-branch' | 'prepare-new-branch';
      readonly name: string;
      readonly startPoint: string;
    }
  /** Effect: `branch -m <name>`; never killed once started. */
  | { readonly kind: 'rename-current-branch'; readonly name: string }
  /** Effect: `branch -d <branch>`; never killed once started. */
  | { readonly kind: 'delete-branch'; readonly branch: string }
  /** Effect: `branch -D <branch>`; never killed once started. */
  | { readonly kind: 'force-delete-branch'; readonly branch: string }
  /**
   * Effect: `-c core.abbrev=<hashLength> branch -D <branch>` in the C
   * locale, so its output names the full object id it deleted (CAN-10710);
   * never killed once started.
   */
  | {
      readonly kind: 'force-delete-branch-reporting';
      readonly branch: string;
      readonly hashLength: 40 | 64;
    }
  /**
   * Effect: `branch --no-track <branch> <commit>`, which Git refuses when
   * the branch exists (CAN-10710); never killed once started.
   */
  | {
      readonly kind: 'create-branch-at';
      readonly branch: string;
      readonly commit: string;
    }
  /**
   * Effect: `update-ref -d refs/heads/<branch> <tip>`, `tip` a full object
   * ID; never killed once started.
   */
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
  /**
   * Pushes exactly `headSha` to `branch` on origin, never whatever HEAD is
   * by then (CAN-6869). The key binds the daemon's recipient lease to this
   * dispatch.
   */
  | {
      readonly kind: 'push-head';
      readonly key: string;
      readonly branch: string;
      readonly headSha: string;
    }
  /** Tracks `origin/<branch>` from the local branch after its push. */
  | { readonly kind: 'set-upstream'; readonly branch: string }
  | GitRepositoryMergeWrite
  | {
      readonly kind: 'worktree-add';
      readonly path: string;
      readonly branch: string;
      readonly create: boolean;
      readonly startPoint: string | null;
      /** `--track`: the new branch tracks its start point (CAN-9221). */
      readonly track?: boolean;
      /** `--no-guess-remote`: never create a branch from a remote one (CAN-9221). */
      readonly noGuessRemote?: boolean;
    }
  | { readonly kind: 'worktree-remove'; readonly path: string }
  | { readonly kind: 'worktree-prune' }
  /**
   * CAN-9912, a repository shadow's checkout: hooks off,
   * `worktree add --detach -- <path> refs/remotes/origin/<branch>`.
   */
  | {
      readonly kind: 'shadow-worktree-add';
      readonly path: string;
      readonly branch: string;
    }
  /** CAN-9912: hooks off, `checkout --detach refs/remotes/origin/<branch>`. */
  | { readonly kind: 'shadow-checkout-detached'; readonly branch: string }
  | GitRepositoryCheckoutWrite;

/**
 * The fixed commands `worker.git.fetch` and `worker.git.pull` run (CAN-5517).
 * None is bounded or killed once started.
 */
export type GitRepositorySyncWrite =
  /** `fetch --prune origin`, or `fetch origin`; contacts `origin`. */
  | { readonly kind: 'fetch-origin'; readonly prune: boolean }
  /** Effect: `pull --ff-only origin <branch>`; contacts `origin`. */
  | { readonly kind: 'pull-fast-forward'; readonly branch: string }
  /** Effect: `pull --rebase --autostash origin <branch>`; contacts `origin`. */
  | { readonly kind: 'pull-rebase'; readonly branch: string }
  /** `rev-parse --git-path <name>`, for a rebase's state directory. */
  | {
      readonly kind: 'rebase-state-path';
      readonly name: 'rebase-merge' | 'rebase-apply';
    }
  /** `stash list` */
  | { readonly kind: 'stash-list' }
  /** `status --porcelain=v1` */
  | { readonly kind: 'porcelain-status' };

/**
 * Why a Git write exited non-zero, classified on the write host from Git's
 * own output (CAN-7113). Git's text never leaves the host; only this does.
 */
export type GitRepositoryWriteFailureReason =
  | 'authFailed'
  | 'nonFastForward'
  | 'hookRejected'
  | 'nothingToCommit'
  | 'gpgFailed'
  | 'other';

/** A command that ran to its end; its exit status is the caller's to judge. */
export interface GitRepositoryWriteOutput {
  readonly exitCode: number;
  /** Untrimmed. */
  readonly stdout: string;
  /** A non-zero exit only: why Git failed. */
  readonly failure?: GitRepositoryWriteFailureReason;
  /** A failed fetch whose origin Git could not reach or open. */
  readonly originUnavailable?: boolean;
  /**
   * Bounded diagnostic output for a failed local `commit-message` command
   * only (such as pre-commit hook lint output). Absent for every other write
   * command, which stays strictly value-free per CAN-7113.
   */
  readonly commitOutput?: string;
}

/**
 * The value-free facts a failure carries: the classified `gitFailure` and Git's
 * exit code, an allowlisted signal name, a spawn's allowlisted errno, or the
 * commit phase (`precondition`, `stage`, `commit`) where the write failed. A
 * failed local `commit-message` may also carry a bounded `commitOutput`
 * excerpt for the desktop pre-commit failure hook and user-facing error.
 */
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
  /** The request was cancelled before Git was launched (CAN-9912). */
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

/** Fixed, value-free text: no paths, arguments or Git output. */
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

/** Returns a shallow copy of write-failure details without `commitOutput`. */
export function omitCommitOutput(
  details: GitRepositoryWriteFailureDetails,
): GitRepositoryWriteFailureDetails {
  const copy: {
    -readonly [K in keyof GitRepositoryWriteFailureDetails]: GitRepositoryWriteFailureDetails[K];
  } = { ...details };
  delete copy.commitOutput;
  return copy;
}

/** The `exit_status` failure of a command that ran and exited non-zero. */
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

/** A write-host failure's value-free details, as an error payload field. */
export function gitWriteDetailsOf(error: unknown): {
  readonly details?: GitRepositoryWriteFailureDetails;
} {
  return error instanceof GitRepositoryWriteError && error.details
    ? { details: { ...error.details } }
    : {};
}

/**
 * A write-host failure with details as the `internal` answer the dispatcher
 * gave it before, now carrying those value-free details; anything else is
 * returned unchanged. The host error stays the runtime cause, so in-process
 * projections still rethrow it.
 */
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

/**
 * Runs one {@link GitRepositoryWrite} in a trusted absolute directory. It
 * takes no signal: a started command runs to its end, and only the bounded
 * fetch is stopped at its timeout. `environment` is the request's forwarded
 * child environment (CAN-5496), used in place of the host's own for this
 * command only; undefined keeps the host's startup snapshot. Rejects with a
 * {@link GitRepositoryWriteError} when the command cannot run.
 */
export interface GitRepositoryWritePort {
  /**
   * `signal` is the request's cancellation (CAN-9912). It is checked last,
   * immediately before Git is launched, so a cancelled request starts no
   * command; a launched one still drains.
   */
  run(
    this: void,
    write: GitRepositoryWrite,
    cwd: string,
    environment?: GitChildEnvironment,
    signal?: AbortSignal,
  ): Promise<GitRepositoryWriteOutput>;
}

/**
 * CAN-9905: whether a request's forwarded environment asks for Git Credential
 * Manager's own sign-in prompt: it names `GCM_INTERACTIVE` (in any case) and
 * every spelling is exactly `auto`. Only the desktop's proven peer may send
 * these writes, and its route asks only on Windows. The write host honors it
 * only on Windows and never for a bounded command; the startup environment
 * never asks.
 */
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

/** CAN-5884: fixed local-base merge commands; all run without a signal or timeout. */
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

/**
 * CAN-9912: fixed checkout, snapshot, turn-ref, patch, and remote-attach
 * commands for the remaining daemon Git write operations.
 */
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
      readonly mode: 'index' | 'three-way';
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
  /**
   * Effect (CAN-9912): `remote set-head origin -- <branch>`, the local
   * origin/HEAD repair a remote-verified default earns; no network.
   */
  | { readonly kind: 'remote-set-head'; readonly branch: string };
