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
  REVIEW_PATCH_MAX_BYTES,
} from '@canopy/core-runtime/node/git';
import { LIBUV_REQUIRED_KEYS, windowsExecutable } from '../supervision/shared';

/** Always caller-supplied; the runner never reads ambient `process.env`. */
export type GitReadEnvironment = Readonly<Record<string, string>>;

/**
 * The fixed command set. Nothing else can be expressed: the only arguments a
 * request supplies are bounded fact refs, a conventional branch and the
 * change-set reads' revisions, each `HEAD` or a full object id.
 */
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
      readonly isolated?: true;
    }
  | { readonly kind: 'git-head-commit'; readonly executable: string }
  | { readonly kind: 'git-version'; readonly executable: string }
  /** macOS only: `init --bare` into a fresh directory under `temporaryRoot`. */
  | {
      readonly kind: 'git-bare-init-smoke';
      readonly executable: string;
      readonly temporaryRoot: string;
    }
  | {
      readonly kind: 'git-check-ignore';
      readonly executable: string;
      readonly input: Uint8Array;
      /** The `git version` text parsed when `executable` was validated. */
      readonly version?: string;
      /** `executableIdentity` of the file `version` was parsed from. */
      readonly identity?: string;
    }
  /**
   * `ls-files --others --ignored --exclude-standard --directory -z`: one
   * listing of a working tree's ignored untracked paths, run in the request's
   * `cwd`. Versioned as `git-check-ignore`, for the same discharge.
   */
  | {
      readonly kind: 'git-ls-files-ignored';
      readonly executable: string;
      readonly version?: string;
      readonly identity?: string;
    }
  | { readonly kind: 'xcode-select-print-path' }
  /** macOS: `$SHELL || /bin/zsh` from the supplied environment. */
  | { readonly kind: 'macos-login-shell-path' }
  /** Linux: one already-selected candidate shell. */
  | { readonly kind: 'linux-login-shell-path'; readonly shell: string }
  | { readonly kind: 'getent-passwd'; readonly uid: number }
  /** Windows: `where.exe`, resolved through the supplied PATH only. */
  | { readonly kind: 'where-git' }
  | { readonly kind: 'where-winget' }
  /** Repository reads for the `worker.git.*` queries. */
  | { readonly kind: 'git-branch-refs'; readonly executable: string }
  | { readonly kind: 'git-common-dir'; readonly executable: string }
  | { readonly kind: 'git-worktree-list'; readonly executable: string }
  | { readonly kind: 'git-origin-url'; readonly executable: string }
  | { readonly kind: 'git-remote-names'; readonly executable: string }
  /**
   * `directory`, when set, is the host-absolute folder Git enters with `-C`:
   * the command then starts in the host's trusted cwd, so a stalled network
   * folder stalls only the supervised child, never the process launch
   * (CAN-9912 repository selection).
   */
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
  /** Contacts `origin`: non-interactive, under the request deadline. */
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
  /** Change-set reads for `worker.git.diff.get` (CAN-4103). */
  | {
      readonly kind: 'git-diff-name-status';
      readonly executable: string;
      readonly range: GitChangeSetRange;
    }
  | {
      readonly kind: 'git-diff-numstat';
      readonly executable: string;
      readonly range: GitChangeSetRange;
      /** CAN-9912 `path-numstat`: one literal path, always isolated. */
      readonly filePath?: string;
      readonly isolated?: true;
    }
  | { readonly kind: 'git-untracked-files'; readonly executable: string }
  | { readonly kind: 'git-unmerged-files'; readonly executable: string }
  /** The `core.review.get` fingerprint reads (CAN-8939; Windows CAN-10349). */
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

/** The manifest's kinds a read's kind maps to; review reads map through {@link reviewCommandFor}. */
type RepositoryCommandKind = Exclude<RepositoryManifestKind, 'git-review-read'>;

/** The exact repository command manifest Windows runs in native jobs (CAN-5943, CAN-9905). */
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

/** A selected Git and the `git version` text its validation parsed. */
export interface SelectedGit {
  readonly executable: string;
  readonly version: string | undefined;
  /**
   * `executableIdentity` of the file `version` was parsed from. Without it,
   * or once the started file no longer has it, the version authorizes no
   * fsmonitor discharge.
   */
  readonly identity?: string;
}

/** The `stat` fields that identify one executable file. */
export interface ExecutableStats {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

/** Changes when the file at a path is replaced or rewritten. */
export function executableIdentity(found: ExecutableStats): string {
  return [found.dev, found.ino, found.size, found.mtimeMs, found.ctimeMs].join(
    ':',
  );
}

/** How one command runs. `maxBuffer` limits each stream separately (C7). */
export interface GitReadPlan {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: GitReadEnvironment;
  readonly maxBuffer: number;
  /** Per-probe cap; `undefined` leaves only the request deadline. */
  readonly timeoutMs: number | undefined;
  readonly killMode: 'graceful' | 'force';
  readonly input: Uint8Array | undefined;
  /** Capture stdout as raw bytes instead of UTF-8 text. */
  readonly binary?: boolean;
  /** When `binary` is true, stop cleanly at `maxBuffer` and mark stdout truncated. */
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

/** Fixed messages only: no paths, arguments, environment, or output. */
export class GitReadError extends Error {
  override readonly name = 'GitReadError';
  readonly code: GitReadErrorCode;
  readonly stream: 'stdout' | 'stderr' | undefined;
  readonly exitCode: number | null | undefined;
  readonly signal: string | null | undefined;
  /** Behind `cleanup_unconfirmed`: the kill failure, else the first failure or abort reason. */
  readonly failure: unknown;
  /**
   * `cleanup_unconfirmed` only: the command had already run out of time
   * (CAN-9912). Kept apart from {@link failure}, which a kill failure takes.
   */
  readonly expired: 'timeout' | 'deadline_exceeded' | undefined;
  /** `exit_status`: Git's stderr carried {@link GIT_LAZY_FETCH_DISABLED_WARNING}. */
  readonly lazyFetchBlocked: boolean;
  /**
   * `exit_status` only: Git exited 128 because it could not enter the read's
   * `-C` folder ({@link GIT_DIRECTORY_ENTRY_FAILURE}), not with its own
   * answer about that folder (CAN-9912).
   */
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

/** The code of a `timeout` or `deadline_exceeded` error, for {@link GitReadError.expired}. */
export function gitReadExpiryOf(
  error: unknown,
): 'timeout' | 'deadline_exceeded' | undefined {
  return error instanceof GitReadError &&
    (error.code === 'timeout' || error.code === 'deadline_exceeded')
    ? error.code
    : undefined;
}

// Desktop's values (git-executable.ts, config-paths.ts, git.ts).
const VALIDATION_TIMEOUT_MS = 5_000;
// desktop-shared git.ts REMOTE_DEFAULT_BRANCH_TIMEOUT_MS and MAX_BUFFER_BYTES;
// worktree-health.ts GIT_HEALTH_TIMEOUT_MS.
const DEFAULT_BRANCH_TIMEOUT_MS = 30_000;
const REPOSITORY_MAX_BUFFER = 8 * 1024 * 1024;
// Desktop's gitChangeSetReads (git.ts), so a large comparison fails alike.
const CHANGE_SET_MAX_BUFFER = 32 * 1024 * 1024;
const HEALTH_TIMEOUT_MS = 5_000;
const LOGIN_SHELL_TIMEOUT_MS = 10_000;
const GETENT_TIMEOUT_MS = 1_000;
const NODE_DEFAULT_MAX_BUFFER = 1024 * 1024;
// Desktop's IGNORED_LISTING_MAX_BUFFER_BYTES (git.ts).
const IGNORED_LISTING_MAX_BUFFER = 64 * 1024 * 1024;
const LINUX_PATH_MARKER = '__CANOPY_LOGIN_PATH__';

/** Pinned against desktop-shared's `sanitizeEnvVars` by a golden test (C3). */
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

/** Desktop's `getLinuxProbeEnv`, applied to the supplied environment. */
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

/** The bare-init smoke's environment: no `GIT_*`, no system or global config. */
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

/** Potential process creation, not just whether argv names a remote. */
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
  // CAN-10349: one entry for all five reads. The patch and untracked listing
  // read the working tree, and the patch may lazy fetch (CAN-8939).
  'git-review-read': { workingTree: true, helpers: 'filters-or-lazy-fetch' },
});

/**
 * CAN-9912: a read Windows refuses rather than runs outside its native job
 * when the job's launch starts nothing: the activity diff's blob reads and
 * isolated ref reads. Every other manifest read keeps CAN-5943's uncontained
 * run.
 */
export function requiresWindowsContainment(command: GitReadCommand): boolean {
  return (
    command.kind === 'git-blob-size' ||
    command.kind === 'git-blob-content' ||
    Reflect.get(command, 'isolated') === true
  );
}

/** One of the manifest's kinds, which Windows runs in a native job. */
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

/**
 * Repository reads add Git's own non-interactive switches to the supplied
 * environment, so `origin` contact never waits on a terminal or credential
 * prompt (D8). Every other spelling of either switch is dropped (CAN-9912),
 * so a Windows child, which keeps one spelling per key, sees only these.
 */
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

/**
 * Before each change-set read's subcommand. An empty `core.fsmonitor` turns a
 * hook or the builtin monitor off on every Git (before 2.36, `false` names a
 * hook), so no fsmonitor process runs for, or outlives, the read.
 * `--no-optional-locks` does not stop `diff`'s index stat refresh.
 */
export const GIT_CHANGE_SET_COMMAND_PREFIX: readonly string[] = Object.freeze([
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=',
]);

/**
 * Git's own warning when `GIT_NO_LAZY_FETCH` stops a fetch
 * (promisor-remote.c). Localized Git builds print a translation, which reads
 * as an ordinary failure.
 */
export const GIT_LAZY_FETCH_DISABLED_WARNING =
  'lazy fetching disabled; some objects may not be available';

/** Git's die() when a protocol is refused (transport.c). */
const TRANSPORT_REFUSED = /^fatal: transport '[^'\n]*' not allowed$/m;

/**
 * Not a `fetch.recurseSubmodules` value: `git fetch` (and `pull`) die on it
 * while reading config, before parsing options, writing config or starting a
 * transport. No read in the activity prefix consults it.
 */
const FETCH_REFUSED_VALUE = 'canopy-activity-read-no-fetch';

/**
 * Git's stderr after a read stopped a lazy fetch: the `GIT_NO_LAZY_FETCH`
 * warning, or (a Git that ignores that variable) the refused `git fetch` child
 * or transport of {@link GIT_ACTIVITY_OBJECT_READ_PREFIX}. The refused value
 * is echoed verbatim, so a localized Git still matches it.
 */
export function lazyFetchRefused(stderr: string): boolean {
  return (
    stderr.includes(GIT_LAZY_FETCH_DISABLED_WARNING) ||
    stderr.includes(FETCH_REFUSED_VALUE) ||
    TRANSPORT_REFUSED.test(stderr)
  );
}

/**
 * Before each activity object read's subcommand (CAN-9912): the change-set
 * prefix, no configured askpass helper, no transport at all, and a
 * `fetch.recurseSubmodules` value `git fetch` refuses. A Git before 2.44
 * ignores `GIT_NO_LAZY_FETCH` and starts `git fetch` for a partial clone's
 * missing object (2.29+; earlier ones fetch in process); that child inherits
 * this config and dies while reading it, before it can write the repository's
 * config or start a transport, and an in-process fetch meets the refused
 * protocols. So no fetch, config write, credential helper or prompt runs.
 */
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

/**
 * Git's own text when `-C` cannot enter a folder (git.c `cannot change to`),
 * before the folder and the system error. A `-C` read runs with untranslated
 * messages ({@link enteredEnvironment}), so the text is stable (CAN-9912).
 */
export const GIT_DIRECTORY_ENTRY_FAILURE = "cannot change to '";

/**
 * A `-C` read's environment: non-interactive, with Git's messages
 * untranslated (`LC_ALL=C`, no other spelling of `LC_ALL` or `LANGUAGE`), so
 * the host can tell {@link GIT_DIRECTORY_ENTRY_FAILURE} from Git's answer.
 */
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

/**
 * A change-set read's environment: a partial clone's missing objects fail the
 * read instead of being fetched from its promisor remote, where the host's Git
 * honors `GIT_NO_LAZY_FETCH`; a Git that ignores it fetches, as in process.
 */
function changeSetEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...nonInteractiveEnvironment(environment),
    GIT_NO_LAZY_FETCH: '1',
  });
}

/**
 * A blob read's environment: non-interactive, lazy fetch disabled, all
 * askpass variables stripped, and an empty `GIT_ALLOW_PROTOCOL` (every other
 * spelling dropped), which refuses every transport on any Git that reads it
 * and overrides `protocol.allow` config.
 */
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

/**
 * An isolated ref read's argv prefix and environment (CAN-9912): the activity
 * object read prefix (no optional locks, fsmonitor off, no askpass helper, no
 * transport), lazy fetch off, and no askpass variable, so a partial clone's
 * missing object fails the read instead of starting a transport or credential
 * prompt.
 */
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

/**
 * A review fingerprint read's command (CAN-8939). Windows runs it in the
 * native-job manifest (CAN-10349). The read is validated and copied before the
 * host check, as every repository read's arguments are.
 */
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

/**
 * The review patch's environment (CAN-8939): non-interactive, without any
 * inherited variable whose name contains `ASKPASS` (`GIT_ASKPASS`,
 * `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE`), as a routed repository write drops
 * them, and with SSH's askpass off, so no askpass helper runs for its lazy
 * fetch. `GIT_ALLOW_PROTOCOL` is
 * set last, over any inherited value, so only the patch's transports run.
 */
function reviewPatchEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  return Object.freeze({
    ...withoutAskpass(environment),
    GIT_ALLOW_PROTOCOL: REVIEW_PATCH_GIT_ALLOW_PROTOCOL,
  });
}

/**
 * Non-interactive, without any inherited variable whose name contains
 * `ASKPASS`, then `SSH_ASKPASS_REQUIRE=never` (one spelling): with
 * `SSH_ASKPASS` unset, OpenSSH would otherwise fall back to its built-in
 * askpass helper when it has a display but no terminal.
 */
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

/**
 * A review read's limits and environment. Every review read runs with
 * fsmonitor off and no external diff or textconv program (its argv says so),
 * under Electron main's 8 MiB limit. Only the patch may fetch a partial
 * clone's missing objects, as main's does: it runs non-interactive, without
 * askpass variables, and its group is killed, so no transport or credential
 * helper outlives it. Every other review read keeps lazy fetch off.
 */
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

/**
 * The command a repository read runs with `executable`. Validates the read
 * and its host first, so a refused read never waits for a selection.
 */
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
  // Arguments are validated, and copied, before the host check.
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
    case 'git-ref-object':
    case 'git-merge-base': {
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

/**
 * Win32 `check-ignore` and `ls-files` turn fsmonitor off, so no fsmonitor
 * daemon outlives the request. Command-scope config is read last, and a boolean
 * `core.fsmonitor` settles the mode before Git for Windows consults
 * `core.useBuiltinFSMonitor` or `feature.manyFiles`. Source-audited for the
 * `AUDITED_GIT_FOR_WINDOWS` releases only; see
 * docs/bundled-runtime-maintenance.md.
 */
export const WINDOWS_FSMONITOR_DISCHARGE: readonly string[] = Object.freeze([
  '-c',
  'core.fsmonitor=false',
]);

/** Git for Windows 2.<min> through 2.<max>: the discharge's audited minors. */
export const AUDITED_GIT_FOR_WINDOWS = Object.freeze({ min: 36, max: 56 });

/**
 * `parseGitVersion` text naming an audited Git for Windows release. Any other
 * build (microsoft/git, a release candidate, a snapshot) is unaudited.
 */
export function fsmonitorDischargeAudited(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const minor = /^git version 2\.(\d+)\.\d+\.windows\.\d+$/.exec(version)?.[1];
  return (
    minor !== undefined &&
    Number(minor) >= AUDITED_GIT_FOR_WINDOWS.min &&
    Number(minor) <= AUDITED_GIT_FOR_WINDOWS.max
  );
}

/** The commands that read the working tree, and so may start fsmonitor. */
export function readsWorkingTree(kind: GitReadCommandKind): boolean {
  return (
    kind === 'git-check-ignore' ||
    kind === 'git-ls-files-ignored' ||
    (isRepositoryCommand(kind) && REPOSITORY_CLOSURE[kind].workingTree)
  );
}

/** The plan's arguments start with the audited fsmonitor discharge. */
export function dischargesFsmonitor(args: readonly string[]): boolean {
  return WINDOWS_FSMONITOR_DISCHARGE.every((arg, index) => args[index] === arg);
}

/**
 * The audit covers Git for Windows, whose image Win32 selection accepts only
 * as `git.exe`, at an audited version. Any other image or version keeps
 * desktop's argv and stays unsafe.
 */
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

/** A bounded ref name or object id (CAN-6803): never an expression or an option. */
function factRef(value: unknown): string {
  if (typeof value !== 'string' || !isWorkerGitFactRef(value)) throw invalid();
  return value;
}

/** The longest origin ref the daemon derives from HEAD (CAN-6803). */
const ORIGIN_REF_MAX = 4096;

/**
 * HEAD's own `refs/heads/` ref as its origin ref (CAN-6803): the fact-ref
 * shape without a caller ref's length cap, bounded at {@link ORIGIN_REF_MAX}.
 */
function originRef(branchRef: unknown): string {
  if (typeof branchRef !== 'string' || !branchRef.startsWith('refs/heads/'))
    throw invalid();
  return originRefArg(
    `refs/remotes/origin/${branchRef.slice('refs/heads/'.length)}`,
  );
}

/** A derived origin ref, checked again when its argv is built. */
function originRefArg(ref: string): string {
  if (
    !ref.startsWith('refs/remotes/origin/') ||
    ref.length > ORIGIN_REF_MAX ||
    !isWorkerGitFactRefShape(ref)
  )
    throw invalid();
  return ref;
}

/**
 * `HEAD` or a full object id: never a branch, an expression, an option or a
 * path. With no `--`, Git refuses one that also names a root file.
 */
function revision(value: unknown): string {
  if (!isGitChangeSetRevision(value)) throw invalid();
  return value;
}

/**
 * A blob or `path-numstat` path as Git names it. Only Windows treats `\\` as
 * a separator; on POSIX it is a filename character, the file Electron's
 * secret check names (CAN-9912).
 */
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

/** A fresh, frozen copy, so a caller's getters cannot change it later. */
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

/** A folder Git enters with `-C`: absolute by the host's own rule. */
function enteredDirectory(os: PlatformOperatingSystem, value: unknown): string {
  if (typeof value !== 'string' || !isHostAbsolute(os, value)) throw invalid();
  return value;
}

/** `-C <directory>` for a read that names one, validated again at planning. */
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

/** Absolute for the host; Windows requires a drive or UNC path. */
export function isHostAbsolute(
  os: PlatformOperatingSystem,
  value: string,
): boolean {
  if (hasNul(value)) return false;
  return os === 'win32'
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?![?.][\\/])[^\\/])/.test(value)
    : path.posix.isAbsolute(value);
}

/**
 * The value a Windows child sees. Keys are case-insensitive, and Node keeps
 * the first variant in sort order.
 */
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

/** The PATH the child receives. */
export function searchPath(
  os: PlatformOperatingSystem,
  environment: GitReadEnvironment,
): string | undefined {
  return os === 'win32'
    ? windowsEnvironmentValue(environment, 'PATH')
    : environment.PATH;
}

/** A command name with no directory part, which only a PATH search resolves. */
export function isBareCommand(
  os: PlatformOperatingSystem,
  file: string,
): boolean {
  if (file === '' || file === '.' || file === '..' || hasNul(file))
    return false;
  return os === 'win32' ? !/[\\/:]/.test(file) : !file.includes('/');
}

/**
 * libuv v1.51 `src/win/process.c` `search_path`: an entry starting with a
 * quote runs to the matching quote (or the end), then to the next `;`, so it
 * may contain `;`. Zero-length slices are skipped; one leading quote and one
 * trailing `"` or `'` are then removed.
 */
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

/**
 * The absolute directories of `value`. Empty and relative entries, which
 * libuv and execvp resolve against the cwd, are skipped. Windows entries are
 * split and unquoted as libuv does.
 */
export function searchDirectories(
  os: PlatformOperatingSystem,
  value: string | undefined,
): string[] {
  if (!value) return [];
  const entries = os === 'win32' ? windowsPathEntries(value) : value.split(':');
  return entries.filter((entry) => isHostAbsolute(os, entry));
}

/**
 * Spawn would resolve a relative command through the cwd, and without a PATH
 * through the host's PATH (Windows) or a built-in default (POSIX). The runner
 * resolves a bare name through the supplied PATH instead; anything else
 * relative is refused.
 */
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

/**
 * The block a Windows child receives. Node keeps only the first case variant
 * of a key in sort order, so the others are dropped here. libuv copies each
 * required key the block lacks from the host, so each is added empty. PATH
 * must name an absolute directory and SystemRoot must be a drive path:
 * without them the child, or taskkill, cannot run.
 */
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

/** Rejects anything spawn would reject, before any process starts. */
export function validateEnvironment(environment: unknown): GitReadEnvironment {
  if (typeof environment !== 'object' || environment === null) throw invalid();
  const entries = Object.entries(environment);
  for (const [key, value] of entries)
    if (typeof value !== 'string' || key === '' || hasNul(key) || hasNul(value))
      throw invalid();
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Maps a command to desktop's file, arguments, environment, limits and kill
 * signal. `scratch` is the bare-init directory the runner created.
 */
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
  // Desktop's argv and limits; `undefined` leaves only the request deadline.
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
  // The engine's argv after the prefix; diffs run no external diff driver,
  // and no read fetches.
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
      // Linux validation runs with the probe environment and SIGKILL.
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
        { timeoutMs: 5000, ...(env && { env }) },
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
    // SIGKILL for the group: a graceful stop ends Git, and the forced
    // escalation then skips the group, so an ssh or credential helper that
    // ignores SIGTERM would outlive the request.
    case 'git-remote-head': {
      // Environment removal alone still lets Git consult core.askPass.
      // Keep credential helpers available for cached credentials.
      // Silent (CAN-10349) and isolated (CAN-9912) reads are silent on every
      // host; the branch list asks for silence on Windows only.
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
      // CAN-9912: one literal path, no rename pairing, no external program.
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

/** The engine read a change-set command runs, its arguments revalidated. */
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
