export {
  isWorkerGitFactRef,
  isWorkerGitFactRefShape,
} from '@canopy/protocol/canopy-core';
import type { GitIgnoreHostFailureCode } from '../filesystem/read-only-directory-inputs';
import type { GitChangeSetRange, GitChangeSetRead } from './change-set';
import type { GitReviewFingerprintRead } from './review-fingerprint-reads';

/** Maximum single Git blob read allowed by the read-only Git host (6 MiB). */
export const GIT_BLOB_READ_MAX_BYTES = 6 * 1024 * 1024;

/**
 * A repository-relative path safe to pass to `git cat-file <rev>:<path>`:
 * non-empty, <= 4096 chars, no NUL/CR/LF, not absolute, no `..` segments.
 */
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

/**
 * Read-only object-database blob queries for activity file diffs (CAN-9912):
 * never touch the working tree, never invoke diff/textconv/filters/fsmonitor,
 * and disable lazy fetches (`GIT_NO_LAZY_FETCH=1`).
 */
export type GitBlobRead =
  /** `cat-file -s --end-of-options <revision>:<filePath>` */
  | {
      readonly kind: 'blob-size';
      readonly revision: string;
      readonly filePath: string;
    }
  /** `cat-file blob --end-of-options <revision>:<filePath>` */
  | {
      readonly kind: 'blob-content';
      readonly revision: string;
      readonly filePath: string;
      readonly maxBytes: number;
      readonly truncateAtMaxBytes: boolean;
    };

/** The conventional default branches, checked in this order. */
export const GIT_CONVENTIONAL_DEFAULT_BRANCHES = [
  'main',
  'master',
  'develop',
] as const;

export type GitConventionalDefaultBranch =
  (typeof GIT_CONVENTIONAL_DEFAULT_BRANCHES)[number];

/**
 * The fixed repository reads the `worker.git.*` queries run through a
 * read-only Git host. Each names one command; nothing else is expressible.
 */
/**
 * CAN-9912: an activity diff's ref read runs isolated: fsmonitor off, lazy
 * fetch off and no askpass variable, so a partial clone's missing object fails
 * the read instead of contacting the promisor remote or prompting.
 */
export type GitIsolatedRead = true;

export type GitRepositoryRead =
  /** `rev-parse --verify --quiet HEAD^{commit}`; never infer unborn from rejection. */
  | { readonly kind: 'head-commit' }
  /** {@link GIT_BRANCH_LIST_REF_ARGS} */
  | { readonly kind: 'branch-refs' }
  /** `rev-parse --git-common-dir` */
  | { readonly kind: 'common-dir' }
  /** `worktree list --porcelain` */
  | { readonly kind: 'worktree-list' }
  /** `remote get-url origin` */
  | { readonly kind: 'origin-url' }
  /** `remote` */
  | { readonly kind: 'remote-names' }
  /**
   * `rev-parse --git-dir`. With `directory`, Git enters that host-absolute
   * folder with `-C` from the request's trusted `cwd` (CAN-9912).
   */
  | { readonly kind: 'git-dir'; readonly directory?: string }
  /** `rev-parse --show-toplevel`: a reference add's main-root check (CAN-9221) */
  | { readonly kind: 'toplevel'; readonly directory?: string }
  /** `ls-remote --symref origin HEAD`, which contacts the remote */
  | {
      readonly kind: 'remote-head';
      /**
       * No askpass variable or `core.askPass` helper, on every host; cached
       * credentials still answer. The Windows branch list and the review
       * fingerprint (CAN-10349).
       */
      readonly silent?: true;
      /**
       * CAN-9912: silent on every host, fsmonitor off, no askpass variable or
       * `core.askPass` helper. Activity diffs only.
       */
      readonly isolated?: true;
    }
  /** `symbolic-ref refs/remotes/origin/HEAD` */
  | { readonly kind: 'origin-head'; readonly isolated?: GitIsolatedRead }
  /** `rev-parse --verify refs/remotes/origin/<branch>` */
  | {
      readonly kind: 'origin-branch';
      readonly branch: GitConventionalDefaultBranch;
      readonly isolated?: GitIsolatedRead;
    }
  /** `rev-parse --is-inside-work-tree` */
  | { readonly kind: 'inside-work-tree' }
  /** The `core.review.get` fingerprint reads (CAN-8939; Windows CAN-10349). */
  | GitReviewFingerprintRead
  /** `symbolic-ref --quiet HEAD`: the full ref of the current branch (CAN-6803) */
  | { readonly kind: 'symbolic-head' }
  /** `rev-parse --verify --quiet <ref>^{object}`, for a bounded fact ref (CAN-6803) */
  | {
      readonly kind: 'ref-object';
      readonly ref: string;
      readonly isolated?: GitIsolatedRead;
    }
  /**
   * `rev-parse --verify --quiet refs/remotes/origin/<branch>^{object}` for
   * HEAD's own `refs/heads/` ref, which may pass a caller ref's length cap;
   * publication only (CAN-6803)
   */
  | { readonly kind: 'origin-ref-object'; readonly branchRef: string }
  /** `merge-base <ref> HEAD`, for a bounded fact ref (CAN-6803) */
  | {
      readonly kind: 'merge-base';
      readonly ref: string;
      readonly isolated?: GitIsolatedRead;
    }
  /**
   * The `worker.git.diff.get` change-set reads: the first repository reads
   * that take arguments, which are only `HEAD` and object ids.
   */
  | GitChangeSetRead
  /**
   * CAN-9912: an activity diff's binary check, Electron's `isFileBinary`
   * scoped to one literal path: `--literal-pathspecs diff <range> --numstat
   * -z --no-renames --no-ext-diff --no-textconv -- <filePath>`. Runs
   * isolated, and on Windows only inside its Job Object.
   */
  | {
      readonly kind: 'path-numstat';
      readonly range: GitChangeSetRange;
      readonly filePath: string;
    }
  /** Raw Git object-database blob size and content reads (CAN-9912). */
  | GitBlobRead;

export interface GitRepositoryBlobReadRequest {
  /** Trusted absolute directory the command runs in. */
  readonly cwd: string;
  readonly read: Extract<GitBlobRead, { readonly kind: 'blob-content' }>;
  /** The saved Git preference, untrimmed; read when selection needs it. */
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  /** An aborted request rejects with `signal.reason`, never with a code. */
  readonly signal: AbortSignal;
  readonly environment?: GitChildEnvironment;
}

export interface GitRepositoryBlobReadResult {
  readonly data: Buffer;
  readonly truncated: boolean;
}

export interface GitRepositoryReadRequest {
  /** Trusted absolute directory the command runs in. */
  readonly cwd: string;
  readonly read: GitRepositoryRead;
  /** The saved Git preference, untrimmed; read when selection needs it. */
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  /** An aborted request rejects with `signal.reason`, never with a code. */
  readonly signal: AbortSignal;
  /**
   * The complete environment the command runs with, in place of the host's
   * own; absent, the host's startup snapshot. The non-interactive switches
   * still apply. Used for this request only; never retained or reported.
   */
  readonly environment?: GitChildEnvironment;
}

/** A forwarded child environment (CAN-5496), never merged with the host's. */
export type GitChildEnvironment = Readonly<Record<string, string>>;

/** One repository read's per-request inputs, as the `worker.git.*` hosts pass them. */
export interface GitRepositoryReadInvocation {
  readonly signal: AbortSignal;
  /** The request's forwarded environment; undefined keeps the host's snapshot. */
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

/** Fixed, value-free text: no paths, arguments or Git output. */
export class GitRepositoryReadError extends Error {
  readonly code: GitIgnoreHostFailureCode;
  /** `exit_status` only: Git's exit code, `null` when a signal ended it. */
  readonly exitCode: number | null | undefined;
  /**
   * `exit_status` only: Git warned that it would not fetch a partial clone's
   * missing object (CAN-4729). No Git output leaves the read host.
   */
  readonly lazyFetchBlocked: boolean;
  /**
   * `cleanup_unconfirmed` only: Git had already run out of time, by its
   * command cap (`timeout`) or the request deadline (CAN-9912).
   */
  readonly expired: 'timeout' | 'deadline_exceeded' | undefined;
  /**
   * `exit_status` only: Git could not enter the read's `-C` folder (EACCES,
   * a dropped share). Not Git's answer about the folder (CAN-9912).
   */
  readonly directoryUnentered: boolean;
  /**
   * `exit_status` only: Git exited 128 on an untranslated `-C` read because
   * the folder is not a Git repository (CAN-8418 / CAN-9912), distinct from
   * dubious ownership, a bad `core.bare`, or an unentered directory.
   */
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

/** How a read-only host's selection chose the Git it would run. */
export type GitExecutableSelectionOrigin =
  /** The saved preference. */
  | 'saved'
  /** The startup environment's `CANOPY_GIT_EXECUTABLE`. */
  | 'override'
  /** Linux x64/arm64: the earlier discovery, revalidated. */
  | 'discovery-cache'
  /** Linux x64/arm64: a login-PATH candidate. */
  | 'login-path'
  /** Linux x64/arm64: the standard system location. */
  | 'system'
  /** macOS and Windows: a discovered candidate. */
  | 'discovered'
  /** Platforms that do not require Git: run unvalidated. */
  | 'unvalidated';

/**
 * What a read-only host's selection reports. `path` is the user's own Git
 * selection, which `worker.git.executable.get` revision 2 reports (CAN-9905);
 * no environment value, credential or helper configuration goes with it.
 */
export type GitExecutableSelectionFacts = (
  | {
      readonly ready: true;
      /** The `git version …` text validation parsed; null when unvalidated. */
      readonly version: string | null;
      /**
       * The selected Git; null when an unrequired platform runs `git`
       * unvalidated. Absent from hosts that do not report it.
       */
      readonly path?: string | null;
      readonly origin: GitExecutableSelectionOrigin;
      /** An override is set (`unvalidated` reports run it, else `git`). */
      readonly override: boolean;
    }
  | {
      readonly ready: false;
      readonly code: GitIgnoreHostFailureCode;
      /** The failure is the explicit choice's (Linux x64/arm64's saved or override). */
      readonly explicit: boolean;
    }
) & {
  /** Windows discovery fact; absent on hosts that do not probe winget. */
  readonly wingetAvailable?: boolean;
};

export interface GitExecutableSelectionRequest {
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  /** Skips the fast path that keeps an unchanged earlier selection. */
  readonly recheck: boolean;
  readonly signal: AbortSignal;
}

/**
 * Read-only Git repository reads and executable selection, as a host that
 * runs no other Git command and writes no Canopy store provides them.
 */
export interface GitRepositoryReadPort {
  /** Stdout of a command that exited 0; any other outcome rejects. */
  readRepository(
    this: void,
    request: GitRepositoryReadRequest,
  ): Promise<string>;
  /** Raw bytes of a `blob-content` read, optionally truncated at `maxBytes`. */
  readRepositoryBytes?(
    this: void,
    request: GitRepositoryBlobReadRequest,
  ): Promise<GitRepositoryBlobReadResult>;
  /** The selection a repository read would use, without running it. */
  selectExecutable(
    this: void,
    request: GitExecutableSelectionRequest,
  ): Promise<GitExecutableSelectionFacts>;
}

/**
 * A {@link GitRepositoryReadPort} with the saved-preference read bound, as
 * the `worker.git.*` hosts call it.
 */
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
