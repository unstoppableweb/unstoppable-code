import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  GIT_BRANCH_TRACKING_CONFIG_PATTERN,
  GIT_EXACT_CATALOGUE_REF_ARGS,
  GitRepositoryWriteError,
  isSafeWorkerGitRelativePath,
  isSafeWorkerGitRemoteUrl,
  parseGitBranchName,
  requestsGitCredentialSignIn,
  WORKER_GIT_CHECKOUT_MAX_PATHS,
  WORKER_GIT_PATCH_MAX_CHARS,
  type GitChildEnvironment,
  type GitRefName,
  type GitRepositoryWrite,
  type GitRepositoryWriteFailureReason,
  type GitRepositoryWriteOutput,
  type GitRepositoryWritePort,
  type GitHubCredentialLeasePort,
} from '@canopy/core-runtime/node/git';
import {
  isHostAbsolute,
  nonInteractiveEnvironment,
  validateEnvironment,
  withoutAskpass,
  windowsChildEnvironment,
  windowsEnvironmentValue,
  type GitReadEnvironment,
} from '../git-read/commands';
import { createChildServices } from '../supervision/child';
import { killProcessTree } from '../supervision/kill-tree';
import {
  errorCode,
  NODE_SUPERVISION,
  type SupervisionOperations,
} from '../supervision/shared';

/** How one write-host command runs. */
export interface GitWritePlan {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: GitReadEnvironment;
  /** Only the single-branch fetch / ls-remote probe is bounded; effects never are. */
  readonly timeoutMs: number | undefined;
  /** Optional UTF-8 stdin payload (used only by `apply-patch`). */
  readonly stdin?: string;
}

// desktop git.ts SHARED_CONTAINER_GIT_REMOTE_TIMEOUT_MS and runGit's maxBuffer.
export const FETCH_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
// Only the tail is classified; Git's verdict lines come last.
const MAX_STDERR_TAIL = 16 * 1024;
const MAX_COMMIT_STDOUT_TAIL = 16 * 1024;
// Bounded excerpt carried only for failed local `commit-message` commands
// (which run with no vault lease or remote contact) so pre-commit failure
// hooks and user-facing errors retain hook diagnostics while staying well
// inside CanopyJsonValueSchema's 32 KiB serialized details limit.
const MAX_COMMIT_FAILURE_OUTPUT_CHARS = 12 * 1024;
const MIN_COMMIT_STDOUT_BUDGET_CHARS = 4 * 1024;
const MAX_COMMIT_FAILURE_OUTPUT_JSON_LENGTH = 24 * 1024;
const COMMIT_OUTPUT_TRUNCATED_PREFIX = '[output truncated]\n';

/** Spawn errnos a failure may name; any other reads as `other` (CAN-7113). */
const SPAWN_ERRNOS: ReadonlySet<string> = new Set([
  'ENOENT',
  'EACCES',
  'ENOTDIR',
  'EPERM',
  'ENOEXEC',
  'ELOOP',
  'ENAMETOOLONG',
  'EISDIR',
  'ETXTBSY',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'ENOMEM',
  'E2BIG',
]);

function spawnFailure(error: unknown): GitRepositoryWriteError {
  const code = errorCode(error);
  return new GitRepositoryWriteError('git_unavailable', {
    errno: typeof code === 'string' && SPAWN_ERRNOS.has(code) ? code : 'other',
    stage: 'spawn',
  });
}

/**
 * Why Git exited non-zero, from its own output. `remote:` lines are the
 * remote's or a hook's free text, so only Git's own lines are read.
 *
 * Patterns match English Git output: the daemon does not force `LC_ALL=C` so
 * user hooks preserve their locale/UTF-8 environment, so localized Git builds
 * fall through to `other` (while `details.commitOutput` still carries the raw
 * localized diagnostic text on failed commits).
 */
export function classifyGitWriteFailure(
  stderr: string,
  stdout: string,
  isCommit = false,
): GitRepositoryWriteFailureReason {
  const own = stderr
    .split('\n')
    .filter((line) => !/^remote:/i.test(line))
    .join('\n');
  if (/gpg failed to sign|failed to sign the data|cannot run gpg/i.test(own))
    return 'gpgFailed';
  if (
    /hook declined|push declined due to repository rule violations/i.test(own)
  )
    return 'hookRejected';
  if (
    isCommit &&
    (/(?:^|\n)(?:husky - (?:pre-commit|commit-msg|prepare-commit-msg)[^\n]*failed|pre-commit hook failed)/im.test(
      own,
    ) ||
      /\.{3,}Failed\r?\n[ \t]*- hook id:/m.test(
        `${stdout.replace(/\r?\n$/, '')}\n${own}`,
      ))
  )
    return 'hookRejected';
  // Unambiguous Git SSH signing lines classify directly; generic SSH errors
  // (`error: Load key`, `agent refused operation`) that a plain pre-commit
  // hook could also emit require Git's own commit-signing error/fatal line
  // (`fatal: failed to write commit object` or an `error:` line naming
  // `ssh-keygen` / `-Y sign`). A hook printing both an `error:` line naming
  // `ssh-keygen`/`-Y sign` and `error: Load key` still classifies as
  // `gpgFailed`, while `commitOutput` retains the raw diagnostic text.
  if (
    isCommit &&
    (/error:\s*(?:couldn't load public key|cannot run ssh-keygen)|couldn't sign message/i.test(
      own,
    ) ||
      (/(?:error:\s*load key\b|agent refused operation)/i.test(own) &&
        /(?:^|\n)(?:fatal:\s*failed to write commit object\b|error:[^\n]*(?:ssh-keygen|-Y\s+sign))/im.test(
          own,
        )))
  )
    return 'gpgFailed';
  if (
    /\[rejected\][^\n]*\((?:non-fast-forward|fetch first)\)|not possible to fast-forward|updates were rejected because/i.test(
      own,
    )
  )
    return 'nonFastForward';
  if (
    /authentication failed|could not read (?:username|password)|invalid username (?:or|and) (?:password|token)|permission denied \(publickey|terminal prompts disabled|returned error: 401\b/i.test(
      own,
    )
  )
    return 'authFailed';
  if (/nothing to commit|nothing added to commit/i.test(`${stdout}\n${own}`))
    return 'nothingToCommit';
  return 'other';
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Strips NUL bytes and replaces any lone UTF-16 surrogate with U+FFFD. */
function sanitizeCommitText(text: string): string {
  const withoutNull = text.replace(/\0/g, '');
  let out = '';
  for (let i = 0; i < withoutNull.length; i += 1) {
    const code = withoutNull.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (
        i + 1 < withoutNull.length &&
        isLowSurrogate(withoutNull.charCodeAt(i + 1))
      ) {
        out += withoutNull.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (isLowSurrogate(code)) {
      out += '\uFFFD';
    } else {
      out += withoutNull[i];
    }
  }
  return out;
}

/**
 * Slices the tail of `text` to at most `maxChars` UTF-16 code units without
 * splitting a surrogate pair, prefixing a truncation marker when shortened.
 */
function sliceSafeTail(
  text: string,
  maxChars: number,
  forcePrefix = false,
): string {
  if (maxChars <= 0) return '';
  if (!forcePrefix && text.length <= maxChars) return text;
  if (maxChars <= COMMIT_OUTPUT_TRUNCATED_PREFIX.length) {
    return COMMIT_OUTPUT_TRUNCATED_PREFIX.slice(0, maxChars);
  }
  const keep = maxChars - COMMIT_OUTPUT_TRUNCATED_PREFIX.length;
  let start = Math.max(0, text.length - keep);
  if (start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  return COMMIT_OUTPUT_TRUNCATED_PREFIX + text.slice(start);
}

/**
 * Builds a bounded, well-formed diagnostic excerpt for a failed local
 * `commit-message` command. Keeps the tail (where lint/hook errors and exit
 * lines appear) and ensures JSON serialization stays within the protocol
 * details limit even when ANSI escapes or control characters expand.
 */
function boundedCommitFailureOutput(
  stderr: string,
  stdout: string,
  stderrTruncated: boolean,
): string | undefined {
  const stdoutTruncated = stdout.length > MAX_COMMIT_STDOUT_TAIL;
  const rawStdout = stdoutTruncated
    ? stdout.slice(-MAX_COMMIT_STDOUT_TAIL)
    : stdout;
  const cleanedStdout = sanitizeCommitText(rawStdout).trim();
  const cleanedStderr = sanitizeCommitText(stderr).trim();
  // Put stdout before stderr so Git's final error verdicts come last. When
  // both streams are non-empty and exceed the total budget, reserve up to
  // MIN_COMMIT_STDOUT_BUDGET_CHARS for stdout (so lint-staged/eslint stdout
  // diagnostics aren't discarded by verbose stderr) and give stderr the rest.
  let combined: string;
  let streamTrimmed = false;
  if (cleanedStdout.length > 0 && cleanedStderr.length > 0) {
    const joined = `${cleanedStdout}\n${cleanedStderr}`;
    if (joined.length <= MAX_COMMIT_FAILURE_OUTPUT_CHARS) {
      combined = joined;
    } else {
      const stderrMax = Math.max(
        MAX_COMMIT_FAILURE_OUTPUT_CHARS - MIN_COMMIT_STDOUT_BUDGET_CHARS - 1,
        MAX_COMMIT_FAILURE_OUTPUT_CHARS - cleanedStdout.length - 1,
      );
      const stderrPart = sliceSafeTail(
        cleanedStderr,
        Math.min(cleanedStderr.length, stderrMax),
        stderrTruncated,
      );
      const stdoutMax = Math.max(
        0,
        MAX_COMMIT_FAILURE_OUTPUT_CHARS - stderrPart.length - 1,
      );
      const stdoutPart = sliceSafeTail(
        cleanedStdout,
        stdoutMax,
        stdoutTruncated,
      );
      combined =
        stdoutPart.length > 0 ? `${stdoutPart}\n${stderrPart}` : stderrPart;
      streamTrimmed = true;
    }
  } else {
    combined = cleanedStderr || cleanedStdout;
  }
  if (combined.length === 0) return undefined;

  const truncated = !streamTrimmed && (stderrTruncated || stdoutTruncated);
  let excerpt = sliceSafeTail(
    combined,
    MAX_COMMIT_FAILURE_OUTPUT_CHARS,
    truncated,
  );
  if (JSON.stringify(excerpt).length <= MAX_COMMIT_FAILURE_OUTPUT_JSON_LENGTH) {
    return excerpt;
  }
  // Shrink the tail via binary search when heavy JSON escaping pushes the
  // serialized length over the bound.
  let lo = COMMIT_OUTPUT_TRUNCATED_PREFIX.length;
  let hi = excerpt.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = sliceSafeTail(combined, mid, true);
    if (
      JSON.stringify(candidate).length <= MAX_COMMIT_FAILURE_OUTPUT_JSON_LENGTH
    ) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  excerpt = sliceSafeTail(combined, lo, true);
  return excerpt.length > 0 ? excerpt : undefined;
}

/**
 * The hosts the write host serves (CAN-9905, superseding D10's POSIX-only
 * rule). On Windows it runs the argv Windows main runs in process today, as
 * the same user, with the same hooks, fsmonitor and credential helpers; the
 * differences are only the ones a Windows child needs: host paths, the null
 * device, case-insensitive environment keys and the child's SystemRoot.
 */
const SUPPORTED: ReadonlySet<PlatformOperatingSystem> = new Set([
  'darwin',
  'linux',
  'win32',
]);

/**
 * The `core.hooksPath` that runs no hook: Node's `os.devNull` for each host,
 * as main's in-process Git passes it (`\\.\nul` on Windows, where
 * `/dev/null/<hook>` would name a folder on the current drive).
 */
function nullHooksPath(os: PlatformOperatingSystem): string {
  return `core.hooksPath=${os === 'win32' ? '\\\\.\\nul' : '/dev/null'}`;
}

/**
 * How long Git's pipes may stay open after it exits on Windows before the
 * write settles anyway: a helper Git started (an fsmonitor daemon, a
 * credential manager) can inherit them and outlive the command.
 */
const WINDOWS_PIPE_DRAIN_MS = 2_000;

/**
 * The environment a child gets. On Windows keys are case-insensitive: one
 * value per key, the all-capitals spelling first, so the switches this host
 * sets (`GIT_TERMINAL_PROMPT`, `GCM_INTERACTIVE`, `LANGUAGE`, `GH_TOKEN`)
 * win over any other spelling; PATH and SystemRoot are required.
 */
function childEnvironmentFor(
  os: PlatformOperatingSystem,
  environment: GitReadEnvironment,
): GitReadEnvironment {
  if (os !== 'win32') return environment;
  try {
    return windowsChildEnvironment(environment);
  } catch {
    throw invalid();
  }
}

const invalid = (): GitRepositoryWriteError =>
  new GitRepositoryWriteError('invalid_request');

/** A ref name or start point: never empty, an option, or NUL-bearing. */
function refValue(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.startsWith('-') ||
    value.includes('\0')
  )
    throw invalid();
  return value;
}

/** A full lowercase SHA-1 or SHA-256 object ID; never a revision expression. */
function objectId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
  )
    throw invalid();
  return value;
}

/** Validated full SHA-1 or SHA-256 object ID typed as a safe Git ref argument. */
function objectIdRef(value: unknown): GitRefName {
  const validated = parseGitBranchName(objectId(value));
  if (validated === null) throw invalid();
  return validated;
}

/**
 * Validated repository-relative path list (1..512 items, no traversal or
 * `.git`). On Windows a path with `:` is refused too: a drive-relative
 * `C:name` is relative to that drive's current folder, not to the checkout,
 * and `name:stream` names an NTFS alternate data stream.
 */
function relativePaths(
  os: PlatformOperatingSystem,
  value: unknown,
): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > WORKER_GIT_CHECKOUT_MAX_PATHS
  )
    throw invalid();
  const out: string[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      !isSafeWorkerGitRelativePath(item) ||
      (os === 'win32' && item.includes(':'))
    )
      throw invalid();
    out.push(item);
  }
  return out;
}

/** Validated turn-diff workspaceId / storageKey path segment. */
function turnRefSegment(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    !/^[A-Za-z0-9._-]+$/.test(value) ||
    value === '.' ||
    value === '..' ||
    value.startsWith('.') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..')
  )
    throw invalid();
  return value;
}

/** Validated turn-diff ref suffix (`<sha>` for trees or `<start>-<end>` for pairs). */
function turnRefSuffixValue(
  namespace: 'trees' | 'pairs',
  value: unknown,
): string {
  if (typeof value !== 'string') throw invalid();
  const pattern =
    namespace === 'trees'
      ? /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
      : /^(?:[0-9a-f]{40}|[0-9a-f]{64})-(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (!pattern.test(value)) throw invalid();
  return value;
}

/** Validated non-HEAD Git revision (branch name, ref, or object ID) as GitRefName. */
function nonHeadRef(value: unknown): GitRefName {
  if (typeof value !== 'string') throw invalid();
  const parsed = parseGitBranchName(value);
  if (parsed === null) throw invalid();
  return parsed;
}

function optionalDisableHooksArgs(
  os: PlatformOperatingSystem,
  value: unknown,
): readonly string[] {
  if (value !== undefined && typeof value !== 'boolean') throw invalid();
  return value === true ? ['-c', nullHooksPath(os)] : [];
}

/**
 * CAN-9905: the environment of an unbounded Windows write whose request asked
 * for a sign-in. The request's `GCM_INTERACTIVE` is only that request: every
 * spelling is dropped, as main's in-process Git sets none for these writes, so
 * Git Credential Manager may show its own sign-in window unless the user's
 * `credential.interactive` setting turns it off. Git's terminal prompt stays
 * off, and no token enters the environment (a push's comes only from the
 * vault lease).
 */
function credentialSignInEnvironment(
  environment: GitReadEnvironment,
): GitReadEnvironment {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment))
    if (key.toUpperCase() !== 'GCM_INTERACTIVE') kept[key] = value;
  return Object.freeze({ ...kept, GIT_TERMINAL_PROMPT: '0' });
}

/**
 * The argv a {@link GitRepositoryWrite} runs, validated before any selection:
 * desktop's arguments, with Git's non-interactive switches added to the
 * supplied environment, as the read host adds them (D8). Every kind runs on
 * macOS, Linux and Windows (`unsupported_command` elsewhere); a Windows
 * environment is deduplicated by key case and must name PATH and SystemRoot.
 * `signIn` (CAN-9905) lets Git Credential Manager prompt instead, only on
 * Windows and only for a command with no timeout: a bounded fetch or
 * `ls-remote` stays non-interactive, as main's does.
 */
export function gitWriteCommandFor(
  os: PlatformOperatingSystem,
  write: unknown,
  environment: GitReadEnvironment,
  signIn = false,
): (executable: string) => GitWritePlan {
  const field = (key: string): unknown => Reflect.get(Object(write), key);
  const kind = field('kind');
  let args: readonly string[];
  let timeoutMs: number | undefined;
  let stdin: string | undefined;
  let locale: Readonly<Record<string, string>> | undefined;
  /** CAN-10863: no askpass variable or `core.askPass` helper runs. */
  let askpassOff = false;
  switch (kind) {
    case 'head-sha':
      args = ['rev-parse', '--verify', 'HEAD'];
      break;
    case 'tracking-head-sha':
      args = [
        'rev-parse',
        '--verify',
        `refs/remotes/origin/${refValue(field('branch'))}`,
      ];
      break;
    case 'stage-all':
      args = ['add', '-A'];
      break;
    case 'commit-message': {
      const message = field('message');
      if (
        typeof message !== 'string' ||
        !message.trim() ||
        message.length > 100_000 ||
        message.includes('\0')
      )
        throw invalid();
      args = ['commit', '-m', message.trim()];
      break;
    }
    case 'push-head': {
      const key = field('key');
      if (typeof key !== 'string' || !key.trim() || key.includes('\0'))
        throw invalid();
      // The checked commit itself, so a branch that moves after the
      // worker's check can't push a commit nobody checked (CAN-6869).
      args = [
        'push',
        'origin',
        `${objectId(field('headSha'))}:refs/heads/${refValue(field('branch'))}`,
      ];
      break;
    }
    case 'set-upstream': {
      const branch = refValue(field('branch'));
      args = [
        'branch',
        `--set-upstream-to=refs/remotes/origin/${branch}`,
        branch,
      ];
      break;
    }
    case 'status':
      args = ['status', '--porcelain', '--untracked-files=normal'];
      break;
    case 'local-branch':
      args = [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${refValue(field('branch'))}`,
      ];
      break;
    case 'remote-branch':
      args = [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/remotes/origin/${refValue(field('branch'))}`,
      ];
      break;
    case 'catalog-branch-tip':
      args = [
        'show-ref',
        '--verify',
        '--hash',
        `${field('remote') === true ? 'refs/remotes/origin/' : 'refs/heads/'}${refValue(field('branch'))}`,
      ];
      break;
    case 'branch-tracking-config':
      args = [
        'config',
        '--local',
        '--null',
        '--get-regexp',
        GIT_BRANCH_TRACKING_CONFIG_PATTERN,
      ];
      break;
    case 'fetch-origin-branch': {
      const branch = refValue(field('branch'));
      args = [
        'fetch',
        '--no-tags',
        'origin',
        `refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ];
      timeoutMs = FETCH_TIMEOUT_MS;
      break;
    }
    // CAN-10303: main's repair fetch, bounded as the branch fetch is.
    // CAN-10863: `askpass: 'off'`, set by the admission's existing-branch
    // check and an origin base's resolution (CAN-10904), runs no askpass
    // helper, configured or inherited, as main's same fetches and the review
    // reads run: the empty `core.askPass` also stops Git's fallback to
    // `SSH_ASKPASS`. Credential helpers and the SSH agent still answer. Every
    // other caller keeps the helpers.
    case 'fetch-origin-bounded': {
      const askpass = field('askpass');
      if (askpass !== undefined && askpass !== 'off') throw invalid();
      askpassOff = askpass === 'off';
      args = [
        ...(askpassOff ? ['-c', 'core.askPass='] : []),
        'fetch',
        ...(field('prune') === true ? ['--prune'] : []),
        'origin',
      ];
      timeoutMs = FETCH_TIMEOUT_MS;
      break;
    }
    case 'check-branch-name':
      args = ['check-ref-format', '--branch', refValue(field('name'))];
      break;
    case 'local-branches-under':
      args = [
        'for-each-ref',
        '--format=%(refname)',
        `refs/heads/${refValue(field('name'))}/`,
      ];
      break;
    case 'current-branch':
      args = ['rev-parse', '--abbrev-ref', 'HEAD'];
      break;
    case 'symbolic-head':
      args = ['symbolic-ref', '--quiet', 'HEAD'];
      break;
    case 'checkout':
      args = ['switch', '--no-guess', '--', refValue(field('branch'))];
      break;
    case 'checkout-new-branch':
    case 'prepare-new-branch': {
      const startPoint = refValue(field('startPoint'));
      args = [
        ...(kind === 'checkout-new-branch'
          ? [
              ...(startPoint.startsWith('refs/')
                ? GIT_EXACT_CATALOGUE_REF_ARGS
                : []),
              'checkout',
              '-b',
            ]
          : [...GIT_EXACT_CATALOGUE_REF_ARGS, 'branch']),
        refValue(field('name')),
        startPoint,
        ...(kind === 'checkout-new-branch' && startPoint.startsWith('refs/')
          ? ['--']
          : []),
      ];
      break;
    }
    case 'rename-current-branch':
      args = ['branch', '-m', refValue(field('name'))];
      break;
    case 'delete-branch':
      args = ['branch', '-d', refValue(field('branch'))];
      break;
    case 'force-delete-branch':
      args = ['branch', '-D', refValue(field('branch'))];
      break;
    // CAN-10710: a `forceAtTip` delete reads the commit Git deleted from its
    // `Deleted branch <b> (was <id>).` line, so that one command runs in the
    // C locale with full-length ids.
    case 'force-delete-branch-reporting': {
      const hashLength = field('hashLength');
      if (hashLength !== 40 && hashLength !== 64) throw invalid();
      args = [
        '-c',
        `core.abbrev=${hashLength}`,
        'branch',
        '-D',
        refValue(field('branch')),
      ];
      locale = { LC_ALL: 'C', LANGUAGE: 'C' };
      break;
    }
    // CAN-10710: recreates a branch `forceAtTip` deleted after it moved; Git
    // refuses it when the branch exists again.
    case 'create-branch-at':
      args = [
        'branch',
        '--no-track',
        refValue(field('branch')),
        objectId(field('commit')),
      ];
      break;
    case 'delete-branch-ref':
      args = [
        'update-ref',
        '-d',
        `refs/heads/${refValue(field('branch'))}`,
        objectId(field('tip')),
      ];
      break;
    // CAN-5517: fetch and pull, unbounded like every effect (Q11).
    case 'fetch-origin': {
      const prune = field('prune');
      if (typeof prune !== 'boolean') throw invalid();
      args = prune ? ['fetch', '--prune', 'origin'] : ['fetch', 'origin'];
      break;
    }
    case 'pull-fast-forward':
      args = ['pull', '--ff-only', 'origin', refValue(field('branch'))];
      break;
    case 'pull-rebase':
      args = [
        'pull',
        '--rebase',
        '--autostash',
        'origin',
        refValue(field('branch')),
      ];
      break;
    case 'rebase-state-path': {
      const name = field('name');
      if (name !== 'rebase-merge' && name !== 'rebase-apply') throw invalid();
      args = ['rev-parse', '--git-path', name];
      break;
    }

    case 'worktree-add': {
      const path = field('path');
      const create = field('create');
      const startPoint = field('startPoint');
      if (
        typeof path !== 'string' ||
        !isHostAbsolute(os, path) ||
        path.includes('\0') ||
        typeof create !== 'boolean'
      )
        throw invalid();
      // CAN-9221: worktree create's revision 2 modes.
      const track = field('track');
      const noGuessRemote = field('noGuessRemote');
      if (
        (track !== undefined && typeof track !== 'boolean') ||
        (noGuessRemote !== undefined && typeof noGuessRemote !== 'boolean')
      )
        throw invalid();
      args = [
        '-c',
        nullHooksPath(os),
        ...(typeof startPoint === 'string' && startPoint.startsWith('refs/')
          ? GIT_EXACT_CATALOGUE_REF_ARGS
          : []),
        'worktree',
        'add',
        ...(track === true ? ['--track'] : []),
        ...(noGuessRemote === true ? ['--no-guess-remote'] : []),
        ...(create
          ? ['-b', refValue(field('branch')), path]
          : [path, refValue(field('branch'))]),
        ...(create && startPoint !== null ? [refValue(startPoint)] : []),
      ];
      break;
    }
    case 'worktree-remove': {
      const path = field('path');
      if (
        typeof path !== 'string' ||
        !isHostAbsolute(os, path) ||
        path.includes('\0')
      )
        throw invalid();
      args = ['worktree', 'remove', '--force', '--', path];
      break;
    }
    case 'worktree-prune':
      args = ['worktree', 'prune'];
      break;
    // CAN-9912: a repository shadow's detached checkout of origin's default.
    case 'shadow-worktree-add': {
      const path = field('path');
      if (
        typeof path !== 'string' ||
        !isHostAbsolute(os, path) ||
        path.includes('\0')
      )
        throw invalid();
      args = [
        '-c',
        nullHooksPath(os),
        'worktree',
        'add',
        '--detach',
        '--',
        path,
        `refs/remotes/origin/${refValue(field('branch'))}`,
      ];
      break;
    }
    case 'shadow-checkout-detached':
      args = [
        '-c',
        nullHooksPath(os),
        'checkout',
        '--detach',
        `refs/remotes/origin/${refValue(field('branch'))}`,
      ];
      break;
    case 'merge-worktree-list':
      args = ['worktree', 'list', '--porcelain'];
      break;
    case 'merge-worktree-add':
    case 'merge-worktree-remove': {
      const path = field('path');
      if (typeof path !== 'string' || !isHostAbsolute(os, path))
        throw invalid();
      args =
        kind === 'merge-worktree-add'
          ? ['worktree', 'add', path, refValue(field('branch'))]
          : ['worktree', 'remove', '--force', '--', path];
      break;
    }
    case 'merge-local':
      args = ['merge', '--no-edit', refValue(field('branch'))];
      break;
    case 'merge-abort':
      args = ['merge', '--abort'];
      break;
    case 'merge-head':
      args = ['rev-parse', 'HEAD'];
      break;
    case 'stash-list':
      args = ['stash', 'list'];
      break;
    case 'porcelain-status':
      args = ['status', '--porcelain=v1'];
      break;
    case 'restore-from-head':
      args = [
        '--literal-pathspecs',
        'restore',
        '--source=HEAD',
        '--staged',
        '--worktree',
        '--',
        ...relativePaths(os, field('paths')),
      ];
      break;
    case 'remove-paths':
      args = [
        '--literal-pathspecs',
        'rm',
        '-f',
        '--',
        ...relativePaths(os, field('paths')),
      ];
      break;
    case 'checkout-paths-from-ref': {
      const ref = field('ref');
      const paths = relativePaths(os, field('paths'));
      args =
        ref === 'HEAD'
          ? ['--literal-pathspecs', 'checkout', 'HEAD', '--', ...paths]
          : [
              '--literal-pathspecs',
              'checkout',
              nonHeadRef(ref),
              '--',
              ...paths,
            ];
      break;
    }
    case 'reset-hard': {
      const hooks = optionalDisableHooksArgs(os, field('disableHooks'));
      const ref = field('ref');
      args =
        ref === 'HEAD'
          ? [...hooks, 'reset', '--hard', 'HEAD']
          : [...hooks, 'reset', '--hard', nonHeadRef(ref)];
      break;
    }
    case 'clean-fd':
      args = [
        ...optionalDisableHooksArgs(os, field('disableHooks')),
        'clean',
        '-fd',
      ];
      break;
    case 'delete-head-ref':
      args = [
        ...optionalDisableHooksArgs(os, field('disableHooks')),
        'update-ref',
        '-d',
        'HEAD',
      ];
      break;
    case 'read-tree-empty':
      args = [
        ...optionalDisableHooksArgs(os, field('disableHooks')),
        'read-tree',
        '--empty',
      ];
      break;
    case 'read-tree-reset':
      args = [
        ...optionalDisableHooksArgs(os, field('disableHooks')),
        'read-tree',
        '--reset',
        '-u',
        objectId(field('treeSha')),
      ];
      break;
    case 'update-turn-ref': {
      const namespace = field('namespace');
      if (namespace !== 'trees' && namespace !== 'pairs') throw invalid();
      const workspaceId = turnRefSegment(field('workspaceId'));
      const storageKey = turnRefSegment(field('storageKey'));
      const suffix = turnRefSuffixValue(namespace, field('refSuffix'));
      const turnNamespace =
        namespace === 'trees' ? 'turn-diff-trees' : 'turn-diff-pairs';
      args = [
        'update-ref',
        `refs/app/${turnNamespace}/${workspaceId}/${storageKey}/${suffix}`,
        objectIdRef(field('treeSha')),
      ];
      break;
    }
    case 'apply-patch': {
      const patch = field('patch');
      const mode = field('mode');
      const unidiffZero = field('unidiffZero');
      if (
        typeof patch !== 'string' ||
        patch.length === 0 ||
        patch.length > WORKER_GIT_PATCH_MAX_CHARS ||
        patch.includes('\0') ||
        (mode !== 'index' && mode !== 'three-way') ||
        (unidiffZero !== undefined && typeof unidiffZero !== 'boolean')
      )
        throw invalid();
      stdin = patch;
      args =
        mode === 'index'
          ? [
              'apply',
              '--index',
              ...(unidiffZero === true ? ['--unidiff-zero'] : []),
            ]
          : ['apply', '--3way', '--whitespace=nowarn'];
      break;
    }
    case 'unmerged-files':
      args = ['ls-files', '--unmerged'];
      break;
    case 'remote-get-origin-url':
      args = ['remote', 'get-url', 'origin'];
      break;
    case 'remote-add-origin': {
      const remoteUrl = field('remoteUrl');
      if (typeof remoteUrl !== 'string' || !isSafeWorkerGitRemoteUrl(remoteUrl))
        throw invalid();
      args = ['remote', 'add', '--', 'origin', remoteUrl];
      break;
    }
    case 'remote-remove-origin':
      args = ['remote', 'remove', 'origin'];
      break;
    case 'rev-list-head-count':
      args = ['rev-list', '--count', 'HEAD'];
      break;
    case 'pull-origin-allow-unrelated': {
      const strategy = field('strategy');
      if (strategy !== 'theirs' && strategy !== 'ours') throw invalid();
      args = [
        'pull',
        '--no-rebase',
        '--no-edit',
        '-X',
        strategy,
        '--allow-unrelated-histories',
        'origin',
        `refs/heads/${refValue(field('branch'))}`,
      ];
      break;
    }
    case 'push-origin-upstream': {
      const targetBranch = field('targetBranch');
      if (targetBranch === undefined) {
        args = ['push', '-u', 'origin', 'HEAD'];
      } else {
        args = ['push', '-u', 'origin', `HEAD:${refValue(targetBranch)}`];
      }
      break;
    }
    case 'remote-symbolic-head':
      args = ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'];
      break;
    case 'remote-set-head':
      args = [
        'remote',
        'set-head',
        'origin',
        '--',
        nonHeadRef(field('branch')),
      ];
      break;
    case 'ls-remote-symref-head':
      args = ['ls-remote', '--symref', 'origin', 'HEAD'];
      timeoutMs = FETCH_TIMEOUT_MS;
      break;
    default:
      throw invalid();
  }
  if (!SUPPORTED.has(os))
    throw new GitRepositoryWriteError('unsupported_command');
  const base = askpassOff
    ? withoutAskpass(environment)
    : signIn && os === 'win32' && timeoutMs === undefined
      ? credentialSignInEnvironment(environment)
      : nonInteractiveEnvironment(environment);
  const env = childEnvironmentFor(
    os,
    locale === undefined
      ? base
      : {
          // Any spelling of the locale keys gives way to the C locale.
          ...Object.fromEntries(
            Object.entries(base).filter(
              ([key]) => !/^(?:LC_ALL|LANGUAGE)$/i.test(key),
            ),
          ),
          ...locale,
        },
  );
  return (executable) => {
    if (typeof executable !== 'string' || !isHostAbsolute(os, executable))
      throw new GitRepositoryWriteError('git_unavailable');
    return Object.freeze({
      file: executable,
      args: Object.freeze([...args]),
      env,
      timeoutMs,
      ...(stdin !== undefined ? { stdin } : {}),
    });
  };
}

export interface GitWriteHostOptions {
  readonly os: PlatformOperatingSystem;
  /** Daemon-owned credential authority; no token is supplied by the peer. */
  readonly githubLeases?: GitHubCredentialLeasePort;
  /**
   * Daemon's own startup env after claim-marker removal. A request's own
   * forwarded environment replaces it for that command only (CAN-5496).
   */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /**
   * The absolute Git a command runs: the read host's selection, so a daemon
   * selects Git once. Aborted only when this host stops.
   */
  readonly selectExecutable: (signal: AbortSignal) => Promise<string>;
}

/** Private seams, reachable only by relative import (tests). */
export interface GitWriteHostSeams {
  readonly operations?: Partial<SupervisionOperations>;
  readonly fetchTimeoutMs?: number;
  /** Starts a command's child (tests drive a fake one). */
  readonly spawn?: typeof spawn;
  /** Windows: how long Git's pipes may outlive its exit. */
  readonly pipeDrainMs?: number;
}

export interface GitWriteHost {
  /** The `worker.git` branch writes. Commands take no signal (Q11). */
  readonly port: GitRepositoryWritePort;
  /**
   * Refuses new commands and waits for started ones to end, killing none;
   * `cleanup_unconfirmed` if `signal` aborts first.
   */
  stop(
    this: void,
    signal: AbortSignal,
  ): Promise<{ readonly state: 'stopped' | 'cleanup_unconfirmed' }>;
}

/**
 * The startup snapshot, or a request's forwarded environment, copied without
 * undefined values; `null` when a child cannot hold it.
 */
function environmentOf(source: unknown): GitReadEnvironment | null {
  try {
    if (typeof source !== 'object' || source === null) return null;
    const copied: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source))
      if (value !== undefined) copied[key] = value;
    return validateEnvironment(copied);
  } catch {
    return null;
  }
}

function credentialRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'The Git credential lease was refused.',
    retry: { kind: 'never' },
  });
}

/**
 * CAN-4731: a locked vault is the one lease refusal the user can repair, so
 * it is typed. It still refuses: the user's own credential helper could push
 * as a different GitHub identity.
 */
function lockedVaultRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'The vault that holds the GitHub credential is locked.',
    details: { credential: 'locked' },
    retry: { kind: 'never' },
  });
}

export function repositoryCreationEnvironment(
  os: PlatformOperatingSystem,
  environment: GitChildEnvironment,
): GitReadEnvironment {
  if (hasForwardedCredential(environment))
    throw new GitRepositoryWriteError('unsupported_command');
  return childEnvironmentFor(
    os,
    os === 'win32' && requestsGitCredentialSignIn(environment)
      ? credentialSignInEnvironment(environment)
      : nonInteractiveEnvironment(environment),
  );
}

function hasForwardedCredential(environment: GitChildEnvironment): boolean {
  for (const [key, value] of Object.entries(environment)) {
    const name = key.toUpperCase();
    if (
      name === 'GH_TOKEN' ||
      name === 'GITHUB_TOKEN' ||
      name.includes('ASKPASS')
    )
      return true;
    if (
      name === 'GIT_CONFIG_PARAMETERS' ||
      name === 'GIT_CONFIG' ||
      name === 'GIT_CONFIG_GLOBAL' ||
      name === 'GIT_CONFIG_SYSTEM'
    )
      return true;
    if (
      /^GIT_CONFIG_KEY_\d+$/.test(name) &&
      value?.toLowerCase().startsWith('credential.')
    )
      return true;
  }
  return false;
}

/**
 * The daemon's Git write host for the `worker.git` branch writes: fixed
 * commands over the supplied environment, run to completion. A caller's abort
 * never reaches a child; only the bounded fetch is killed, at its timeout.
 */
export function createGitWriteHost(options: GitWriteHostOptions): GitWriteHost {
  return createGitWriteHostWith(options, {});
}

export function createGitWriteHostWith(
  options: GitWriteHostOptions,
  seams: GitWriteHostSeams,
): GitWriteHost {
  const { os } = options;
  const environment = environmentOf(options.environment);
  const childOptions = createChildServices(os).childProcessOptions({
    lifetime: 'owned',
  });
  const operations: SupervisionOperations = {
    ...NODE_SUPERVISION,
    ...seams.operations,
  };
  const stopping = new AbortController();
  let active = 0;
  const idleWaiters = new Set<() => void>();

  function begin(): () => void {
    active += 1;
    let ended = false;
    return (): void => {
      if (ended) return;
      ended = true;
      active -= 1;
      if (active === 0) idleWaiters.forEach((wake) => wake());
    };
  }

  function execute(
    plan: GitWritePlan,
    cwd: string,
    kind?: GitRepositoryWrite['kind'],
  ): Promise<GitRepositoryWriteOutput> {
    return new Promise((resolve, reject) => {
      const end = begin();
      let child: ReturnType<typeof spawn>;
      try {
        child = (seams.spawn ?? spawn)(plan.file, [...plan.args], {
          ...childOptions,
          cwd,
          // Git's messages are classified below, so they stay English.
          env: childEnvironmentFor(os, { ...plan.env, LANGUAGE: 'C' }),
          stdio: [plan.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        end();
        reject(spawnFailure(error));
        return;
      }
      if (plan.stdin !== undefined && child.stdin) {
        child.stdin.on('error', () => undefined);
        child.stdin.end(plan.stdin, 'utf8');
      }
      const decoder = new StringDecoder('utf8');
      const chunks: string[] = [];
      let bytes = 0;
      // Output past the limit is dropped, never a reason to stop an effect.
      child.stdout?.on('data', (chunk: Buffer) => {
        if (bytes > MAX_STDOUT_BYTES) return;
        bytes += chunk.byteLength;
        if (bytes <= MAX_STDOUT_BYTES) chunks.push(decoder.write(chunk));
      });
      child.stdout?.on('error', () => undefined);
      // Kept only to classify a failure here; it never leaves this host.
      const stderrDecoder = new StringDecoder('utf8');
      let stderrTail = '';
      let stderrTruncated = false;
      child.stderr?.on('data', (chunk: Buffer) => {
        const next = stderrTail + stderrDecoder.write(chunk);
        if (next.length > MAX_STDERR_TAIL) {
          stderrTruncated = true;
          stderrTail = next.slice(-MAX_STDERR_TAIL);
        } else {
          stderrTail = next;
        }
      });
      child.stderr?.on('error', () => undefined);
      let timedOut = false;
      const timeoutMs =
        plan.timeoutMs === undefined
          ? undefined
          : (seams.fetchTimeoutMs ?? plan.timeoutMs);
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              const pid = child.pid;
              if (pid === undefined || child.exitCode !== null) return;
              timedOut = true;
              // taskkill's SystemRoot is the child's, as the read host's is.
              const systemRoot = windowsEnvironmentValue(
                plan.env,
                'SystemRoot',
              );
              void killProcessTree(
                os,
                { pid, mode: 'force' },
                os === 'win32' && systemRoot !== undefined
                  ? { ...operations, systemRoot: (): string => systemRoot }
                  : operations,
              )
                // The close event still settles the request.
                .catch(() => undefined);
            }, timeoutMs);
      let drain: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      /** Settles the request once, from its first close, drain or error. */
      const settle = (
        outcome:
          | { readonly error: GitRepositoryWriteError }
          | { readonly code: number | null; readonly signal: string | null },
      ): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (drain) clearTimeout(drain);
        end();
        if ('error' in outcome) {
          reject(outcome.error);
          return;
        }
        const { code, signal } = outcome;
        if (timedOut) {
          reject(new GitRepositoryWriteError('timeout'));
          return;
        }
        if (signal !== null || code === null) {
          reject(
            new GitRepositoryWriteError('exit_status', {
              signal:
                signal !== null &&
                Object.prototype.hasOwnProperty.call(constants.signals, signal)
                  ? signal
                  : 'other',
            }),
          );
          return;
        }
        chunks.push(decoder.end());
        const stdout = chunks.join('');
        if (code === 0) {
          resolve({ exitCode: code, stdout });
          return;
        }
        const stderr = stderrTail + stderrDecoder.end();
        const captureCommitOutput = kind === 'commit-message';
        const failure = classifyGitWriteFailure(
          stderr,
          stdout,
          captureCommitOutput,
        );
        const commitOutput =
          captureCommitOutput && failure !== 'nothingToCommit'
            ? boundedCommitFailureOutput(stderr, stdout, stderrTruncated)
            : undefined;
        resolve({
          exitCode: code,
          stdout,
          failure,
          // Keep the ordinary Git failure vocabulary stable. Shadow health
          // can explain an unreachable origin without copying stderr or URLs.
          ...(kind === 'fetch-origin' &&
            /^(?:fatal:|ssh:).*?(?:does not appear to be a git repository|repository .* not found|could not resolve (?:host|hostname)|failed to connect|connection refused|network is unreachable|could not read from remote repository)/im.test(
              stderr,
            ) && { originUnavailable: true }),
          ...(commitOutput !== undefined && { commitOutput }),
        });
      };
      // Windows: a helper Git started (an fsmonitor daemon, a credential
      // manager) can inherit Git's pipes and outlive it, so 'close' may never
      // come. After a drain the exit decides the result, with the output read
      // so far: Git itself has exited and its own output is expected to be
      // read well within the drain, so only a helper's writes are lost.
      // Then the pipes are let go.
      if (os === 'win32')
        child.once('exit', (code, signal) => {
          drain = setTimeout(() => {
            settle({ code, signal });
            child.stdout?.destroy();
            child.stderr?.destroy();
          }, seams.pipeDrainMs ?? WINDOWS_PIPE_DRAIN_MS);
        });
      child.once('error', (error) => {
        if (child.pid !== undefined) return;
        settle({ error: spawnFailure(error) });
      });
      child.once('close', (code, signal) => settle({ code, signal }));
    });
  }

  async function run(
    write: GitRepositoryWrite,
    cwd: string,
    forwarded?: GitChildEnvironment,
    signal?: AbortSignal,
  ): Promise<GitRepositoryWriteOutput> {
    if (stopping.signal.aborted) throw new GitRepositoryWriteError('stopped');
    if (signal?.aborted) throw new GitRepositoryWriteError('cancelled');
    // Validated per request and used for this command only; selection keeps
    // the snapshot (CAN-5496 D2).
    const commandEnvironment =
      forwarded === undefined ? environment : environmentOf(forwarded);
    if (
      commandEnvironment === null ||
      typeof cwd !== 'string' ||
      !isHostAbsolute(os, cwd)
    )
      throw invalid();
    // CAN-9905: only a forwarded request environment can ask for a sign-in.
    const plan = gitWriteCommandFor(
      os,
      write,
      commandEnvironment,
      forwarded !== undefined && requestsGitCredentialSignIn(forwarded),
    );
    const end = begin();
    try {
      let executable: string;
      try {
        executable = await options.selectExecutable(stopping.signal);
      } catch {
        throw new GitRepositoryWriteError(
          stopping.signal.aborted ? 'stopped' : 'git_unavailable',
        );
      }
      if (stopping.signal.aborted) throw new GitRepositoryWriteError('stopped');
      // CAN-9912: selection can wait (it may read preferences). A request
      // cancelled meanwhile launches nothing; execute spawns synchronously.
      if (signal?.aborted) throw new GitRepositoryWriteError('cancelled');
      if (write.kind !== 'push-head')
        return await execute(plan(executable), cwd, write.kind);
      // K10: the recipient gets credentials only from the daemon authority.
      if (forwarded !== undefined && hasForwardedCredential(forwarded))
        throw credentialRefusal();
      const request = {
        purpose: 'git-push',
        audience: { operation: 'worker.git.push', key: write.key },
      } as const;
      const minted = await options.githubLeases?.mint({
        ...request,
        expiresAt: performance.now() + 30_000,
      });
      // CAN-4731: with no GitHub credential in the vault, push as main's
      // in-process push does, with the request's token-free environment, so
      // an SSH remote uses its agent and an HTTPS remote the user's own
      // credential helper. Forwarded credential authority is refused above,
      // and every other refusal (blocked, stale, failed) stays a refusal.
      if (minted?.kind === 'refused' && minted.reason === 'absent') {
        // The mint may have waited past stop(), as a minted lease's delivery does.
        if (stopping.signal.aborted)
          throw new GitRepositoryWriteError('stopped');
        return await execute(plan(executable), cwd);
      }
      if (minted?.kind === 'refused' && minted.reason === 'locked')
        throw lockedVaultRefusal();
      if (minted?.kind !== 'minted') throw credentialRefusal();
      try {
        const delivered = await minted.lease.deliver(request, (material) => {
          if (stopping.signal.aborted)
            return Promise.reject(new GitRepositoryWriteError('stopped'));
          const selected = plan(executable);
          // execute spawns synchronously, while serialized lease admission holds.
          return execute(
            {
              ...selected,
              env: {
                ...selected.env,
                GH_TOKEN: new TextDecoder().decode(material),
              },
            },
            cwd,
          );
        });
        if (delivered.kind !== 'delivered') throw credentialRefusal();
        return await delivered.value;
      } finally {
        minted.lease.revoke();
      }
    } finally {
      end();
    }
  }

  function stop(
    signal: AbortSignal,
  ): Promise<{ readonly state: 'stopped' | 'cleanup_unconfirmed' }> {
    stopping.abort(new GitRepositoryWriteError('stopped'));
    return new Promise((settle) => {
      if (active === 0) return settle({ state: 'stopped' });
      if (signal.aborted) return settle({ state: 'cleanup_unconfirmed' });
      const finish = (state: 'stopped' | 'cleanup_unconfirmed'): void => {
        idleWaiters.delete(wake);
        signal.removeEventListener('abort', abort);
        settle({ state });
      };
      const wake = (): void => finish('stopped');
      const abort = (): void => finish('cleanup_unconfirmed');
      idleWaiters.add(wake);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  return Object.freeze({ port: Object.freeze({ run }), stop });
}
