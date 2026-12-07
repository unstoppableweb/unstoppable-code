import {
  observeGitCommonDirectory,
  observeGitOriginUrl,
  observeGitBranchPresence,
  invalidateObservedGitRefs,
} from './git-observation';
import { LEGACY_MAX_OUTPUT_BYTES, quoteGitPath } from './git-quote';
import {
  assertWorkingDirectoryAvailable,
  workingDirectoryLaunchError,
} from '@canopy/desktop-shared/node/lib/working-directory';
import {
  classifyGitError,
  rethrowClassifiedGitError,
} from './git-error-classification';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { devNull } from 'node:os';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promisify } from 'node:util';
import {
  hostPlatformOperatingSystem,
  windowsExecutable,
} from '@canopy/core-platform';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type {
  ChangedFileInfo,
  ChangedFileStatus,
  FileDiffImagePreview,
  ListBranchesResponse,
} from '@canopy/desktop-shared/types';
import {
  addGitWorktree,
  classifyWorktreeAddFailure,
  readGitHeadState,
  appendBranchSuffix,
  checkoutGitBranch,
  createGitBranch,
  deleteGitBranch,
  GIT_BRANCH_LIST_REF_ARGS,
  GIT_BRANCH_TRACKING_CONFIG_PATTERN,
  createAndVerifyGitCheckout,
  GIT_EXACT_CATALOGUE_REF_ARGS,
  gitChangeSetReadArgs,
  gitReviewFingerprintReadArgs,
  REVIEW_PATCH_MAX_BYTES,
  hasGitBranchRefConflict,
  listGitBranches,
  parentBranchNames,
  parseGitCheckedOutBranches,
  parseGitWorktreeListPorcelain,
  selectAvailableGitBranchName,
  mergeGitBranches,
  type GitMergeWritePort,
  type GitBranchDeletePort,
  type GitBranchNameReads,
  type GitBranchWritePort,
  type GitChangeSetReader,
  assertGitRefName,
  originBranchRefspec,
  parseRemoteDefaultBranch,
  type GitRefName,
} from '@canopy/core-runtime/node/git';
import {
  ReviewFingerprintUnavailableError,
  type ReviewFingerprintReader,
} from '@canopy/core-runtime/node/review';
import { getResolvedGitExecutableForSpawn } from './git-executable';
import {
  isGitCloneProgressLine,
  parseGitCloneProgressLine,
  redactRemoteUrlCredentialsInText,
  type GitCloneProgressUpdate,
} from './git-clone-progress';
import {
  estimateUntrackedChanges,
  estimateUntrackedInsertions,
  MAX_UNTRACKED_FILES,
} from './untracked-line-estimate';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import { withGitRequestContextEnv } from '@canopy/desktop-shared/node/git-request-context';
import {
  assertScopedWorktreeAddAttributes,
  scopedWorktreeAddLaunch,
} from './git-attribute-source-scope';
import {
  getCurrentBranch,
  getCurrentBranchDisplayName,
  getRemoteDefaultBranch,
  getRepoRootFromWorktree,
  hasUncommittedChanges,
  setGitExecutableResolver,
} from '@canopy/desktop-shared/lib/git';
import { BRAND } from '@canopy/brand/current';
import {
  lowerSpawnedProcessPriority,
  prepareBackgroundProcessLaunch,
} from './background-process';
import { getCanopyJsonPath, writeCanopyJson } from './canopy-json';
import {
  invalidateGitFetchFreshness,
  readGitFetchFreshness,
  recordGitFetchFailure,
  recordGitFetchSuccess,
  type GitFetchFreshnessIdentity,
} from './git-fetch-freshness';
import { getWorktreeDeleteTimeoutMs } from './worktree-delete-config';
import {
  terminateProcessesReferencingPath,
  withLinuxWorktreeRemovalVerification,
  WorktreeProcessCleanupError,
} from './worktree-process-cleanup';
import { removeWindowsWorktreeReparsePoints } from './windows-worktree-reparse-points';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { refuseOptionLikeWorktreePath } from '@canopy/desktop-shared/node/lib/worktree-path-refusal';
export { removeWindowsWorktreeReparsePoints } from './windows-worktree-reparse-points';
import {
  bufferContainsLfsAttributes,
  fileContainsLfsAttributes,
  MAX_GIT_ATTRIBUTES_INSPECTION_BYTES,
} from '../shared-containers/git-lfs';

const execFileAsync: typeof execFile.__promisify__ = promisify(execFile);
if (typeof setGitExecutableResolver === 'function') {
  setGitExecutableResolver(getResolvedGitExecutableForSpawn);
}
export const WORKTREE_GIT_TIMEOUT_MS = 30_000;
const SHARED_CONTAINER_GIT_REMOTE_TIMEOUT_MS = 10_000;
/**
 * Push budget for the shared-container recovery flow.
 *
 * Deliberately separate from `SHARED_CONTAINER_GIT_REMOTE_TIMEOUT_MS`, which
 * is sized for metadata probes (`ls-remote` / `cat-file`). A push transfers
 * objects, so a large repository or a slow uplink routinely needs more than
 * the probe budget. Sharing the probe timeout made the recovery button fail
 * permanently for exactly those users, because every retry hit the same
 * ceiling.
 */
const SHARED_CONTAINER_GIT_PUSH_TIMEOUT_MS = 120_000;
const CHECK_IGNORE_CHUNK_SIZE = 5_000;
const IGNORED_LISTING_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_DIFF_PREVIEW_BYTES = 5 * 1024 * 1024;

export interface RawGitTreeUsage {
  fileCount: number;
  totalBytes: bigint;
}

export class RawGitTreeSymlinkUnsupportedError extends Error {
  constructor() {
    super('Raw Git tree contains a symbolic link');
    this.name = 'RawGitTreeSymlinkUnsupportedError';
  }
}

export interface MaterializeGitCommitRawOptions {
  /**
   * Optional guards. Shared-container base checkouts pass neither: their bytes
   * come from the caller's own authenticated access to a repository whose share
   * the recipient explicitly accepted, so they are neither charged to the
   * artifact quota nor capped.
   */
  maxFiles?: number;
  maxBytes?: bigint;
  rejectSymlinks?: boolean;
  /**
   * Defaults to true for replica materialization, where missing promisor blobs
   * may be fetched while authenticated access is available. Set false only
   * when every required blob has already been materialized locally.
   */
  allowPromisorFetch?: boolean;
  resolveDestination: (relativePath: string) => string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const IMAGE_DIFF_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export {
  commitWithMessage,
  getCommitLog,
  getCurrentBranch,
  getFullDiff,
  getRepoRootFromWorktree,
  getRemoteDefaultBranch,
  getRemoteHeadBranch,
  getLocalRemoteHeadBranch,
  setLocalRemoteHeadBranch,
  getUncommittedDiff,
  getCanopyJsonHash,
  hasBranchBeenPushedToRemote,
  readBranchPublication,
  hasRemoteTrackingBranch,
  hasUncommittedChanges,
  hasUnpulledCommits,
  hasUnpushedCommits,
  pushBranch,
  pushCommitToBranch,
  resetRemoteDefaultBranchCacheForTests,
  stageAllChanges,
} from '@canopy/desktop-shared/lib/git';

export { getCurrentBranchDisplayName };

/**
 * CAN-8378: cancelling a Git call also ends the processes Git started (a
 * `core.fsmonitor` hook, transport helpers). They are found and signalled while
 * Git is still alive, then Node ends Git as before: `taskkill /T` on Windows, a
 * one-snapshot `ps` walk of every descendant on POSIX. Calls without a signal
 * are untouched.
 */
/** `%SystemRoot%\\System32\\taskkill.exe`, never a PATH lookup; `null` when SystemRoot is not absolute. */
function systemTaskkill(): string | null {
  try {
    return windowsExecutable(
      process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
      'taskkill.exe',
    );
  } catch {
    return null;
  }
}

const GIT_HELPER_TERMINATE_GRACE_MS = 3_000;
const PS_COLUMNS = 'pid=,ppid=,lstart=';

/** Node's own abort error: a cancelled call never reports a Git failure. */
function gitCancelledError(signal: AbortSignal): Error {
  const cause: unknown = signal.reason;
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
    cause,
  });
}

/** Node's `timeout` shape (`killed`, SIGTERM, `code: null`), which callers read, even when Git exited during the helper walk. */
function gitTimedOutError(error: unknown): Error {
  return Object.assign(
    error instanceof Error ? error : new Error('Git timed out'),
    { killed: true, signal: 'SIGTERM', code: null },
  );
}

/**
 * Awaits a Git launched under `cancel`. A cancelled call reports the cancel
 * and a timed-out one Node's timeout shape, even if Git exited 0 while its
 * helpers were being ended; other failures go to `fail`. A cancel wins over
 * an earlier timeout: the caller that aborted gets its own reason back.
 */
async function settleGit<T>(
  pending: Promise<T> & { child: ChildProcess },
  cancel: ReturnType<typeof gitTreeCancel>,
  signal: AbortSignal | undefined,
  fail: (error: unknown) => Promise<never>,
): Promise<T> {
  cancel.track(pending.child);
  const result = await pending
    .finally(() => cancel.done())
    .catch((error: unknown) => {
      if (signal?.aborted) throw gitCancelledError(signal);
      return fail(cancel.timedOut() ? gitTimedOutError(error) : error);
    });
  if (signal?.aborted) throw gitCancelledError(signal);
  if (cancel.timedOut()) return fail(gitTimedOutError(undefined));
  return result;
}

/**
 * Ends Git and the processes it started when `signal` aborts or `timeoutMs`
 * passes, whichever comes first; the other is then a no-op. Replaces Node's
 * own `timeout`, which ends only Git.
 */
function gitTreeCancel(
  signal: AbortSignal | undefined,
  timeoutMs?: number,
): {
  readonly signal?: AbortSignal;
  track(child: ChildProcess): void;
  done(): void;
  timedOut(): boolean;
} {
  const timeout = timeoutMs !== undefined && timeoutMs > 0;
  if (!signal && !timeout)
    return {
      track: () => undefined,
      done: () => undefined,
      timedOut: () => false,
    };
  const endGit = new AbortController();
  let git: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ending = false;
  let walked = false;
  let timedOut = false;
  // A helper Git left behind can hold Git's output pipes open; once a
  // cancelled Git has exited, the call settles without waiting for it.
  const release = (): void => {
    git?.stdout?.destroy();
    git?.stderr?.destroy();
  };
  const onAbort = (): void => {
    // A cancel during the timeout's helper walk settles when the walk ends, within the listing's 5 s, so the helpers are always signalled first.
    if (ending) {
      if (walked) endGit.abort(signal?.reason);
      return;
    }
    ending = true;
    clearTimeout(timer);
    if (!timedOut) signal?.removeEventListener('abort', onAbort);
    // A timeout ends Git as Node's `timeout` did; a cancel, even one during the timeout's walk, aborts it.
    const end = (): void => {
      walked = true;
      if (timedOut && !signal?.aborted) {
        // The streams close before the kill, as Node's execFile timeout does.
        release();
        git?.kill('SIGTERM');
      } else endGit.abort(signal?.reason);
    };
    if (git && (git.exitCode !== null || git.signalCode !== null))
      return release();
    const pid = git?.pid;
    const taskkill =
      hostPlatformOperatingSystem() === 'win32' ? systemTaskkill() : null;
    if (
      pid === undefined ||
      (hostPlatformOperatingSystem() === 'win32' && !taskkill)
    )
      return end();
    // A launch can throw (spawn EPERM); that must not escape a timer or listener, and Git still ends.
    try {
      if (taskkill) {
        // shortcut: taskkill resolves the PID after Git's liveness check, so a Git that exits in between and a new process given its PID would have that tree ended; assign Git to a Job Object at launch (Windows-lane follow-up).
        execFile(
          taskkill,
          ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true, timeout: 5_000 },
          end,
        );
        return;
      }
      // execFile drops `detached`, so Git has no process group to signal.
      // shortcut: a helper that detached before the cancel (watchman, fsmonitor--daemon) is left running, which is intended for shared daemons.
      const root = pid;
      execFile(
        '/bin/ps',
        ['-A', '-o', PS_COLUMNS],
        { timeout: 5_000 },
        (error, stdout) => {
          // Git exited during the listing: its PID may name another process now.
          if (git && (git.exitCode !== null || git.signalCode !== null))
            return end();
          if (error)
            // eslint-disable-next-line no-console
            console.warn(
              "[git] Could not list a cancelled Git call's helpers",
              {
                error,
              },
            );
          else {
            const helpers = descendantPidsOf(root, stdout);
            const started = psStartTimes(stdout);
            signalGitHelpers(helpers, 'SIGTERM');
            // As the clone path does: SIGKILL whatever ignored SIGTERM, but only
            // a PID whose start time is unchanged, never a reused one.
            if (helpers.length > 0)
              setTimeout(() => {
                // A re-read that can't launch sends no SIGKILL, the safe side.
                try {
                  execFile(
                    '/bin/ps',
                    ['-o', PS_COLUMNS, '-p', helpers.join(',')],
                    { timeout: 5_000 },
                    (_error, again) => {
                      const now = psStartTimes(again);
                      // shortcut: a PID reused within the same second, or between this read and the kill, is still signalled; use process handles (pidfd) if Node exposes them.
                      signalGitHelpers(
                        helpers.filter(
                          (pid) =>
                            now.get(pid) !== undefined &&
                            now.get(pid) === started.get(pid),
                        ),
                        'SIGKILL',
                      );
                    },
                  );
                } catch (error) {
                  warnHelperLaunchFailed(error);
                }
              }, GIT_HELPER_TERMINATE_GRACE_MS).unref();
          }
          end();
        },
      );
    } catch (error) {
      warnHelperLaunchFailed(error);
      end();
    }
  };
  if (signal?.aborted) {
    ending = true;
    endGit.abort(signal.reason);
  } else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: endGit.signal,
    track: (child): void => {
      git = child;
      child.once('exit', () => {
        if (ending) release();
      });
      if (timeout && !ending)
        timer = setTimeout(() => {
          if (ending) return;
          timedOut = true;
          onAbort();
        }, timeoutMs);
    },
    done: (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
    timedOut: () => timedOut,
  };
}

/** Logs a helper launch that threw, by error name and code only: its arguments name PIDs and paths. */
function warnHelperLaunchFailed(error: unknown): void {
  const name: unknown = Reflect.get(Object(error), 'name');
  const code: unknown = Reflect.get(Object(error), 'code');
  // eslint-disable-next-line no-console
  console.warn('[git] Could not launch the helper walk for a Git call', {
    name,
    code,
  });
}

function signalGitHelpers(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids)
    try {
      process.kill(pid, signal);
    } catch (error) {
      // ESRCH: it already exited. Anything else is reported, not thrown.
      if (Reflect.get(Object(error), 'code') !== 'ESRCH')
        // eslint-disable-next-line no-console
        console.warn('[git] Could not end a cancelled Git helper', { error });
    }
}

/** pid → start time (`lstart`) in `ps -o pid=,ppid=,lstart=` output. */
function psStartTimes(psOutput: string): Map<number, string> {
  const started = new Map<number, string>();
  for (const line of psOutput.split('\n')) {
    const [pid, , ...lstart] = line.trim().split(/\s+/);
    if (Number(pid) > 0 && lstart.length > 0)
      started.set(Number(pid), lstart.join(' '));
  }
  return started;
}

/** Every descendant of `root` in `ps -o pid=,ppid=` output. */
function descendantPidsOf(root: number, psOutput: string): number[] {
  const children = new Map<number, number[]>();
  for (const line of psOutput.split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid > 0 && parent > 0)
      children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const found: number[] = [];
  const queue = [root];
  for (let next = queue.shift(); next !== undefined; next = queue.shift())
    for (const child of children.get(next) ?? []) {
      found.push(child);
      queue.push(child);
    }
  return found;
}

async function runGit(
  args: string[],
  cwd?: string,
  options?: {
    timeoutMs?: number;
    maxBuffer?: number;
    preserveWhitespace?: boolean;
    stdin?: string;
    signal?: AbortSignal;
    backgroundPriority?: boolean;
    disableReplaceObjects?: boolean;
    nonInteractive?: boolean;
    skipLfsSmudge?: boolean;
    /** Checked before the executable lookup and again right before the launch; never kills a started Git. */
    beforeLaunch?: AbortSignal;
    /** Untranslated diagnostics, for a caller that matches git's stderr. */
    untranslated?: boolean;
  },
): Promise<string> {
  await assertWorkingDirectoryAvailable(cwd);
  options?.beforeLaunch?.throwIfAborted();
  const scopedAttributeCheck = assertScopedWorktreeAddAttributes(cwd, args);
  if (scopedAttributeCheck) await scopedAttributeCheck;
  const scoped = scopedWorktreeAddLaunch(cwd, args);
  const launch = prepareBackgroundProcessLaunch(
    await getResolvedGitExecutableForSpawn(),
    scoped.args,
    options?.backgroundPriority === true,
  );
  options?.beforeLaunch?.throwIfAborted();
  const cancel = gitTreeCancel(options?.signal, options?.timeoutMs);
  if (options?.stdin !== undefined) {
    const stdinInput = options.stdin;
    return new Promise((resolvePromise, reject) => {
      const child = execFile(
        launch.command,
        launch.args,
        {
          cwd,
          env: scoped.env({
            ...withGitRequestContextEnv(
              getEnhancedEnv({
                includeCanopySecrets: false,
                environment: false,
              }),
            ),
            ...(options?.disableReplaceObjects
              ? { GIT_NO_REPLACE_OBJECTS: '1' }
              : {}),
            ...(options?.nonInteractive
              ? { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
              : {}),
            ...(options?.skipLfsSmudge ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
            ...(options?.untranslated ? { LC_ALL: 'C' } : {}),
          }),
          maxBuffer: 1024 * 1024 * 8,
          signal: cancel.signal,
          windowsHide: process.platform === 'win32',
        },
        (failure, stdout, stderr) => {
          cancel.done();
          // A cancelled call reports the cancel, even if Git exited (0 or not)
          // while its helpers were being ended.
          if (options.signal?.aborted) {
            reject(gitCancelledError(options.signal));
            return;
          }
          const timedOut = cancel.timedOut();
          const error = timedOut ? gitTimedOutError(failure) : failure;
          if (error) {
            const trimmedStderr = stderr?.trim();
            const baseMessage =
              error instanceof Error
                ? error.message
                : 'git command with stdin input failed';
            const messageIncludesStderr = Boolean(
              trimmedStderr && baseMessage.includes(trimmedStderr),
            );
            void workingDirectoryLaunchError(error, cwd).then((launchError) => {
              const wrapped = new Error(
                launchError !== error && launchError instanceof Error
                  ? launchError.message
                  : trimmedStderr && !messageIncludesStderr
                    ? `${baseMessage}\n${trimmedStderr}`
                    : baseMessage,
              );
              // The rewrap keeps only the message, so a timeout's killed and signal are carried over.
              reject(
                classifyGitError(
                  timedOut ? gitTimedOutError(wrapped) : wrapped,
                ),
              );
            });
            return;
          }
          resolvePromise(stdout.trim());
        },
      );
      cancel.track(child);
      if (launch.lowerPriorityAfterSpawn && typeof child.pid === 'number') {
        lowerSpawnedProcessPriority(child.pid);
      }
      // ChildProcess errors do not cover errors emitted by its stdin stream.
      // After a cancel, the callback above settles the call with the cancel.
      // The timer stays armed: a Git that outlives this rejection still ends at its deadline, as Node's timeout did.
      child.stdin?.on('error', (error) => {
        if (!options.signal?.aborted) reject(error);
      });
      child.stdin?.end(stdinInput);
    });
  }

  const pending = execFileAsync(launch.command, launch.args, {
    cwd,
    env: scoped.env({
      ...withGitRequestContextEnv(
        getEnhancedEnv({
          includeCanopySecrets: false,
          environment: false,
        }),
      ),
      ...(options?.disableReplaceObjects
        ? { GIT_NO_REPLACE_OBJECTS: '1' }
        : {}),
      ...(options?.nonInteractive
        ? { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
        : {}),
      ...(options?.skipLfsSmudge ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
      ...(options?.untranslated ? { LC_ALL: 'C' } : {}),
    }),
    maxBuffer: options?.maxBuffer ?? 1024 * 1024 * 8,
    signal: cancel.signal,
    windowsHide: process.platform === 'win32',
  });
  if (launch.lowerPriorityAfterSpawn && typeof pending.child.pid === 'number') {
    lowerSpawnedProcessPriority(pending.child.pid);
  }
  const { stdout } = await settleGit(
    pending,
    cancel,
    options?.signal,
    async (error) =>
      rethrowClassifiedGitError(await workingDirectoryLaunchError(error, cwd)),
  );

  return options?.preserveWhitespace ? stdout : stdout.trim();
}

async function runGitRaw(
  args: string[],
  cwd?: string,
  options?: { disableReplaceObjects?: boolean },
): Promise<string> {
  await assertWorkingDirectoryAvailable(cwd);
  const { stdout } = await execFileAsync(
    await getResolvedGitExecutableForSpawn(),
    args,
    {
      cwd,
      env: {
        ...withGitRequestContextEnv({ ...process.env }),
        ...(options?.disableReplaceObjects
          ? { GIT_NO_REPLACE_OBJECTS: '1' }
          : {}),
      },
      maxBuffer: 1024 * 1024 * 8,
      windowsHide: process.platform === 'win32',
    },
  ).catch(rethrowClassifiedGitError);
  return stdout;
}

async function runGitBuffer(
  args: string[],
  cwd?: string,
  options?: { disableReplaceObjects?: boolean },
): Promise<Buffer> {
  await assertWorkingDirectoryAvailable(cwd);
  const { stdout } = await execFileAsync(
    await getResolvedGitExecutableForSpawn(),
    args,
    {
      cwd,
      env: {
        ...withGitRequestContextEnv({ ...process.env }),
        ...(options?.disableReplaceObjects
          ? { GIT_NO_REPLACE_OBJECTS: '1' }
          : {}),
      },
      encoding: 'buffer',
      maxBuffer: MAX_IMAGE_DIFF_PREVIEW_BYTES + 1024,
      windowsHide: process.platform === 'win32',
    },
  ).catch(rethrowClassifiedGitError);

  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

async function runGitUntrimmedBuffer(
  args: string[],
  cwd: string,
  options: { timeoutMs: number; signal: AbortSignal },
): Promise<Buffer> {
  const launch = prepareBackgroundProcessLaunch(
    await getResolvedGitExecutableForSpawn(),
    args,
    false,
  );
  await assertWorkingDirectoryAvailable(cwd);
  const cancel = gitTreeCancel(options.signal, options.timeoutMs);
  const { stdout } = await settleGit(
    execFileAsync(launch.command, launch.args, {
      cwd,
      env: withGitRequestContextEnv(
        getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
      ),
      encoding: 'buffer',
      maxBuffer: 1024 * 1024 * 64,
      signal: cancel.signal,
      windowsHide: process.platform === 'win32',
    }),
    cancel,
    options.signal,
    rethrowClassifiedGitError,
  );
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

function disableGitHooks(args: string[]): string[] {
  return ['-c', `core.hooksPath=${devNull}`, ...args];
}

const TURN_DIFF_REF_NAMESPACE = 'refs/app/turn-diff-trees';
const TURN_DIFF_PAIR_REF_NAMESPACE = 'refs/app/turn-diff-pairs';
const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;
const fetchOriginPromises = new Map<string, Promise<void>>();
const worktreeRemovalQueues = new Map<string, Promise<void>>();
/** Last completion time per repository/origin fetch key, consulted by TTL-aware callers. */
const fetchOriginCompletedAtMs = new Map<string, number>();
/** Shorter retry window for failed automatic fetches. */
const fetchOriginRetryAfterAtMs = new Map<string, number>();
const FETCH_ORIGIN_IDENTITY_CACHE_TTL_MS = 5_000;
const fetchOriginIdentityCache = new Map<
  string,
  { originUrl: string | null; resolvedAt: number }
>();
const fetchOriginIdentityPromises = new Map<string, Promise<string | null>>();

function abortSignalError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Git fetch was aborted.');
}

async function waitForPromiseWithSignal(
  promise: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) {
    await promise;
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortSignalError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
    if (signal.aborted) onAbort();
  });
}

async function resolveFetchOriginUrl(
  commonDir: string,
  repoPath: string,
): Promise<string | null> {
  const cached = fetchOriginIdentityCache.get(commonDir);
  const cachedAge = cached ? Date.now() - cached.resolvedAt : -1;
  if (
    cached &&
    cachedAge >= 0 &&
    cachedAge < FETCH_ORIGIN_IDENTITY_CACHE_TTL_MS
  ) {
    return cached.originUrl;
  }

  const activeLookup = fetchOriginIdentityPromises.get(commonDir);
  if (activeLookup) {
    return activeLookup;
  }

  const lookup = getRemoteUrl(repoPath).then((originUrl) => {
    fetchOriginIdentityCache.set(commonDir, {
      originUrl,
      resolvedAt: Date.now(),
    });
    return originUrl;
  });
  fetchOriginIdentityPromises.set(commonDir, lookup);
  try {
    return await lookup;
  } finally {
    if (fetchOriginIdentityPromises.get(commonDir) === lookup) {
      fetchOriginIdentityPromises.delete(commonDir);
    }
  }
}

function fetchOriginStateKey(
  fetchKey: string,
  originUrl: string | null,
): string {
  const originHash = createHash('sha256')
    .update(originUrl ?? '')
    .digest('hex');
  return `${fetchKey}\0${originHash}`;
}

async function invalidateFetchOriginFreshness(
  commonDir: string,
  originUrl: string | null,
): Promise<void> {
  for (const fetchKey of [commonDir, `${commonDir}#prune`]) {
    const stateKey = fetchOriginStateKey(fetchKey, originUrl);
    fetchOriginCompletedAtMs.delete(stateKey);
    fetchOriginRetryAfterAtMs.delete(stateKey);
  }

  if (!originUrl) return;

  await Promise.all(
    [false, true].map((prune) =>
      invalidateGitFetchFreshness({ commonDir, originUrl, prune }).catch(
        () => undefined,
      ),
    ),
  );
}

function buildTurnDiffRefPrefix(projectId: string, worktreeId: string): string {
  return `${TURN_DIFF_REF_NAMESPACE}/${projectId}/${worktreeStorageKey(projectId, worktreeId)}`;
}

function buildTurnDiffRefName(
  projectId: string,
  worktreeId: string,
  treeSha: string,
): string {
  return `${buildTurnDiffRefPrefix(projectId, worktreeId)}/${treeSha}`;
}

/** A captured turn's start-end pair, written only by the host (CAN-8806). */
function buildTurnDiffPairRefName(
  projectId: string,
  worktreeId: string,
  startTree: string,
  endTree: string,
): string {
  return `${TURN_DIFF_PAIR_REF_NAMESPACE}/${projectId}/${worktreeStorageKey(projectId, worktreeId)}/${startTree}-${endTree}`;
}

function resolveGitPath(repoPath: string, gitPath: string): string {
  return isAbsolute(gitPath) ? gitPath : resolve(repoPath, gitPath);
}

async function resolveGitCommonDir(
  repoPath: string,
  signal?: AbortSignal,
): Promise<string> {
  const gitCommonDir = await runGit(
    ['rev-parse', '--git-common-dir'],
    repoPath,
    { signal },
  );
  return resolveGitPath(repoPath, gitCommonDir);
}

export async function getGitCommonDir(
  repoPath: string,
  signal?: AbortSignal,
): Promise<string> {
  // macOS exposes /var through the /private/var symlink. Electron launches can
  // therefore observe two spellings for the same repository across processes,
  // which would split any durable state keyed by the common Git directory.
  const read = async (): Promise<string> =>
    realpath(await resolveGitCommonDir(repoPath, signal));
  return signal ? read() : observeGitCommonDirectory(repoPath, read);
}

export async function getGitPath(
  repoPath: string,
  gitPath: string,
): Promise<string> {
  const resolvedGitPath = await runGit(
    ['rev-parse', '--git-path', gitPath],
    repoPath,
  );
  return resolveGitPath(repoPath, resolvedGitPath);
}

export interface GitHeadWatchState {
  headPath: string;
  branchName: string | null;
}

async function getGitHeadWatchStateWithGit(
  repoPath: string,
): Promise<GitHeadWatchState> {
  const [gitHeadPath, branchName] = await Promise.all([
    runGit(['rev-parse', '--git-path', 'HEAD'], repoPath),
    getCurrentBranchDisplayName(repoPath).catch(() => null),
  ]);
  return { headPath: resolveGitPath(repoPath, gitHeadPath), branchName };
}

async function getGitHeadWatchStateFromFilesystem(
  repoPath: string,
): Promise<GitHeadWatchState> {
  const dotGitPath = resolve(repoPath, '.git');
  const dotGitStats = await stat(dotGitPath);
  let gitDirectory = dotGitPath;
  if (dotGitStats.isFile()) {
    const gitFile = (await readFile(dotGitPath, 'utf8')).trim();
    const match = /^gitdir:\s*(.+)$/i.exec(gitFile);
    if (!match?.[1]) {
      throw new Error('Git worktree pointer did not contain a gitdir');
    }
    gitDirectory = resolve(dirname(dotGitPath), match[1]);
  } else if (!dotGitStats.isDirectory()) {
    throw new Error('Git metadata path is not a file or directory');
  }

  const headPath = join(gitDirectory, 'HEAD');
  const head = (await readFile(headPath, 'utf8')).replace(/\r?\n$/, '');
  const branchPrefix = 'ref: refs/heads/';
  if (head.startsWith(branchPrefix) && head.length > branchPrefix.length) {
    return {
      headPath,
      branchName: head.slice(branchPrefix.length),
    };
  }
  if (!head) {
    throw new Error('Git HEAD file was empty');
  }
  return {
    headPath,
    branchName: await getCurrentBranchDisplayName(repoPath).catch(() => null),
  };
}

export async function getGitHeadWatchState(
  repoPath: string,
): Promise<GitHeadWatchState> {
  try {
    return await getGitHeadWatchStateFromFilesystem(repoPath);
  } catch {
    return getGitHeadWatchStateWithGit(repoPath);
  }
}

export async function getComparisonDiff(
  repoPath: string,
  baseBranch: string,
): Promise<string> {
  const mergeBase = await getMergeBaseForBranch(repoPath, baseBranch);
  if (!mergeBase) {
    return '';
  }
  return runGitRaw(['diff', '--end-of-options', mergeBase, 'HEAD'], repoPath);
}

export async function getHeadCommitSha(
  repoPath: string,
): Promise<string | null> {
  try {
    const sha = await runGit(['rev-parse', 'HEAD'], repoPath);
    return sha || null;
  } catch {
    return null;
  }
}

/**
 * Git's `ext::` remote helper executes an arbitrary command, and the `--`
 * separator does not stop it: `--` only ends OPTION parsing, so `ext::sh -c
 * ...` is still honoured as a remote. `getRemoteHeadCommitSha` is reached from
 * an UNATTENDED background marketplace refresh using a persisted `sourceUrl`,
 * with no user in the loop to notice, so the transport is allowlisted here
 * rather than relying on the separator. `cloneRepo` has the same exposure but
 * is always user-initiated.
 */
const ALLOWED_GIT_REMOTE_SCHEMES = ['https', 'http', 'ssh', 'git', 'file'];

/**
 * Returns the normalized remote when its transport is allowed, otherwise
 * `null`. Callers must pass the RETURNED value to git, not the original -
 * validating one string and shelling out with another is how a guard silently
 * stops guarding.
 */
function allowedGitRemoteTransport(remote: string): string | null {
  const trimmed = remote.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    return null;
  }
  // Windows drive-letter path (`C:\repos\x`). Checked before the scheme test,
  // which would otherwise read `C` as a scheme and reject it - leaving a
  // local-path Codex-only marketplace on Windows unable to resolve a remote
  // revision at all.
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  // scp-style shorthand: user@host:path (no scheme, no `::` helper syntax).
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/.test(trimmed)) {
    return trimmed;
  }
  // Require the `://` separator explicitly. `<scheme>::` is git's REMOTE-HELPER
  // syntax, not a transport: `ext::sh -c ...` runs an arbitrary command, and
  // matching a bare `:` would let `ssh::payload` inherit the allowlisted name
  // `ssh` while still selecting a helper.
  const scheme = trimmed.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//)?.[1];
  if (scheme) {
    return ALLOWED_GIT_REMOTE_SCHEMES.includes(scheme.toLowerCase())
      ? trimmed
      : null;
  }
  // GitHub `owner/repo` shorthand, the form marketplaces are commonly
  // persisted in. Without this it falls through as a bare local path and
  // `ls-remote` fails, so a Codex-only marketplace stored in shorthand could
  // never resolve a remote revision and so could never automatically escape
  // structural suppression.
  //
  // The optional `@<ref>` suffix mirrors `parseGitHubSource`
  // (`skills/source-parser.ts`), which accepts and strips it. Keep the two in
  // step: a shape that parser admits but this one rejects silently reopens the
  // gap above for that source.
  const shorthand = trimmed.match(
    /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:@[^/\s]+)?$/,
  );
  if (shorthand) {
    return `https://github.com/${shorthand[1]}/${shorthand[2]}`;
  }
  // No scheme at all: a bare local path, which is never a helper. Anything
  // still carrying `::` is helper syntax and is refused.
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) || trimmed.includes('::')
    ? null
    : trimmed;
}

export async function getRemoteHeadCommitSha(
  remote: string,
): Promise<string | null> {
  const allowedRemote = allowedGitRemoteTransport(remote);
  if (allowedRemote === null) {
    return null;
  }
  try {
    const output = await runGit(
      ['ls-remote', '--', allowedRemote, 'HEAD'],
      undefined,
      {
        nonInteractive: true,
        timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
      },
    );
    const sha = output.split(/\s+/, 1)[0];
    return sha && /^[a-fA-F0-9]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Raw unified diff of the working tree (committed + uncommitted tracked
 * changes) against the branch's merge-base with its comparison base. Falls
 * back to diffing against HEAD when no merge base resolves. Untracked files
 * are NOT included — code-review-diff.ts appends them separately.
 */
export async function getCombinedDiffText(
  repoPath: string,
  baseBranch?: string,
  resolvedMergeBase?: string | null,
): Promise<string> {
  const mergeBase =
    resolvedMergeBase === undefined
      ? await getMergeBaseForBranch(repoPath, baseBranch)
      : resolvedMergeBase;
  try {
    return await runGitRaw(
      ['diff', '--end-of-options', mergeBase ?? 'HEAD'],
      repoPath,
    );
  } catch {
    return '';
  }
}

export async function listUntrackedFiles(repoPath: string): Promise<string[]> {
  try {
    // -z emits NUL-separated raw paths; without it git C-quotes non-ASCII
    // names ("caf\303\251.txt"), which no caller expects.
    const output = await runGitRaw(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      repoPath,
    );
    return output.split('\0').filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

export type RawDiffStatus = 'A' | 'D' | 'M' | 'T' | 'U';

export interface RawDiffEntry {
  path: string;
  status: RawDiffStatus;
  srcMode: string;
  dstMode: string;
}

export interface StrictWorkingTreeGitOptions {
  timeoutMs: number;
  signal: AbortSignal;
}

function decodeStrictGitPaths(buffer: Buffer): string[] {
  const decoded = buffer.toString('utf8');
  if (decoded.includes('\uFFFD')) {
    throw new Error('Repository contains a non-UTF-8 path');
  }
  return decoded.split('\0').filter(Boolean);
}

export async function listWorkingTreeDiffAgainstHead(
  repoPath: string,
  options: StrictWorkingTreeGitOptions,
): Promise<RawDiffEntry[]> {
  return listWorkingTreeDiffAgainstCommit(repoPath, 'HEAD', options);
}

export async function listWorkingTreeDiffAgainstCommit(
  repoPath: string,
  sha: string,
  options: StrictWorkingTreeGitOptions,
): Promise<RawDiffEntry[]> {
  const records = decodeStrictGitPaths(
    await runGitUntrimmedBuffer(
      ['diff', '--raw', '-z', '--no-renames', '--end-of-options', sha],
      repoPath,
      options,
    ),
  );
  const result: RawDiffEntry[] = [];
  for (let index = 0; index < records.length; index += 2) {
    const header = records[index];
    const path = records[index + 1];
    if (!header || !path) throw new Error('Git returned malformed raw diff');
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(header);
    if (!match || !['A', 'D', 'M', 'T', 'U'].includes(match[3])) {
      throw new Error(`Git returned unsupported raw diff status: ${header}`);
    }
    result.push({
      srcMode: match[1],
      dstMode: match[2],
      status: match[3] as RawDiffStatus,
      path,
    });
  }
  return result;
}

export async function listUnchangedWorkingTreePaths(
  repoPath: string,
  options: StrictWorkingTreeGitOptions,
): Promise<ReadonlySet<string>> {
  const records = decodeStrictGitPaths(
    await runGitUntrimmedBuffer(
      ['diff', 'HEAD', '--numstat', '-z', '--no-renames'],
      repoPath,
      options,
    ),
  );
  const unchanged = new Set<string>();
  for (const record of records) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error('Git returned malformed numstat output');
    if (match[1] === '0' && match[2] === '0') unchanged.add(match[3]);
  }
  return unchanged;
}

export async function listUntrackedFilesStrict(
  repoPath: string,
  options: StrictWorkingTreeGitOptions,
): Promise<string[]> {
  return decodeStrictGitPaths(
    await runGitUntrimmedBuffer(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      repoPath,
      options,
    ),
  );
}

export async function getHeadCommitShaStrict(
  repoPath: string,
  options: StrictWorkingTreeGitOptions,
): Promise<string | null> {
  try {
    const output = await runGitUntrimmedBuffer(
      ['rev-parse', '--verify', 'HEAD'],
      repoPath,
      options,
    );
    const sha = output.toString('utf8').trim();
    if (!/^[a-fA-F0-9]{40}$/.test(sha)) {
      throw new Error('Git returned an invalid HEAD commit');
    }
    return sha;
  } catch (error) {
    try {
      await runGitUntrimmedBuffer(
        ['symbolic-ref', '-q', 'HEAD'],
        repoPath,
        options,
      );
      return null;
    } catch {
      throw error;
    }
  }
}

export async function repositoryUsesGitLfs(
  repoPath: string,
  options: StrictWorkingTreeGitOptions,
): Promise<boolean> {
  const headCommit = await getHeadCommitShaStrict(repoPath, options);
  if (headCommit) {
    const headAttributes = decodeStrictGitPaths(
      await runGitUntrimmedBuffer(
        [
          'ls-tree',
          '-rz',
          '--name-only',
          headCommit,
          '--',
          '**/.gitattributes',
          '.gitattributes',
        ],
        repoPath,
        options,
      ),
    );
    for (const path of headAttributes) {
      const objectSpec = `${headCommit}:${path}`;
      const sizeBuffer = await runGitUntrimmedBuffer(
        ['cat-file', '-s', objectSpec],
        repoPath,
        options,
      );
      const sizeText = sizeBuffer.toString('utf8').trim();
      if (!/^\d+$/.test(sizeText)) {
        throw new Error('Git returned an invalid attributes blob size');
      }
      if (BigInt(sizeText) > BigInt(MAX_GIT_ATTRIBUTES_INSPECTION_BYTES)) {
        return true;
      }
      const contents = await runGitUntrimmedBuffer(
        ['cat-file', 'blob', '--end-of-options', objectSpec],
        repoPath,
        options,
      );
      if (bufferContainsLfsAttributes(contents)) return true;
    }
  }

  const workingAttributes = decodeStrictGitPaths(
    await runGitUntrimmedBuffer(
      [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
        '**/.gitattributes',
        '.gitattributes',
      ],
      repoPath,
      options,
    ),
  );
  for (const path of workingAttributes) {
    try {
      if (await fileContainsLfsAttributes(join(repoPath, path))) return true;
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      ) {
        throw error;
      }
    }
  }
  return false;
}

export type SharedContainerSymlinkTargetClassification =
  | 'in-repository'
  | 'escaping'
  | 'oversized';

export interface RepositoryTreeEntry {
  mode: string;
  type: 'blob' | 'commit' | 'tree';
  objectId: string;
  path: string;
  symlinkTarget?: string;
  symlinkEscapesRepository?: boolean;
  symlinkTargetClassification?: SharedContainerSymlinkTargetClassification;
}

export function decodeUtf8SymlinkTarget(
  bytes: Uint8Array,
  errorMessage: string,
): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(errorMessage);
  }
}

export function isInRepositorySymlinkTarget(
  linkPath: string,
  target: string,
): boolean {
  if (
    target.length === 0 ||
    target.includes('\0') ||
    posix.isAbsolute(target) ||
    /^[A-Za-z]:/.test(target)
  ) {
    return false;
  }
  const resolved = posix.normalize(posix.join(posix.dirname(linkPath), target));
  return resolved !== '..' && !resolved.startsWith('../');
}

// macOS rejects symlink targets at or above its 1 KiB path limit. Keep the
// publisher and every recipient path below that host boundary so an accepted
// target is materializable rather than becoming an OS-dependent failure.
export const MAX_SHARED_CONTAINER_SYMLINK_TARGET_BYTES = 1023;

export function classifySharedContainerSymlinkTarget(
  linkPath: string,
  target: string,
): SharedContainerSymlinkTargetClassification {
  if (!isInRepositorySymlinkTarget(linkPath, target)) return 'escaping';
  if (
    Buffer.byteLength(target, 'utf8') >
    MAX_SHARED_CONTAINER_SYMLINK_TARGET_BYTES
  ) {
    return 'oversized';
  }
  return 'in-repository';
}

export async function inspectRepositoryTreeEntryKinds(
  repoPath: string,
  options: StrictWorkingTreeGitOptions,
): Promise<RepositoryTreeEntry[]> {
  const records = decodeStrictGitPaths(
    await runGitUntrimmedBuffer(
      ['ls-tree', '-rz', '--full-tree', 'HEAD'],
      repoPath,
      options,
    ),
  );
  const entries: RepositoryTreeEntry[] = [];
  for (const record of records) {
    const match =
      /^(\d{6}) (blob|commit|tree) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error(`Git returned malformed tree entry: ${record}`);
    const entry: RepositoryTreeEntry = {
      mode: match[1],
      type: match[2] as RepositoryTreeEntry['type'],
      objectId: match[3],
      path: match[4],
    };
    if (entry.mode !== '120000') {
      entries.push(entry);
      continue;
    }
    const sizeBuffer = await runGitUntrimmedBuffer(
      ['cat-file', '-s', entry.objectId],
      repoPath,
      options,
    );
    const sizeText = sizeBuffer.toString('utf8').trim();
    if (!/^\d+$/.test(sizeText)) {
      throw new Error('Git returned an invalid symlink blob size');
    }
    if (BigInt(sizeText) > BigInt(MAX_SHARED_CONTAINER_SYMLINK_TARGET_BYTES)) {
      entries.push({
        ...entry,
        symlinkTargetClassification: 'oversized',
      });
      continue;
    }
    const targetBuffer = await runGitUntrimmedBuffer(
      ['cat-file', 'blob', '--end-of-options', entry.objectId],
      repoPath,
      options,
    );
    const target = decodeUtf8SymlinkTarget(
      targetBuffer,
      'Repository contains a non-UTF-8 symlink target',
    );
    const classification = classifySharedContainerSymlinkTarget(
      entry.path,
      target,
    );
    entries.push({
      ...entry,
      symlinkTarget: target,
      symlinkEscapesRepository: classification === 'escaping',
      symlinkTargetClassification: classification,
    });
  }
  return entries;
}

export async function persistTurnDiffTreeRef(
  repoPath: string,
  projectId: string,
  worktreeId: string,
  treeSha: string,
  pairStartTrees: readonly string[] = [],
): Promise<void> {
  if (
    ![treeSha, ...pairStartTrees].every((tree) => GIT_OBJECT_ID_RE.test(tree))
  ) {
    throw new Error('Invalid tree SHA');
  }

  await runGit(
    [
      'update-ref',
      buildTurnDiffRefName(projectId, worktreeId, treeSha),
      treeSha,
    ],
    repoPath,
  );
  // A pair only lets a remote caller read the turn: a failed write leaves it
  // refused remotely and never costs the local turn diff (#11775 review 4).
  for (const startTree of pairStartTrees)
    await runGit(
      [
        'update-ref',
        '--end-of-options',
        buildTurnDiffPairRefName(projectId, worktreeId, startTree, treeSha),
        treeSha,
      ],
      repoPath,
    ).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[git] Could not record a turn diff pair', { error });
    });
}

/**
 * Whether a remote caller may read `filePath` between two turn snapshots
 * (CAN-8806): the start-end pair is one a captured turn recorded (a pair ref
 * that only the host writes, at capture), and the host's own diff between
 * the two trees names the file, or a rename's or copy's prior path. Chat
 * state isn't consulted: a remote session can write it.
 */
export async function capturedTurnPath(
  repoPath: string,
  projectId: string,
  worktreeId: string,
  {
    startTree,
    endTree,
    filePath,
  }: { startTree: string; endTree: string; filePath: string },
): Promise<boolean> {
  // The ordered pair a captured turn recorded, read as an exact ref only:
  // never a pair of snapshots from different turns, nor a branch or tag
  // whose name spells the ref's path (reviews 2 and 3).
  const paired =
    (await resolveExactRefSha(
      repoPath,
      buildTurnDiffPairRefName(projectId, worktreeId, startTree, endTree),
    ).catch(() => '')) === endTree;
  // A name with U+FFFD may be another, undecodable name (review 2).
  if (!paired || filePath.includes('\uFFFD')) return false;
  // `--name-status -z`: a status, then its path, or both paths of a rename
  // or copy.
  const fields = await runGit(
    [
      'diff',
      '-z',
      '--name-status',
      '--find-renames',
      '--find-copies',
      '--end-of-options',
      startTree,
      endTree,
    ],
    repoPath,
    // Replacement refs can't swap a recorded tree's contents (review 4).
    { preserveWhitespace: true, disableReplaceObjects: true },
  ).then(
    (output) => output.split('\0'),
    (): string[] => [],
  );
  for (let index = 0; index < fields.length; index += 1) {
    const count = /^[RC]/.test(fields[index] ?? '') ? 2 : 1;
    if (fields.slice(index + 1, index + 1 + count).includes(filePath))
      return true;
    index += count;
  }
  return false;
}

export async function cleanupPersistedTurnDiffTreeRefs(
  repoPath: string,
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const refPrefix = buildTurnDiffRefPrefix(projectId, worktreeId);
  const pairPrefix = `${TURN_DIFF_PAIR_REF_NAMESPACE}/${projectId}/${worktreeStorageKey(projectId, worktreeId)}`;
  const output = await runGit(
    [
      'for-each-ref',
      '--format=%(refname)',
      '--end-of-options',
      refPrefix,
      pairPrefix,
    ],
    repoPath,
  );
  const refs = output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  // Archive holds storage admission until every started deletion settles.
  await settleAll(
    refs.map((refName) => runGit(['update-ref', '-d', refName], repoPath)),
  );
}

export { appendBranchSuffix };

export async function doesLocalBranchExist(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  return observeGitBranchPresence(
    repoPath,
    `refs/heads/${branchName}`,
    async () => {
      try {
        await runGit(
          ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
          repoPath,
        );
        return true;
      } catch {
        return false;
      }
    },
  );
}

export async function doesRemoteBranchExist(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  return observeGitBranchPresence(
    repoPath,
    `refs/remotes/origin/${branchName}`,
    async () => {
      try {
        await runGit(
          [
            'show-ref',
            '--verify',
            '--quiet',
            `refs/remotes/origin/${branchName}`,
          ],
          repoPath,
        );
        return true;
      } catch {
        return false;
      }
    },
  );
}

/**
 * Fetch one origin branch into its tracking ref, for a branch that was pushed
 * after the last fetch (a just-opened pull request's head). Rejects when the
 * fetch fails; the checkout policy reads that as a missing branch.
 */
async function fetchOriginBranchRef(
  repoPath: string,
  branchName: string,
): Promise<void> {
  await runGit(
    [
      'fetch',
      '--no-tags',
      'origin',
      `refs/heads/${branchName}:refs/remotes/origin/${branchName}`,
    ],
    repoPath,
    {
      signal: AbortSignal.timeout(SHARED_CONTAINER_GIT_REMOTE_TIMEOUT_MS),
      nonInteractive: true,
    },
  );
}

/**
 * Resolve an origin branch against the live remote instead of trusting the
 * local tracking ref, which may remain after the branch was deleted remotely.
 * Transport/authentication failures intentionally propagate so callers can
 * distinguish an inconclusive probe from a confirmed missing branch.
 */
export async function getLiveOriginBranchSha(
  repoPath: string,
  branchName: string,
): Promise<string | null> {
  const refName = `refs/heads/${branchName}`;
  const signal = AbortSignal.timeout(SHARED_CONTAINER_GIT_REMOTE_TIMEOUT_MS);
  const output = await runGit(
    ['ls-remote', '--heads', 'origin', refName],
    repoPath,
    { signal, nonInteractive: true, preserveWhitespace: true },
  );
  for (const line of output.split(/\r?\n/)) {
    const [sha, resolvedRefName] = line.split('\t', 2);
    if (
      resolvedRefName === refName &&
      typeof sha === 'string' &&
      /^[0-9a-f]{40}$/i.test(sha)
    ) {
      await runGit(['fetch', '--no-tags', 'origin', refName], repoPath, {
        signal,
        nonInteractive: true,
      });
      // Verify the advertised object directly. FETCH_HEAD is shared mutable
      // state for the worktree and may be rewritten by an unrelated background
      // fetch between these commands.
      await runGit(
        ['cat-file', '-e', '--end-of-options', `${sha}^{commit}`],
        repoPath,
        {
          signal,
          nonInteractive: true,
        },
      );
      return sha;
    }
  }
  return null;
}

async function listOriginBranchNames(
  repoPath: string,
  patterns: string[],
): Promise<string[]> {
  if (patterns.length === 0) {
    return [];
  }

  try {
    const output = await runGit(
      ['ls-remote', '--heads', 'origin', ...patterns],
      repoPath,
      { timeoutMs: WORKTREE_GIT_TIMEOUT_MS },
    );

    return output
      .split('\n')
      .map((line) => line.trim().split('\t')[1])
      .filter((refName): refName is string =>
        Boolean(refName?.startsWith('refs/heads/')),
      )
      .map((refName) => refName.slice('refs/heads/'.length));
  } catch {
    return [];
  }
}

export async function doesOriginBranchExist(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  if (await doesRemoteBranchExist(repoPath, branchName)) {
    return true;
  }

  const remoteUrl = await getRemoteUrl(repoPath);
  if (!remoteUrl) {
    return false;
  }

  const parents = parentBranchNames(branchName);
  const descendantPattern = `${branchName}/*`;
  const descendantPrefix = `${branchName}/`;
  const originBranchNames = await listOriginBranchNames(repoPath, [
    branchName,
    descendantPattern,
    ...parents,
  ]);

  return originBranchNames.some(
    (originBranchName) =>
      originBranchName === branchName ||
      originBranchName.startsWith(descendantPrefix) ||
      parents.includes(originBranchName),
  );
}

async function listLocalBranchNames(repoPath: string): Promise<string[]> {
  const output = await runGit(
    ['for-each-ref', '--format=%(refname)', 'refs/heads/'],
    repoPath,
    { preserveWhitespace: true },
  );
  return output
    .split(/\r?\n/)
    .filter((line) => line.startsWith('refs/heads/'))
    .map((line) => line.slice('refs/heads/'.length));
}

function getLocalDefaultBranchCandidateRank(branchName: string): number {
  const normalized = branchName.toLowerCase();
  if (normalized === 'main') {
    return 0;
  }
  if (normalized === 'master') {
    return 1;
  }
  if (normalized === 'develop') {
    return 2;
  }
  if (normalized === 'dev') {
    return 3;
  }
  if (normalized === 'trunk') {
    return 4;
  }
  if (normalized === 'release') {
    return 5;
  }
  if (normalized.startsWith('release/')) {
    return 6;
  }
  if (!branchName.includes('/')) {
    return 10;
  }
  return 20;
}

async function resolveExistingBranchRef(
  repoPath: string,
  branchName: string,
): Promise<string | null> {
  if (await doesRemoteBranchExist(repoPath, branchName)) {
    return `refs/remotes/origin/${branchName}`;
  }

  if (await doesLocalBranchExist(repoPath, branchName)) {
    return `refs/heads/${branchName}`;
  }

  return null;
}

async function resolveComparisonBaseRef(
  repoPath: string,
  baseBranch?: string,
): Promise<string | null> {
  if (baseBranch) {
    const explicitRef = await resolveExistingBranchRef(repoPath, baseBranch);
    if (explicitRef) {
      return explicitRef;
    }
  }

  const defaultBranch = await getRemoteDefaultBranch(repoPath).catch(
    () => null,
  );
  if (!defaultBranch) {
    return null;
  }

  return resolveExistingBranchRef(repoPath, defaultBranch);
}

export async function getMergeBaseForBranch(
  repoPath: string,
  baseBranch?: string,
): Promise<string | null> {
  const comparisonBaseRef = await resolveComparisonBaseRef(
    repoPath,
    baseBranch,
  );
  if (!comparisonBaseRef) {
    return null;
  }

  try {
    const mergeBase = await runGit(
      [
        ...GIT_EXACT_CATALOGUE_REF_ARGS,
        'merge-base',
        comparisonBaseRef,
        'HEAD',
      ],
      repoPath,
    );
    return mergeBase.trim() || null;
  } catch {
    return null;
  }
}

export async function listRemoteTrackingCandidates(
  repoPath: string,
  effectiveBaseBranch?: string,
): Promise<string[]> {
  const branch = await getCurrentBranch(repoPath).catch(() => null);
  const candidates: string[] = [];
  if (branch) {
    const upstream = await runGit(
      ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`],
      repoPath,
      { preserveWhitespace: true },
    ).then(
      (value) => value.replace(/\r?\n$/, ''),
      () => '',
    );
    if (upstream) candidates.push(upstream);
    candidates.push(`refs/remotes/origin/${branch}`);
  }
  if (effectiveBaseBranch) {
    candidates.push(
      effectiveBaseBranch.startsWith('refs/remotes/')
        ? effectiveBaseBranch
        : `refs/remotes/origin/${effectiveBaseBranch}`,
    );
  }
  candidates.push('refs/remotes/origin/HEAD');
  const existing: string[] = [];
  for (const candidate of Array.from(new Set(candidates))) {
    const resolved = await resolveExactRefSha(repoPath, candidate).catch(
      () => '',
    );
    if (/^[a-fA-F0-9]{40}$/.test(resolved)) existing.push(candidate);
  }
  return existing;
}

/**
 * Read the local SHA a push/fetch last recorded for the current branch.
 *
 * The diff-stats sweep calls this frequently, so it deliberately performs no
 * network I/O and resolves exactly one commit ref: the configured upstream,
 * falling back to `origin/<branch>` when no upstream is configured.
 */
export async function getRemoteTrackingCommitSha(
  repoPath: string,
): Promise<string | null> {
  const branch = await getCurrentBranch(repoPath).catch(() => null);
  if (!branch || branch === 'HEAD') return null;
  const upstream = await runGit(
    ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`],
    repoPath,
    { preserveWhitespace: true },
  ).then(
    (value) => value.replace(/\r?\n$/, ''),
    () => '',
  );
  const ref = upstream || `refs/remotes/origin/${branch}`;
  const sha = await resolveExactRefSha(repoPath, ref).catch(() => '');
  return /^[a-fA-F0-9]{40}$/.test(sha) ? sha : null;
}

export async function mergeBase(
  repoPath: string,
  a: string,
  b: string,
): Promise<string | null> {
  const result = await runGit(
    [
      ...([a, b].some((ref) => ref.startsWith('refs/'))
        ? GIT_EXACT_CATALOGUE_REF_ARGS
        : []),
      'merge-base',
      '--end-of-options',
      a,
      b,
    ],
    repoPath,
  ).catch(() => '');
  return /^[a-fA-F0-9]{40}$/.test(result) ? result : null;
}

export async function countCommits(
  repoPath: string,
  range: string,
): Promise<number> {
  const result = await runGit(
    ['rev-list', '--count', '--end-of-options', range],
    repoPath,
  );
  const count = Number.parseInt(result, 10);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Git returned an invalid commit count');
  }
  return count;
}

export async function listTrackedFiles(
  cwd: string,
  options?: {
    pathspecs: string[];
    maxBuffer: number;
    timeoutMs: number;
    /** List only index entries, without untracked files. */
    cachedOnly?: boolean;
  },
): Promise<string[]> {
  const output = await runGit(
    [
      ...(options
        ? ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false']
        : []),
      'ls-files',
      '--cached',
      ...(options?.cachedOnly ? [] : ['--others', '--exclude-standard']),
      ...(options ? ['-z', '--', ...options.pathspecs] : []),
    ],
    cwd,
    options ? { ...options, preserveWhitespace: true } : undefined,
  );
  return output.split(options ? '\0' : '\n').filter(Boolean);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrorExitCode(error: unknown): number | null {
  if (!isRecord(error)) {
    return null;
  }
  const code = error.code;
  return typeof code === 'number' ? code : null;
}

function normalizeExecFileStdout(stdout: unknown): string {
  if (typeof stdout === 'string') {
    return stdout;
  }
  if (Buffer.isBuffer(stdout)) {
    return stdout.toString('utf8');
  }
  if (isRecord(stdout)) {
    return normalizeExecFileStdout(stdout.stdout);
  }
  return '';
}

function normalizeRejectedError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === 'string') {
    return new Error(error);
  }
  return new Error('git check-ignore failed');
}

async function checkIgnoredPathChunk(
  cwd: string,
  relativePaths: string[],
  noIndex: boolean,
  signal: AbortSignal | undefined,
): Promise<Set<string>> {
  // An aborted request starts no new batch.
  signal?.throwIfAborted();
  if (relativePaths.length === 0) {
    return new Set();
  }

  const input = `${relativePaths.join('\0')}\0`;
  const executable = await getResolvedGitExecutableForSpawn();
  signal?.throwIfAborted();
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      executable,
      ['check-ignore', ...(noIndex ? ['--no-index'] : []), '-z', '--stdin'],
      {
        cwd,
        maxBuffer: 1024 * 1024 * 8,
        windowsHide: process.platform === 'win32',
        ...(signal && { signal }),
      },
      (error, stdout) => {
        const output = normalizeExecFileStdout(stdout);
        const ignoredPaths = new Set(output.split('\0').filter(Boolean));
        if (!error) {
          resolvePromise(ignoredPaths);
          return;
        }
        if (getErrorExitCode(error) === 1) {
          resolvePromise(new Set());
          return;
        }
        reject(normalizeRejectedError(error));
      },
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
}

export async function checkIgnoredPaths(
  cwd: string,
  relativePaths: string[],
  {
    noIndex = false,
    signal,
  }: { noIndex?: boolean; signal?: AbortSignal | undefined } = {},
): Promise<Set<string>> {
  const ignoredPaths = new Set<string>();
  for (let i = 0; i < relativePaths.length; i += CHECK_IGNORE_CHUNK_SIZE) {
    const chunk = relativePaths.slice(i, i + CHECK_IGNORE_CHUNK_SIZE);
    const ignoredChunk = await checkIgnoredPathChunk(
      cwd,
      chunk,
      noIndex,
      signal,
    );
    ignoredChunk.forEach((relativePath) => {
      ignoredPaths.add(relativePath);
    });
  }
  return ignoredPaths;
}

/**
 * Whether a remote caller may see `filePath`'s working-tree side (CAN-8685):
 * `withheld` for an untracked file Git ignores, otherwise `readable`. Git
 * matches the name literally:
 * `--no-index` keeps a glob in the name from matching another, tracked file,
 * and the file counts as tracked only if `ls-files` names exactly it.
 * Rejects if a Git call fails.
 */
export async function workingTreeIgnoreState(
  cwd: string,
  filePath: string,
): Promise<'readable' | 'withheld'> {
  const ignored = await checkIgnoredPaths(cwd, [`./${filePath}`], {
    noIndex: true,
  });
  if (ignored.size === 0) return 'readable';
  const tracked = await runGit(
    ['ls-files', '-z', '--', `:(literal)${filePath}`],
    cwd,
    { preserveWhitespace: true },
  );
  return tracked.split('\0').includes(filePath) ? 'readable' : 'withheld';
}

/**
 * Ignored untracked paths under `cwd`, relative to it, from one pass over the
 * working tree. A directory ignored as a whole is a single entry ending in
 * `/`, so the listing stays small. Use this for a whole-tree index:
 * `git check-ignore` tests paths one at a time (about 1.5 ms each in a large
 * repository, minutes for 150,000 files). Both report only untracked paths
 * under the standard exclude sources.
 */
export async function listIgnoredPathEntries(
  cwd: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const executable = await getResolvedGitExecutableForSpawn();
  // An aborted request starts no listing; a running one ends with it.
  signal?.throwIfAborted();
  return new Promise((resolvePromise, reject) => {
    // An abort answers before the killed child exits; an aborted listing
    // settles once it has, so the caller's work has really stopped. A child
    // that never spawned has no close to wait for.
    let spawned = false;
    let closed = false;
    let settleOnClose: (() => void) | undefined;
    execFile(
      executable,
      [
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
      ],
      {
        cwd,
        maxBuffer: IGNORED_LISTING_MAX_BUFFER_BYTES,
        windowsHide: process.platform === 'win32',
        ...(signal && { signal }),
      },
      (error, stdout) => {
        if (error) {
          const rejected = normalizeRejectedError(error);
          if (signal?.aborted && spawned && !closed)
            settleOnClose = (): void => reject(rejected);
          else reject(rejected);
          return;
        }
        resolvePromise(
          normalizeExecFileStdout(stdout).split('\0').filter(Boolean),
        );
      },
    )
      .once('spawn', () => {
        spawned = true;
      })
      .once('close', () => {
        closed = true;
        settleOnClose?.();
      });
  });
}

export async function isGitRepo(
  dir: string,
  beforeLaunch?: AbortSignal,
): Promise<boolean> {
  try {
    await runGit(['rev-parse', '--git-dir'], dir, { beforeLaunch });
    return true;
  } catch {
    return false;
  }
}

/**
 * Like {@link isGitRepo}, but only git's own "not a git repository" answer
 * is false. Any other failure throws, including exit 128 for a checkout git
 * refuses to read (dubious ownership, a bad `core.bare`).
 */
export async function isGitRepoOrThrow(dir: string): Promise<boolean> {
  try {
    await runGit(['rev-parse', '--git-dir'], dir, { untranslated: true });
    return true;
  } catch (error) {
    if (
      getErrorExitCode(error) === 128 &&
      // git 2.56 words a `.git` file that points nowhere differently.
      /\b(?:not a git repository|gitfile does not point to a valid repository)\b/i.test(
        extractGitErrorStderr(error) ?? '',
      )
    )
      return false;
    throw error;
  }
}

export async function getRepoName(dir: string): Promise<string> {
  const topLevelPath = await runGit(['rev-parse', '--show-toplevel'], dir);
  return basename(topLevelPath);
}

/**
 * Build the `git` argv for a clone.
 *
 * When `followRedirects` is false, `-c http.followRedirects=false` is placed
 * BEFORE the `clone` subcommand — the only position git honors a config
 * override — which refuses ALL HTTP redirects for this clone. That is the SSRF
 * defense the initial-URL allowlist cannot provide: an attacker-influenceable
 * https URL can pass address validation and then 3xx-redirect git to a
 * loopback/private/link-local host, which is never revalidated. `--` ends
 * option parsing so a hostile `url` (e.g. `--upload-pack=…`) cannot be read as
 * a git flag (argument injection).
 *
 * Exported for a deterministic command-construction test.
 */
export function buildCloneRepoArgs(
  url: string,
  destination: string,
  followRedirects: boolean,
  cloneFlags: readonly string[] = [],
): string[] {
  return [
    ...(followRedirects ? [] : ['-c', 'http.followRedirects=false']),
    'clone',
    ...cloneFlags,
    '--',
    url,
    destination,
  ];
}

export async function cloneRepo(
  url: string,
  destination: string,
  options?: {
    followRedirects?: boolean;
    nonInteractive?: boolean;
    skipLfsSmudge?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** The caller reserved `destination` empty; a refused clone removes it. */
    destinationCreatedByRequest?: boolean;
  },
): Promise<void> {
  // Default stays redirect-following so unrelated callers (workspace/repo
  // clones of trusted remotes) are unchanged; only callers that pass
  // `followRedirects: false` (the portal external-install path) refuse them.
  const gitOptions = {
    nonInteractive: options?.nonInteractive === true,
    skipLfsSmudge: options?.skipLfsSmudge === true,
    signal: options?.signal,
    timeoutMs: options?.timeoutMs,
  };
  await cloneThenCheckOut(destination, {
    signal: options?.signal,
    destinationCreatedByRequest: options?.destinationCreatedByRequest,
    clone: async () => {
      await runGit(
        buildCloneRepoArgs(
          url,
          destination,
          options?.followRedirects !== false,
          ['--no-checkout'],
        ),
        undefined,
        gitOptions,
      );
    },
    checkOut: () => checkOutClonedHead(destination, gitOptions),
  });
}

/**
 * The checkout a `--no-checkout` clone skipped: `checkout -f` populates the
 * tree exactly as the clone's own checkout would, hooks included. An empty
 * repository has nothing to check out.
 */
async function checkOutClonedHead(
  destination: string,
  gitOptions: {
    nonInteractive?: boolean;
    skipLfsSmudge?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<void> {
  if (await clonedHeadExists(destination, gitOptions.signal))
    await runGit(['checkout', '-q', '-f'], destination, gitOptions);
}

/** Whether a fresh clone's HEAD names a commit; an unborn HEAD does not. */
async function clonedHeadExists(
  destination: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const head = await runGit(
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    destination,
    { nonInteractive: true, signal },
  ).catch((error: unknown): string => quietProbeMiss(error, signal));
  return head !== '';
}

/**
 * A `--quiet` probe's expected "no answer" is exit status 1 (an unborn HEAD,
 * or a HEAD that is not a symbolic ref). Cancellation and every other
 * failure are rethrown, so a cancelled clone never completes.
 */
function quietProbeMiss(error: unknown, signal?: AbortSignal): string {
  signal?.throwIfAborted();
  if (Reflect.get(Object(error), 'code') === 1) return '';
  throw error;
}

/**
 * CAN-7169: the one clone sequence for every Electron clone. The caller's
 * clone runs without a checkout; the HEAD it names is read with the shared
 * validator; only then does the caller's checkout run. A refused HEAD fails
 * the way a failed `git clone` does: the directory the clone created is
 * removed and nothing is checked out.
 */
async function cloneThenCheckOut(
  destination: string,
  steps: {
    signal?: AbortSignal;
    destinationCreatedByRequest?: boolean;
    clone(): Promise<void>;
    checkOut(): Promise<void>;
  },
): Promise<void> {
  // Resolved once; the existence check, the HEAD read and any removal all
  // use this one path.
  const target = resolve(destination);
  const existedBefore =
    steps.destinationCreatedByRequest !== true &&
    (await lstat(target).then(
      () => true,
      () => false,
    ));
  // Each caller's clone step settles only after its git process has exited.
  await steps.clone();
  await refuseInvalidClonedHead(target, existedBefore, steps.signal);
  await steps.checkOut();
}

/**
 * CAN-7169: thrown when a remote's HEAD names a branch Git would not accept
 * as a branch name. The clone is removed before anything is checked out.
 */
export class InvalidRemoteHeadCloneError extends Error {
  readonly code = 'invalid-remote-default-branch';
  /** Why the refused clone was left in place; removal is never retried. */
  readonly cleanupError: unknown;

  constructor(destination: string, cleanupError?: unknown) {
    super(
      cleanupError === undefined
        ? "The repository wasn't cloned because its default branch isn't a valid branch name."
        : `The repository wasn't cloned because its default branch isn't a valid branch name. The partial clone at ${destination} was left in place.`,
    );
    this.name = 'InvalidRemoteHeadCloneError';
    this.cleanupError = cleanupError;
  }
}

/**
 * CAN-7169: `checkout` and `reset` reject `--end-of-options` on Git before
 * 2.43, so their revisions are refused here when they would read as an option.
 */
function revisionArgument(revision: string): string {
  if (revision.startsWith('-'))
    throw new Error('The revision is not a valid revision.');
  return revision;
}

function assertedRef(name: GitRefName): GitRefName {
  assertGitRefName(name);
  return name;
}

/**
 * Removes a refused clone at exactly `target`, the path resolved before the
 * clone ran. A destination that existed before the clone is never removed,
 * and neither is anything that is no longer a real folder (a symlink or a
 * file) when removal starts. The removal is tried once; whatever is left is
 * logged and returned for the caller to report.
 */
async function removeRefusedClone(
  target: string,
  existedBefore: boolean,
): Promise<unknown> {
  const leftInPlace = (reason: string, error?: unknown): unknown => {
    // eslint-disable-next-line no-console
    console.warn('[git] A refused clone was left in place', {
      path: target,
      reason,
      error,
    });
    return error ?? new Error(reason);
  };
  if (existedBefore)
    return leftInPlace('The destination existed before the clone.');
  const now = await lstat(target).catch(() => null);
  if (!now) return undefined;
  if (!now.isDirectory())
    return leftInPlace('The destination is no longer a real folder.');
  try {
    await rm(target, { recursive: true, force: true, maxRetries: 0 });
    return undefined;
  } catch (error) {
    return leftInPlace('The destination could not be removed.', error);
  }
}

/**
 * Reads the branch a fresh `--no-checkout` clone's HEAD names. A name Git
 * would not accept as a branch (an option-shaped `--upload-pack=…`, say) is
 * refused and the clone fails closed; `removeRefusedClone` decides what may
 * be removed.
 */
async function refuseInvalidClonedHead(
  target: string,
  existedBefore: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const head = await runGit(['symbolic-ref', '--quiet', 'HEAD'], target, {
    nonInteractive: true,
    signal,
  }).catch((error: unknown): string => quietProbeMiss(error, signal));
  if (!head.startsWith('refs/heads/')) return;
  if (parseRemoteDefaultBranch(head.slice('refs/heads/'.length), 'clone-head'))
    return;
  throw new InvalidRemoteHeadCloneError(
    target,
    await removeRefusedClone(target, existedBefore),
  );
}

const CLONE_STDERR_TAIL_BYTES = 16 * 1024;
const CLONE_TERMINATE_GRACE_MS = 3_000;

/**
 * `cloneRepo` for the interactive Add project flow: identical environment,
 * redirect policy, and checkout, plus live `--progress` reporting and
 * cancellation that reaches git's helper processes (`git-remote-https`,
 * `index-pack`). On POSIX git runs in its own process group so an abort can
 * signal the whole tree; SIGTERM lets git remove its partial directory, and
 * SIGKILL follows if it does not exit promptly. On Windows the tree is ended
 * with `taskkill /T`. The promise settles only after git has exited, so a
 * caller can safely remove the destination afterwards.
 */
export async function cloneRepoWithLiveProgress(
  url: string,
  destination: string,
  options: {
    signal?: AbortSignal;
    onProgress: (update: GitCloneProgressUpdate) => void;
  },
): Promise<void> {
  if (options.signal?.aborted) throw new Error('Clone cancelled');
  const executable = await getResolvedGitExecutableForSpawn();
  if (options.signal?.aborted) throw new Error('Clone cancelled');
  // CAN-7169: the shared clone sequence. `run` is one live-progress Git step
  // (the `--no-checkout` clone, then its checkout) and settles only after git
  // has exited.
  await cloneThenCheckOutWithLiveProgress(url, destination, options.signal, {
    run: (args: string[], cwd: string | undefined): Promise<void> =>
      new Promise<void>((resolvePromise, reject) => {
        const child = spawn(executable, args, {
          cwd,
          detached: process.platform !== 'win32',
          windowsHide: true,
          env: withGitRequestContextEnv(
            getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
          ),
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let tail = '';
        let pending = '';
        let aborted = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const signalTree = (signal: NodeJS.Signals): void => {
          if (child.pid === undefined) return;
          const exited = child.exitCode !== null || child.signalCode !== null;
          if (process.platform === 'win32') {
            // taskkill names Git's PID, which may belong to another process
            // once Git's exit was seen; stop waiting for a held stderr instead.
            if (exited) {
              child.stderr.destroy();
              return;
            }
            const taskkill = systemTaskkill();
            if (!taskkill) child.kill('SIGKILL');
            else
              // shortcut: taskkill resolves the PID after Git's liveness check, so a Git that exits in between and a new process given its PID would have that tree ended; assign Git to a Job Object at launch (Windows-lane follow-up).
              execFile(
                taskkill,
                ['/PID', String(child.pid), '/T', '/F'],
                { windowsHide: true },
                (): void => undefined,
              );
            return;
          }
          // A process group's ID isn't reused while it has members, so Git's
          // group is signalled even after Git itself exited.
          // shortcut: an emptied group whose ID a new group leader took within the grace gets the signal; record helper start times if that ever matters.
          try {
            process.kill(-child.pid, signal);
          } catch {
            /* Already exited. */
          }
        };
        const abort = (): void => {
          if (aborted) return;
          aborted = true;
          signalTree('SIGTERM');
          killTimer = setTimeout(
            () => signalTree('SIGKILL'),
            CLONE_TERMINATE_GRACE_MS,
          );
        };
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) abort();
        const cleanUp = (): void => {
          if (killTimer) clearTimeout(killTimer);
          options.signal?.removeEventListener('abort', abort);
        };
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string): void => {
          tail = (tail + chunk).slice(-CLONE_STDERR_TAIL_BYTES);
          pending += chunk;
          const lines = pending.split(/[\r\n]/);
          pending = (lines.pop() ?? '').slice(-CLONE_STDERR_TAIL_BYTES);
          for (const line of lines) {
            const update = parseGitCloneProgressLine(line);
            if (update) options.onProgress(update);
          }
        });
        child.once('error', (error): void => {
          cleanUp();
          reject(error);
        });
        child.once('close', (code, signal): void => {
          cleanUp();
          if (aborted) {
            reject(new Error('Clone cancelled'));
            return;
          }
          if (code === 0) {
            resolvePromise();
            return;
          }
          const explanation = tail
            .split(/[\r\n]/)
            .filter((line) => !isGitCloneProgressLine(line))
            .join('\n')
            .trim();
          reject(
            new Error(
              redactRemoteUrlCredentialsInText(explanation) ||
                `git clone exited with ${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`}`,
            ),
          );
        });
      }),
  });
}

/**
 * The clone and its checkout for {@link cloneRepoWithLiveProgress}: the
 * remote's HEAD is checked before anything is checked out, and the checkout
 * reports its own progress, as the clone's checkout did.
 */
async function cloneThenCheckOutWithLiveProgress(
  url: string,
  destination: string,
  signal: AbortSignal | undefined,
  step: { run(args: string[], cwd: string | undefined): Promise<void> },
): Promise<void> {
  await cloneThenCheckOut(destination, {
    signal,
    clone: () =>
      step.run(
        buildCloneRepoArgs(url, destination, true, [
          '--progress',
          '--no-checkout',
        ]),
        undefined,
      ),
    checkOut: async () => {
      if (await clonedHeadExists(destination, signal))
        await step.run(['checkout', '--progress', '-f'], destination);
    },
  });
}

interface BoundedRemoteGitOptions {
  nonInteractive?: boolean;
  skipLfsSmudge?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Initialize a managed checkout without downloading repository history or
 * blobs outside one validated commit. The filtered, depth-one fetch leaves the
 * worktree empty; the caller can inspect its publisher-independent budget
 * before checkout lazily downloads the already-accounted blobs.
 */
export async function cloneRepoAtCommit(
  url: string,
  destination: string,
  commitSha: string,
  options: BoundedRemoteGitOptions = {},
): Promise<void> {
  if (!/^[a-fA-F0-9]{40}$/.test(commitSha)) {
    throw new Error('A full commit SHA is required for a bounded clone');
  }
  const runOptions = {
    nonInteractive: options.nonInteractive === true,
    skipLfsSmudge: options.skipLfsSmudge === true,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  };
  await runGit(['init', '--', destination], undefined, runOptions);
  await runGit(['remote', 'add', '--', 'origin', url], destination, runOptions);
  await fetchRemoteCommit(destination, commitSha, options);
}

/** Fetch only one commit graph/tree, deferring its blobs until checkout. */
export async function fetchRemoteCommit(
  repoPath: string,
  commitSha: string,
  options: BoundedRemoteGitOptions = {},
): Promise<void> {
  if (!/^[a-fA-F0-9]{40}$/.test(commitSha)) {
    throw new Error('A full commit SHA is required for a bounded fetch');
  }
  await runGit(
    ['fetch', '--depth=1', '--filter=blob:none', 'origin', commitSha],
    repoPath,
    {
      nonInteractive: options.nonInteractive === true,
      skipLfsSmudge: options.skipLfsSmudge === true,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    },
  );
}

/** Initialize a local repository from the fixed ref in a verified snapshot bundle. */
export async function initializeRepoFromSnapshotBundle(
  bundlePath: string,
  destination: string,
  commitSha: string,
  options: BoundedRemoteGitOptions = {},
): Promise<void> {
  if (!/^[a-fA-F0-9]{40}$/.test(commitSha)) {
    throw new Error('A full commit SHA is required for a snapshot bundle');
  }
  const runOptions = {
    nonInteractive: true,
    skipLfsSmudge: true,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  };
  await runGit(['init', '--', destination], undefined, runOptions);
  await runGit(
    ['fetch', '--no-tags', '--', bundlePath, 'refs/heads/snapshot'],
    destination,
    runOptions,
  );
  await runGit(
    ['cat-file', '-e', '--end-of-options', `${commitSha}^{commit}`],
    destination,
    runOptions,
  );
}

/**
 * Realize the blobs a two-commit diff needs, in one bounded pass.
 *
 * A shared-container replica is a `--filter=blob:none` partial clone whose tree
 * is sealed read-only once materialization finishes, so git can no longer write
 * lazily fetched objects at read time. Walking the diff here — while the tree is
 * still writable — hydrates exactly the blobs the changed paths need and nothing
 * else, so later committed-file reads are purely local (CAN-2551).
 *
 * The cost is bounded by the size of the branch's own diff, not by the
 * repository, which is why the whole tree is still never un-filtered.
 */
export async function warmCommitRangeDiffObjects(
  repoPath: string,
  oldCommitSha: string,
  newCommitSha: string,
  options: BoundedRemoteGitOptions = {},
): Promise<void> {
  if (
    !/^[a-fA-F0-9]{40}$/.test(oldCommitSha) ||
    !/^[a-fA-F0-9]{40}$/.test(newCommitSha)
  ) {
    throw new Error('Full commit SHAs are required to warm a diff range');
  }
  // The warm decides which blobs get hydrated, so its object view must match
  // the reader's exactly — every read-side call in this file disables object
  // replacement, and a mismatch here would leave the reader hitting missing
  // blobs behind a marker that says the range is ready (CAN-2551).
  await runGit(
    [
      'diff',
      '--numstat',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--end-of-options',
      oldCommitSha,
      newCommitSha,
    ],
    repoPath,
    {
      nonInteractive: options.nonInteractive === true,
      skipLfsSmudge: options.skipLfsSmudge === true,
      disableReplaceObjects: true,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    },
  );
}

/**
 * Materialize the literal blobs stored by a commit without invoking checkout,
 * clean/smudge filters, EOL conversion, or working-tree encodings.
 */
export async function materializeGitCommitRaw(
  repoPath: string,
  commitSha: string,
  options: MaterializeGitCommitRawOptions,
): Promise<RawGitTreeUsage> {
  if (!/^[a-fA-F0-9]{40}$/.test(commitSha)) {
    throw new Error('A full commit SHA is required for raw materialization');
  }
  const deadline =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? Date.now() + options.timeoutMs
      : null;
  const remainingTimeout = (): number | undefined => {
    if (deadline === null) return undefined;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('Raw Git materialization timed out');
    }
    return remaining;
  };
  const entries = (await readdir(repoPath)).filter((entry) => entry !== '.git');
  await Promise.all(
    entries.map((entry) =>
      rm(join(repoPath, entry), { recursive: true, force: true }),
    ),
  );
  const localOnlyGitConfig =
    options.allowPromisorFetch === false
      ? ['-c', 'remote.origin.promisor=false']
      : [];
  const listing = await runGit(
    [
      ...localOnlyGitConfig,
      'ls-tree',
      '-rz',
      '--full-tree',
      '--end-of-options',
      commitSha,
    ],
    repoPath,
    {
      signal: options.signal,
      timeoutMs: remainingTimeout(),
      nonInteractive: true,
      skipLfsSmudge: true,
      disableReplaceObjects: true,
    },
  );
  const records = listing.split('\0').filter(Boolean);
  if (options.maxFiles !== undefined && records.length > options.maxFiles) {
    throw new Error('Raw Git tree exceeds the materialized file limit');
  }
  const blobs = records
    .map((record) => {
      const tab = record.indexOf('\t');
      const header = tab >= 0 ? record.slice(0, tab) : '';
      const relativePath = tab >= 0 ? record.slice(tab + 1) : '';
      const match = /^(100644|100755|120000) blob ([a-f0-9]{40,64})$/.exec(
        header,
      );
      if (!match) {
        throw new Error('Raw Git tree contains an unsupported entry');
      }
      return {
        mode: match[1] as '100644' | '100755' | '120000',
        objectId: match[2],
        relativePath,
        destination: options.resolveDestination(relativePath),
      };
    })
    .sort(
      (left, right) =>
        Number(left.mode === '120000') - Number(right.mode === '120000'),
    );
  if (options.rejectSymlinks && blobs.some((blob) => blob.mode === '120000')) {
    throw new RawGitTreeSymlinkUnsupportedError();
  }

  const isPromisorRemote = await runGit(
    [
      'config',
      '--bool',
      '--default',
      'false',
      '--get',
      'remote.origin.promisor',
    ],
    repoPath,
    { timeoutMs: remainingTimeout() },
  ).then((value) => value === 'true');
  if (
    options.allowPromisorFetch !== false &&
    isPromisorRemote &&
    blobs.length > 0
  ) {
    await runGit(
      [
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-write-fetch-head',
        '--stdin',
        'origin',
      ],
      repoPath,
      {
        stdin: `${Array.from(new Set(blobs.map(({ objectId }) => objectId))).join('\n')}\n`,
        signal: options.signal,
        timeoutMs: remainingTimeout(),
        nonInteractive: true,
        skipLfsSmudge: true,
        disableReplaceObjects: true,
      },
    );
  }
  if (blobs.length === 0) {
    return { fileCount: 0, totalBytes: BigInt(0) };
  }

  const launch = prepareBackgroundProcessLaunch(
    await getResolvedGitExecutableForSpawn(),
    [...localOnlyGitConfig, 'cat-file', '--batch'],
    false,
  );
  const child = spawn(launch.command, launch.args, {
    cwd: repoPath,
    env: {
      ...withGitRequestContextEnv(
        getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
      ),
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_LFS_SKIP_SMUDGE: '1',
      ...(options.allowPromisorFetch === false
        ? { GIT_NO_LAZY_FETCH: '1' }
        : {}),
    },
    signal: options.signal,
    timeout: remainingTimeout(),
    windowsHide: process.platform === 'win32',
  });
  if (launch.lowerPriorityAfterSpawn && typeof child.pid === 'number') {
    lowerSpawnedProcessPriority(child.pid);
  }
  child.stdin.on('error', () => undefined);
  child.stdin.end(`${blobs.map(({ objectId }) => objectId).join('\n')}\n`);
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderr.length < 64 * 1024) stderr += chunk;
  });
  const childCompletion = new Promise<number | null>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', resolveExit);
  });
  void childCompletion.catch(() => undefined);
  const stdout = child.stdout[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  const fillPending = async (): Promise<void> => {
    const next = await stdout.next();
    if (next.done) {
      throw new Error(stderr.trim() || 'Raw Git blob stream ended early');
    }
    const value: unknown = next.value;
    if (!Buffer.isBuffer(value)) {
      throw new Error('Raw Git blob stream returned invalid data');
    }
    const chunk = Buffer.from(value);
    pending =
      pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);
  };
  const readHeader = async (): Promise<string> => {
    let newline = pending.indexOf(0x0a);
    while (newline < 0) {
      if (pending.byteLength > 256) {
        throw new Error('Raw Git blob header is invalid');
      }
      await fillPending();
      newline = pending.indexOf(0x0a);
    }
    const header = pending.subarray(0, newline).toString('ascii');
    pending = pending.subarray(newline + 1);
    return header;
  };
  const writeBlob = async (
    handle: Awaited<ReturnType<typeof open>>,
    size: bigint,
  ): Promise<void> => {
    let remaining = size;
    while (remaining > BigInt(0)) {
      if (pending.byteLength === 0) await fillPending();
      const length =
        remaining < BigInt(pending.byteLength)
          ? Number(remaining)
          : pending.byteLength;
      const bytes = pending.subarray(0, length);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const { bytesWritten } = await handle.write(bytes, offset);
        if (bytesWritten === 0) {
          throw new Error('Unable to persist raw Git blob');
        }
        offset += bytesWritten;
      }
      pending = pending.subarray(length);
      remaining -= BigInt(length);
    }
    if (pending.byteLength === 0) await fillPending();
    if (pending[0] !== 0x0a) {
      throw new Error('Raw Git blob separator is invalid');
    }
    pending = pending.subarray(1);
  };
  const readBlob = async (size: bigint): Promise<Buffer | null> => {
    const bytes =
      size <= BigInt(MAX_SHARED_CONTAINER_SYMLINK_TARGET_BYTES)
        ? Buffer.alloc(Number(size))
        : null;
    let remaining = size;
    let offset = 0;
    while (remaining > BigInt(0)) {
      if (pending.byteLength === 0) await fillPending();
      const length =
        remaining < BigInt(pending.byteLength)
          ? Number(remaining)
          : pending.byteLength;
      if (bytes) pending.copy(bytes, offset, 0, length);
      pending = pending.subarray(length);
      offset += length;
      remaining -= BigInt(length);
    }
    if (pending.byteLength === 0) await fillPending();
    if (pending[0] !== 0x0a) {
      throw new Error('Raw Git blob separator is invalid');
    }
    pending = pending.subarray(1);
    return bytes;
  };

  let totalBytes = BigInt(0);
  try {
    for (const blob of blobs) {
      remainingTimeout();
      const header = await readHeader();
      const match = /^([a-f0-9]{40,64}) blob ([0-9]+)$/.exec(header);
      if (!match || match[1] !== blob.objectId) {
        throw new Error('Raw Git blob header is invalid');
      }
      const blobBytes = BigInt(match[2]);
      totalBytes += blobBytes;
      if (options.maxBytes !== undefined && totalBytes > options.maxBytes) {
        throw new Error('Raw Git tree exceeds the materialized byte limit');
      }
      await mkdir(dirname(blob.destination), { recursive: true });
      const temporaryPath = `${blob.destination}.canopy-raw-${randomUUID()}`;
      if (blob.mode === '120000') {
        const targetBytes = await readBlob(blobBytes);
        if (!targetBytes) continue;
        const target = decodeUtf8SymlinkTarget(
          targetBytes,
          'Raw Git tree contains a non-UTF-8 symlink target',
        );
        if (
          classifySharedContainerSymlinkTarget(blob.relativePath, target) !==
          'in-repository'
        ) {
          continue;
        }
        await symlink(target, temporaryPath);
        try {
          await rename(temporaryPath, blob.destination);
        } finally {
          await rm(temporaryPath, { force: true });
        }
        continue;
      }
      const handle = await open(
        temporaryPath,
        'wx',
        blob.mode === '100755' ? 0o755 : 0o644,
      );
      try {
        await writeBlob(handle, blobBytes);
        await handle.close();
        await rename(temporaryPath, blob.destination);
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(temporaryPath, { force: true });
        throw error;
      }
    }
    const exitCode = await childCompletion;
    if (exitCode !== 0) {
      throw new Error(stderr.trim() || 'Unable to read raw Git blobs');
    }
  } catch (error) {
    child.kill();
    await childCompletion.catch(() => undefined);
    throw error;
  }
  return { fileCount: records.length, totalBytes };
}

export async function fetchOrigin(
  repoPath: string,
  options: Parameters<typeof fetchAvailableOrigin>[1] = {},
): Promise<void> {
  // Only automatic observations may silently skip an unavailable target.
  // Explicit and lifecycle fetches keep their ordinary Git success/error contract.
  if (options.ttlMs !== undefined) {
    const { withGitReadPath } = await import('./worktree-read-availability');
    try {
      return await withGitReadPath(repoPath, undefined, () =>
        fetchAvailableOrigin(repoPath, options),
      );
    } finally {
      invalidateObservedGitRefs();
    }
  }
  return fetchAvailableOrigin(repoPath, options);
}

async function fetchAvailableOrigin(
  repoPath: string,
  options: {
    prune?: boolean;
    signal?: AbortSignal;
    ttlMs?: number;
    backgroundPriority?: boolean;
    nonInteractive?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<void> {
  const prune = options.prune === true;
  // Deduplicate concurrent fetches per git common dir, but keep pruned and
  // non-pruned fetches on separate keys: a caller that needs stale
  // `origin/<b>` refs pruned must not be satisfied by an in-flight
  // non-pruning fetch that leaves them behind.
  const commonDir = await getGitCommonDir(repoPath).catch(() => repoPath);
  const fetchKey = prune ? `${commonDir}#prune` : commonDir;
  const originUrl = await resolveFetchOriginUrl(commonDir, repoPath);
  const stateKey = fetchOriginStateKey(fetchKey, originUrl);
  const fetchIdentity: GitFetchFreshnessIdentity | null = originUrl
    ? { commonDir, originUrl, prune }
    : null;
  let freshnessIdentity: GitFetchFreshnessIdentity | null = null;
  // `ttlMs` callers (periodic diff-stats refresh) accept bounded staleness:
  // every worktree of a repo shares the same common dir, so without a TTL a
  // fleet of worktrees re-fetches the same remote once per poll cycle each.
  // User-initiated flows (push/pull/branch dialogs) omit `ttlMs` and always
  // fetch. Successful automatic freshness is advisory and durable across app
  // relaunches; origin identity is part of validation so a changed remote is a
  // cold miss. Failed automatic fetches use a shorter process-local and durable
  // retry window so an offline machine is not retried on every poll tick.
  if (options.ttlMs !== undefined) {
    const now = Date.now();
    const retryAfterAt = fetchOriginRetryAfterAtMs.get(stateKey);
    if (retryAfterAt !== undefined && now < retryAfterAt) {
      return;
    }
    const completedAt = fetchOriginCompletedAtMs.get(stateKey);
    if (completedAt !== undefined && now - completedAt < options.ttlMs) {
      return;
    }

    freshnessIdentity = fetchIdentity;
    if (freshnessIdentity) {
      const durableFreshness = await readGitFetchFreshness(
        freshnessIdentity,
      ).catch(() => null);
      const durableRetryAfterAt = Date.parse(
        durableFreshness?.retryAfterAt ?? '',
      );
      if (Number.isFinite(durableRetryAfterAt)) {
        if (now < durableRetryAfterAt) {
          fetchOriginRetryAfterAtMs.set(stateKey, durableRetryAfterAt);
          return;
        }
      } else {
        const durableSuccessAt = Date.parse(
          durableFreshness?.lastSuccessAt ?? '',
        );
        if (
          Number.isFinite(durableSuccessAt) &&
          now - durableSuccessAt < options.ttlMs
        ) {
          fetchOriginCompletedAtMs.set(stateKey, durableSuccessAt);
          return;
        }
      }
    }
  }
  const activeFetch = fetchOriginPromises.get(stateKey);
  if (activeFetch) {
    try {
      await waitForPromiseWithSignal(activeFetch, options.signal);
    } catch (error) {
      if (options.signal === undefined) {
        return;
      }
      await invalidateFetchOriginFreshness(commonDir, originUrl);
      throw error;
    }
    return;
  }

  const args = prune ? ['fetch', '--prune', 'origin'] : ['fetch', 'origin'];
  if (options.signal !== undefined) {
    try {
      await runGit(args, repoPath, {
        signal: options.signal,
        backgroundPriority: options.backgroundPriority,
        nonInteractive: options.nonInteractive,
        timeoutMs: options.timeoutMs,
      });
    } catch (error) {
      await invalidateFetchOriginFreshness(commonDir, originUrl);
      throw error;
    }
    const succeededAt = Date.now();
    fetchOriginCompletedAtMs.set(stateKey, succeededAt);
    fetchOriginRetryAfterAtMs.delete(stateKey);
    if (freshnessIdentity) {
      await recordGitFetchSuccess({
        identity: freshnessIdentity,
        succeededAt,
      }).catch(() => undefined);
    }
    return;
  }
  const fetchPromise = runGit(args, repoPath, {
    backgroundPriority: options.backgroundPriority,
    nonInteractive: options.nonInteractive,
    timeoutMs: options.timeoutMs,
  })
    .then(async () => {
      const succeededAt = Date.now();
      fetchOriginCompletedAtMs.set(stateKey, succeededAt);
      fetchOriginRetryAfterAtMs.delete(stateKey);
      if (freshnessIdentity) {
        await recordGitFetchSuccess({
          identity: freshnessIdentity,
          succeededAt,
        }).catch(() => undefined);
      }
    })
    .catch(async (error: unknown) => {
      const failedAt = Date.now();
      if (freshnessIdentity) {
        const fallbackRetryAfterAt = failedAt + 30_000;
        fetchOriginRetryAfterAtMs.set(stateKey, fallbackRetryAfterAt);
        const entry = await recordGitFetchFailure({
          identity: freshnessIdentity,
          failedAt,
        }).catch(() => null);
        const retryAfterAt = Date.parse(entry?.retryAfterAt ?? '');
        if (Number.isFinite(retryAfterAt)) {
          fetchOriginRetryAfterAtMs.set(stateKey, retryAfterAt);
        }
      } else {
        fetchOriginCompletedAtMs.set(stateKey, failedAt);
      }
      throw error;
    })
    .finally((): void => {
      fetchOriginPromises.delete(stateKey);
    });
  fetchOriginPromises.set(stateKey, fetchPromise);
  await fetchPromise.catch(() => undefined);
}

export async function getAheadBehindCounts(
  repoPath: string,
  localRef: string,
  remoteRef: string,
): Promise<{ ahead: number; behind: number }> {
  const output = await runGit(
    [
      'rev-list',
      '--left-right',
      '--count',
      '--end-of-options',
      `${localRef}...${remoteRef}`,
    ],
    repoPath,
  );
  const [aheadRaw, behindRaw] = output.trim().split(/\s+/);
  const ahead = Number.parseInt(aheadRaw ?? '0', 10);
  const behind = Number.parseInt(behindRaw ?? '0', 10);
  return {
    ahead: Number.isNaN(ahead) ? 0 : ahead,
    behind: Number.isNaN(behind) ? 0 : behind,
  };
}

export async function pullBranchFastForward(
  repoPath: string,
  branchName: GitRefName,
): Promise<void> {
  // CAN-7169: only a validated name, which never starts with '-', re-checked
  // here. The argv (and the command Git's errors echo) is unchanged.
  assertGitRefName(branchName);
  await runGit(['pull', '--ff-only', 'origin', branchName], repoPath);
}

export async function pullBranchRebase(
  repoPath: string,
  branchName: GitRefName,
): Promise<void> {
  await runGit(
    // CAN-7169: only a validated name, which never starts with '-'.
    ['pull', '--rebase', '--autostash', 'origin', assertedRef(branchName)],
    repoPath,
  );
}

export async function isRebaseInProgress(repoPath: string): Promise<boolean> {
  const [mergePath, applyPath] = await Promise.all([
    runGit(['rev-parse', '--git-path', 'rebase-merge'], repoPath),
    runGit(['rev-parse', '--git-path', 'rebase-apply'], repoPath),
  ]);
  const [merge, apply] = await Promise.all([
    stat(resolveGitPath(repoPath, mergePath)).then(
      () => true,
      () => false,
    ),
    stat(resolveGitPath(repoPath, applyPath)).then(
      () => true,
      () => false,
    ),
  ]);
  return merge || apply;
}

export async function hasAutostashEntry(repoPath: string): Promise<boolean> {
  try {
    const output = await runGit(['stash', 'list'], repoPath);
    return output.split('\n').some((line) => line.includes('autostash'));
  } catch {
    return false;
  }
}

export async function hasUnmergedPaths(repoPath: string): Promise<boolean> {
  try {
    const output = await runGit(['status', '--porcelain=v1'], repoPath);
    return output
      .split('\n')
      .some((line) => /^(U[UADM]|[ADM]U|DD|AA)/.test(line));
  } catch {
    return false;
  }
}

export async function discardUncommittedChanges(
  repoPath: string,
): Promise<void> {
  await runGit(['reset', '--hard', 'HEAD'], repoPath);
  await runGit(['clean', '-fd'], repoPath);
}

export interface SnapshotRestoreRef {
  treeSha: string;
  headCommitSha?: string;
}

/**
 * Restore a repository to a previously captured snapshot.
 *
 * - When `headCommitSha` is provided, hard-resets HEAD to that commit so
 *   commits the agent created during a turn are rolled back.
 * - Then overlays the captured working-tree state via `read-tree --reset -u`
 *   so any uncommitted edits at snapshot time are restored.
 * - Finally `git clean -fd` removes files that were created since the
 *   snapshot. Ignored files (gitignored build artifacts like `node_modules`)
 *   are left alone.
 *
 * The order matters: the HEAD reset is what makes the index/working tree
 * match the captured commit; `read-tree --reset -u` then puts in any
 * uncommitted state that existed at snapshot time.
 */
export async function restoreToSnapshot(
  repoPath: string,
  ref: SnapshotRestoreRef,
): Promise<void> {
  if (!GIT_OBJECT_ID_RE.test(ref.treeSha)) {
    throw new Error('Invalid tree SHA');
  }
  if (
    ref.headCommitSha !== undefined &&
    !GIT_OBJECT_ID_RE.test(ref.headCommitSha)
  ) {
    throw new Error('Invalid HEAD commit SHA');
  }

  if (ref.headCommitSha) {
    await runGit(
      disableGitHooks(['reset', '--hard', revisionArgument(ref.headCommitSha)]),
      repoPath,
    );
  } else {
    let headExists = false;
    try {
      await runGit(
        disableGitHooks(['rev-parse', '--verify', 'HEAD']),
        repoPath,
      );
      headExists = true;
    } catch {
      headExists = false;
    }
    if (headExists) {
      await runGit(disableGitHooks(['update-ref', '-d', 'HEAD']), repoPath);
    }
    await runGit(disableGitHooks(['read-tree', '--empty']), repoPath);
  }

  await runGit(
    disableGitHooks(['read-tree', '--reset', '-u', ref.treeSha]),
    repoPath,
  );
  await runGit(disableGitHooks(['clean', '-fd']), repoPath);
}

/**
 * Revert a single uncommitted file to its HEAD state.
 * Strategy varies by status to handle files that may not exist in HEAD.
 */
export async function revertUncommittedFile(
  repoPath: string,
  filePath: string,
  status: ChangedFileStatus,
  previousPath?: string,
): Promise<void> {
  switch (status) {
    case 'untracked':
      await unlink(join(repoPath, filePath));
      break;

    case 'added':
      // Newly staged files don't exist in HEAD; git rm -f reliably removes them.
      await runGit(['rm', '-f', '--', filePath], repoPath);
      break;

    case 'copied':
      // Remove the copy; the original at previousPath is unchanged.
      await runGit(['rm', '-f', '--', filePath], repoPath);
      break;

    case 'renamed': {
      if (!previousPath) {
        throw new Error(
          `Cannot revert renamed file "${filePath}": previousPath is required`,
        );
      }
      // A rename is delete(previousPath) + add(filePath); restore both.
      await runGit(
        [
          'restore',
          '--source=HEAD',
          '--staged',
          '--worktree',
          '--',
          filePath,
          previousPath,
        ],
        repoPath,
      );
      break;
    }

    case 'modified':
    case 'deleted':
    case 'type-changed':
    case 'unmerged':
      await runGit(
        ['restore', '--source=HEAD', '--staged', '--worktree', '--', filePath],
        repoPath,
      );
      break;

    case 'unknown':
      throw new Error(
        `Cannot revert file "${filePath}": unknown status is not supported`,
      );

    default: {
      const _exhaustive: never = status;
      throw new Error(`Unhandled file status: ${String(_exhaustive)}`);
    }
  }
}

export async function checkoutLocalOrRemoteBranch(
  repoPath: string,
  branchName: string,
): Promise<void> {
  if (await doesLocalBranchExist(repoPath, branchName)) {
    await runGit(['switch', '--no-guess', '--', branchName], repoPath);
    return;
  }

  await runGit(
    [
      ...GIT_EXACT_CATALOGUE_REF_ARGS,
      'checkout',
      '-b',
      branchName,
      '--track',
      `refs/remotes/origin/${branchName}`,
      '--',
    ],
    repoPath,
  );
}

async function abortMerge(repoPath: string): Promise<void> {
  try {
    await runGit(['merge', '--abort'], repoPath);
  } catch {
    // No merge in progress
  }
}

async function removeOriginRemote(repoPath: string): Promise<void> {
  try {
    await runGit(['remote', 'remove', 'origin'], repoPath);
  } catch {
    // Best-effort cleanup so linking can be retried.
  }
}

/** The local-branch reads that decide whether a new name is free. */
function gitBranchNameReads(repoPath: string): GitBranchNameReads {
  return {
    localBranchExists: (branch) => doesLocalBranchExist(repoPath, branch),
    listLocalBranchesUnder: (name) =>
      runGit(
        ['for-each-ref', '--format=%(refname)', `refs/heads/${name}/`],
        repoPath,
      ),
  };
}

/**
 * Check whether creating a branch with the given name would conflict with
 * existing refs in the hierarchy (e.g. "robin" conflicts when
 * "robin/api-382/logger-test" already exists, because git stores refs as
 * files/directories and a name can't be both).
 */
function hasRefConflict(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  return hasGitBranchRefConflict(gitBranchNameReads(repoPath), branchName);
}

export async function validateBranchName(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  // CAN-7169: never hand Git an option-shaped name, even to validate it.
  if (branchName.startsWith('-')) return false;
  try {
    await runGit(['check-ref-format', '--branch', branchName], repoPath);
    return true;
  } catch (error) {
    // Git exits 128 for an invalid branch. Missing/unusable Git is not a name
    // collision: keep its actionable error instead of exhausting generated IDs.
    if (
      hostOperatingSystem() === 'linux' &&
      !(
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 128
      )
    ) {
      throw error;
    }
    return false;
  }
}

/** Rename takes a literal local branch name, not a previous-checkout expression. */
export async function checkBranchNameForRename(
  repoPath: string,
  name: string,
): Promise<'invalid-branch-name' | 'branch-unavailable' | null> {
  // These branch-only restrictions are not checked on a fully qualified ref;
  // NUL cannot be passed in argv at all.
  if (name.startsWith('-') || name === 'HEAD' || name.includes('\0'))
    return 'invalid-branch-name';
  try {
    // Full-ref validation exits 1 for invalid syntax. The --branch form exits
    // 128, indistinguishable from an unreadable Git config or repository.
    await runGit(['check-ref-format', `refs/heads/${name}`], repoPath);
  } catch (error) {
    if (getErrorExitCode(error) === 1) return 'invalid-branch-name';
    throw error;
  }
  // An exact lookup also finds loose refs with different casing on a
  // case-insensitive filesystem. A branch --list pattern would miss them.
  for (const branch of [name, ...parentBranchNames(name)]) {
    try {
      await runGit(
        ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
        repoPath,
      );
      return 'branch-unavailable';
    } catch (error) {
      if (getErrorExitCode(error) !== 1) throw error;
    }
  }
  const descendant = await runGit(
    ['for-each-ref', '--count=1', '--format=%(refname)', `refs/heads/${name}/`],
    repoPath,
  );
  return descendant ? 'branch-unavailable' : null;
}

export async function isBranchNameAvailable(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  if (!(await validateBranchName(repoPath, branchName))) {
    return false;
  }

  if (await doesLocalBranchExist(repoPath, branchName)) {
    return false;
  }

  return !(await hasRefConflict(repoPath, branchName));
}

export async function resolveSharedAvailableBranchName(
  repoPaths: string[],
  branchName: string,
): Promise<string | null> {
  if (repoPaths.length === 0) {
    return null;
  }

  const preferredAvailability = await Promise.all(
    repoPaths.map((repoPath) => isBranchNameAvailable(repoPath, branchName)),
  );
  if (preferredAvailability.every(Boolean)) {
    return branchName;
  }

  for (let i = 2; i <= 100; i += 1) {
    const candidate = appendBranchSuffix(branchName, i);
    const candidateAvailability = await Promise.all(
      repoPaths.map((repoPath) => isBranchNameAvailable(repoPath, candidate)),
    );
    if (candidateAvailability.every(Boolean)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Return a branch name that is safe to create.  If `branchName` would collide
 * with an existing ref hierarchy, appends `-2`, `-3`, … until a free name is
 * found.
 */
function safeBranchName(repoPath: string, branchName: string): Promise<string> {
  return selectAvailableGitBranchName(gitBranchNameReads(repoPath), branchName);
}

/** Read-only Git for the shared worktree name probe, with the selected executable. */
export function runWorktreeNameProbeGit(
  args: string[],
  cwd: string,
): Promise<string> {
  return runGit(args, cwd);
}

export async function listRegisteredWorktreePaths(
  repoPath: string,
): Promise<Set<string>> {
  const output = await runGit(['worktree', 'list', '--porcelain'], repoPath, {
    preserveWhitespace: true,
  });
  const registeredPaths = new Set<string>();

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('worktree ')) {
      continue;
    }

    const worktreePath = line.slice('worktree '.length).trim();
    if (worktreePath) {
      registeredPaths.add(worktreePath);
    }
  }

  return registeredPaths;
}

export async function isRegisteredWorktreePath(
  repoPath: string,
  worktreePath: string,
): Promise<boolean> {
  const registeredPaths = await listRegisteredWorktreePaths(repoPath);
  const realWorktreePath = await realpath(worktreePath).catch(() =>
    resolve(worktreePath),
  );

  for (const registeredPath of Array.from(registeredPaths)) {
    const realRegisteredPath = await realpath(registeredPath).catch(() =>
      resolve(registeredPath),
    );
    if (realRegisteredPath === realWorktreePath) {
      return true;
    }
  }

  return false;
}

async function findExistingWorktreePathForBranch(
  repoRoot: string,
  branchName: string,
): Promise<string | null> {
  const output = await runGit(['worktree', 'list', '--porcelain'], repoRoot, {
    preserveWhitespace: true,
  });
  const worktreeEntry = parseGitWorktreeListPorcelain(output).find(
    (entry) => entry.branchName === branchName,
  );
  return worktreeEntry?.worktreePath ?? null;
}

async function readBranchListWorktrees(
  worktreePath: string,
  signal?: AbortSignal,
): Promise<{ output: string; checkoutPath: string }> {
  const repoRoot = await getRepoRootFromWorktree(worktreePath, { signal });
  const output = await runGit(['worktree', 'list', '--porcelain'], repoRoot, {
    signal,
    preserveWhitespace: true,
  });
  return { output, checkoutPath: worktreePath };
}

/** Read-only equivalent of branch -d's upstream-or-main-HEAD merge gate. */
export async function readLocalBranchMergeState(
  repoPath: string,
  branchName: string,
): Promise<{ exists: boolean; merged: boolean }> {
  const ref = `refs/heads/${branchName}`;
  const rows = await runGit(
    [
      'for-each-ref',
      '--format=%(refname) %(objectname) %(upstream)',
      '--end-of-options',
      ref,
    ],
    repoPath,
  );
  const row = rows.split('\n').find((line) => line.split(' ')[0] === ref);
  if (!row) return { exists: false, merged: true };
  const [, tip, upstream] = row.split(' ');
  if (!tip) throw new Error('Cannot resolve the local branch tip.');
  // Like branch -d, a configured upstream that no longer resolves (pruned
  // after its remote branch was deleted) falls back to HEAD.
  const configuredBase = upstream
    ? await runGit(
        ['rev-parse', '--verify', '--quiet', '--end-of-options', upstream],
        repoPath,
      ).catch(() => '')
    : '';
  const base =
    configuredBase ||
    (await runGit(['rev-parse', '--verify', 'HEAD'], repoPath));
  try {
    await runGit(
      ['merge-base', '--is-ancestor', '--end-of-options', tip, base],
      repoPath,
    );
    return { exists: true, merged: true };
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 1
    )
      return { exists: true, merged: false };
    throw error;
  }
}

/** The Git reads `worker.git.branch.list` runs in one checkout. */
export function gitBranchListReads(
  worktreePath: string,
  signal?: AbortSignal,
): {
  readBranchRefs(): Promise<string>;
  readWorktreeList(): Promise<{ output: string; checkoutPath: string }>;
  readHeadUnborn(): Promise<boolean | undefined>;
} {
  return {
    readBranchRefs: () =>
      runGit([...GIT_BRANCH_LIST_REF_ARGS], worktreePath, {
        signal,
        preserveWhitespace: true,
      }),
    readWorktreeList: () => readBranchListWorktrees(worktreePath, signal),
    readHeadUnborn: async () =>
      (
        await readGitHeadState(worktreePath, {
          signal,
          verifyCommit: () =>
            runGit(
              ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
              worktreePath,
              { timeoutMs: 2000, maxBuffer: 4096, signal },
            ),
        })
      ).headUnborn,
  };
}

export async function listBranches(
  worktreePath: string,
  options: {
    resolveDefaultBranch?: (repoPath: string) => Promise<string | null>;
    exactWorktreeBaseBranch?: boolean;
  } = {},
): Promise<ListBranchesResponse> {
  return listGitBranches(
    {
      ...gitBranchListReads(worktreePath),
      resolveDefaultBranch: () =>
        options.resolveDefaultBranch
          ? options.resolveDefaultBranch(worktreePath)
          : getRemoteDefaultBranch(worktreePath),
    },
    (defaultBranch) => defaultBranch,
    options.exactWorktreeBaseBranch,
  );
}

/**
 * The desktop's port for `worker.git.checkout` and `worker.git.branch.create`
 * in one checkout: today's runners and environments. Status and the current
 * branch use the desktop-shared runner (with the user's Canopy environment);
 * the rest use this module's runner, and only the single-branch fetch is
 * non-interactive. Exact creation checks the signal before its first effect.
 */
export function gitBranchWritePort(
  worktreePath: string,
  signal?: AbortSignal,
): GitBranchWritePort {
  return {
    signal,
    hasUncommittedChanges: () => hasUncommittedChanges(worktreePath),
    readWorktreeList: () => readBranchListWorktrees(worktreePath),
    remoteBranchExists: (branch) => doesRemoteBranchExist(worktreePath, branch),
    fetchRemoteBranch: (branch) => fetchOriginBranchRef(worktreePath, branch),
    isValidBranchName: (name) => validateBranchName(worktreePath, name),
    ...gitBranchNameReads(worktreePath),
    currentBranch: () => getCurrentBranch(worktreePath),
    readHeadRef: () => readGitSymbolicHead(worktreePath),
    checkout: async (branch) => {
      await runGit(['switch', '--no-guess', '--', branch], worktreePath);
    },
    resolveCatalogBranch: (branch, remote) =>
      readGitCatalogBranch(
        worktreePath,
        `${remote ? 'refs/remotes/origin/' : 'refs/heads/'}${branch}`,
      ),
    readTrackingConfig: () => readGitBranchTrackingConfig(worktreePath),
    checkoutNewBranch: async (name, startPoint) => {
      await runGit(
        [
          ...(startPoint.startsWith('refs/')
            ? GIT_EXACT_CATALOGUE_REF_ARGS
            : []),
          'checkout',
          '-b',
          name,
          revisionArgument(startPoint),
          ...(startPoint.startsWith('refs/') ? ['--'] : []),
        ],
        worktreePath,
      );
    },
    createBranch: async (name, startPoint) => {
      await runGit(
        [...GIT_EXACT_CATALOGUE_REF_ARGS, 'branch', name, startPoint],
        worktreePath,
      );
    },
    renameCurrentBranch: (name) => renameBranch(worktreePath, name),
  };
}

/**
 * The `worker.git.branch.delete` port over one repository: today's
 * main-process runner for the listing and both effects.
 */
export function gitBranchDeletePort(
  repoPath: string,
  options: { backgroundPriority?: boolean } = {},
): GitBranchDeletePort {
  return {
    listCheckedOutBranches: () => listCheckedOutBranches(repoPath),
    deleteBranch: async (branch, force) => {
      await runGit(['branch', force ? '-D' : '-d', '--', branch], repoPath);
    },
    deleteBranchRef: async (branch, tip) => {
      await runGit(
        ['update-ref', '-d', `refs/heads/${branch}`, tip],
        repoPath,
        options,
      );
    },
  };
}

export function checkoutBranch(
  worktreePath: string,
  branchName: string,
  remote?: boolean,
): Promise<void> {
  return checkoutGitBranch(gitBranchWritePort(worktreePath), branchName, {
    remote,
  });
}

export function createBranchAndCheckout(
  worktreePath: string,
  newBranchName: string,
  startPoint: string,
): ReturnType<typeof createGitBranch> {
  return createGitBranch(
    gitBranchWritePort(worktreePath),
    newBranchName,
    startPoint,
  );
}

/**
 * The start point `createWorktree` would give a new branch, from local refs
 * only: the local origin default branch (`origin/HEAD`, else `origin/main`,
 * `master` or `develop`) when that ref exists, else HEAD. No fetch or remote
 * lookup, so an archive restore can check it and then create its branch from
 * exactly that ref.
 */
export async function resolveLocalDefaultStartPoint(
  repoPath: string,
): Promise<string> {
  const defaultBranch = await getRemoteDefaultBranch(repoPath, {
    allowNetwork: false,
  });
  return defaultBranch && (await doesRemoteBranchExist(repoPath, defaultBranch))
    ? `refs/remotes/origin/${defaultBranch}`
    : 'HEAD';
}

export async function createWorktree(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  options: { backgroundPriority?: boolean } = {},
): Promise<string> {
  return addGitWorktree(
    {
      fetch: () =>
        fetchOrigin(repoPath, {
          backgroundPriority: options.backgroundPriority,
        }),
      defaultBranch: () =>
        getRemoteDefaultBranch(repoPath, { preferRemote: true }),
      localBranchExists: (branch) => doesLocalBranchExist(repoPath, branch),
      availableBranchName: (branch) => safeBranchName(repoPath, branch),
      add: async (branch, startPoint, create) => {
        await runWorktreeAdd(
          disableGitHooks([
            ...(startPoint?.startsWith('refs/')
              ? GIT_EXACT_CATALOGUE_REF_ARGS
              : []),
            'worktree',
            'add',
            ...(create ? ['-b', branch, worktreePath] : [worktreePath, branch]),
            ...(create && startPoint ? [startPoint] : []),
          ]),
          repoPath,
          create ? (startPoint ?? 'HEAD') : branch,
          options,
        );
      },
    },
    branchName,
  );
}

/**
 * Whether `branchName` is currently checked out at any worktree of the repo.
 * git refuses to check the same branch out at two worktrees, so creation
 * flows use this to fall back to a fresh branch instead of failing with
 * "fatal: '<branch>' is already checked out at '<path>'".
 */
export async function isBranchCheckedOutInAnyWorktree(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  try {
    return (
      (await findExistingWorktreePathForBranch(repoPath, branchName)) !== null
    );
  } catch {
    return false;
  }
}

/**
 * `createWorktree`, but resilient to the seed branch being checked out at
 * another worktree of the same repo (typically the destination worktree left
 * behind by a previous split of the same combination): instead of failing,
 * a fresh uniquified branch is created at the seed branch's tip so the new
 * checkout still starts from the same commit.
 */
export async function createWorktreeAvoidingCheckedOutBranch(
  repoPath: string,
  worktreePath: string,
  seedBranch: string,
  options: { backgroundPriority?: boolean } = {},
): Promise<string> {
  if (
    (await doesLocalBranchExist(repoPath, seedBranch)) &&
    (await isBranchCheckedOutInAnyWorktree(repoPath, seedBranch))
  ) {
    return createWorktreeFromStartPoint(
      repoPath,
      worktreePath,
      seedBranch,
      `refs/heads/${seedBranch}`,
      options,
    );
  }
  return createWorktree(repoPath, worktreePath, seedBranch, options);
}

function readGitBranchTrackingConfig(
  repoPath: string,
  options: { backgroundPriority?: boolean } = {},
): Promise<string> {
  return runGit(
    [
      'config',
      '--local',
      '--null',
      '--get-regexp',
      GIT_BRANCH_TRACKING_CONFIG_PATTERN,
    ],
    repoPath,
    { ...options, preserveWhitespace: true },
  ).catch((error: unknown) => {
    if (getErrorExitCode(error) === 1) return '';
    throw error;
  });
}

function readGitSymbolicHead(
  path: string,
  options: { backgroundPriority?: boolean } = {},
): Promise<string | null> {
  return runGit(['symbolic-ref', '--quiet', 'HEAD'], path, {
    ...options,
    preserveWhitespace: true,
  })
    .then((ref) => ref.replace(/\r?\n$/, ''))
    .catch((error: unknown) => {
      if (getErrorExitCode(error) === 1) return null;
      throw error;
    });
}

function readGitCatalogBranch(
  path: string,
  ref: string,
): Promise<string | undefined> {
  return resolveExactRefSha(path, ref).catch((error: unknown) => {
    if (getErrorExitCode(error) === 128) return undefined;
    throw error;
  });
}

export async function createWorktreeFromStartPoint(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  startPoint: string,
  options: {
    backgroundPriority?: boolean;
    trackingRef?: string;
    /** Create exactly `branchName`; a taken name fails instead of taking a suffix. */
    exactBranchName?: boolean;
    /** Pass `--track` so the upstream does not depend on `branch.autoSetupMerge`. */
    forceTracking?: boolean;
  } = {},
): Promise<string> {
  const resolvedName = options.exactBranchName
    ? branchName
    : await safeBranchName(repoPath, branchName);
  const trackingRef = options.trackingRef;
  const add = (): Promise<void> =>
    runWorktreeAdd(
      disableGitHooks([
        ...((trackingRef ?? startPoint).startsWith('refs/')
          ? GIT_EXACT_CATALOGUE_REF_ARGS
          : []),
        'worktree',
        'add',
        ...(options.forceTracking ? ['--track'] : []),
        '-b',
        resolvedName,
        '--',
        worktreePath,
        trackingRef ?? startPoint,
      ]),
      repoPath,
      startPoint,
      options,
    );
  if (!trackingRef) {
    await add();
    return resolvedName;
  }

  const expectedTip = startPoint.replace(/\^\{commit\}$/, '');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedTip))
    throw new Error('Worktree tracking requires a pinned commit.');
  await createAndVerifyGitCheckout(
    {
      readHeadRef: () => readGitSymbolicHead(worktreePath, options),
      branchExists: () => doesLocalBranchExist(repoPath, resolvedName),
      readBranchTip: () =>
        readGitCatalogBranch(repoPath, `refs/heads/${resolvedName}`),
      readSourceTip: () => readGitCatalogBranch(repoPath, trackingRef),
      readTrackingConfig: () => readGitBranchTrackingConfig(repoPath, options),
      worktreeExists: async () => {
        // A directory alone is not a Git worktree. Check its registration
        // and metadata before reporting that the checkout survived.
        if (!(await isRegisteredWorktreePath(repoPath, worktreePath)))
          return false;
        try {
          await stat(join(worktreePath, '.git'));
          return true;
        } catch (error) {
          if (
            typeof error === 'object' &&
            error !== null &&
            Reflect.get(error, 'code') === 'ENOENT'
          )
            return false;
          throw error;
        }
      },
    },
    {
      branch: resolvedName,
      expectedTip,
      create: add,
    },
  );
  return resolvedName;
}

/** Preserve successful creation cost; diagnose only the failed add itself. */
async function runWorktreeAdd(
  args: string[],
  repoPath: string,
  startPoint: string,
  options: { backgroundPriority?: boolean },
): Promise<void> {
  try {
    await runGit(args, repoPath, options);
  } catch (error) {
    await classifyWorktreeAddFailure(error, repoPath, startPoint, () =>
      runGit(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], repoPath, {
        timeoutMs: 2000,
        maxBuffer: 4096,
      }),
    );
    throw error;
  }
}

export function parseWorktreeListPorcelain(
  output: string,
): Map<string, string> {
  return parseGitCheckedOutBranches(output);
}

export async function listCheckedOutBranches(
  repoPath: string,
): Promise<Map<string, string>> {
  const output = await runGit(['worktree', 'list', '--porcelain'], repoPath, {
    preserveWhitespace: true,
  });
  return parseWorktreeListPorcelain(output);
}

export async function checkoutDetachedRef(
  worktreePath: string,
  ref: string,
  options?: {
    signal?: AbortSignal;
    skipLfsSmudge?: boolean;
    timeoutMs?: number;
  },
): Promise<void> {
  await runGit(
    disableGitHooks(['checkout', '--detach', revisionArgument(ref)]),
    worktreePath,
    {
      signal: options?.signal,
      skipLfsSmudge: options?.skipLfsSmudge,
      timeoutMs: options?.timeoutMs,
    },
  );
}

export async function createWorktreeForExistingBranch(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  options: {
    backgroundPriority?: boolean;
    /** Use only this exact namespace. Omitted keeps the local-then-origin lookup. */
    namespace?: 'local' | 'origin';
  } = {},
): Promise<string> {
  const { namespace } = options;
  await fetchOrigin(repoPath, {
    backgroundPriority: options.backgroundPriority,
  });
  if (namespace === 'origin') {
    const ref = `refs/remotes/origin/${branchName}`;
    const commit = await readGitCatalogBranch(repoPath, ref);
    if (commit === undefined || !GIT_OBJECT_ID_RE.test(commit))
      throw new Error(`Branch "${branchName}" was not found`);
    // A local branch of the same name is a different identity; never attach it.
    if (await doesLocalBranchExist(repoPath, branchName))
      throw new Error(`Branch "${branchName}" exists locally`);
    return createWorktreeFromStartPoint(
      repoPath,
      worktreePath,
      branchName,
      `${commit}^{commit}`,
      {
        ...options,
        trackingRef: ref,
        exactBranchName: true,
        forceTracking: true,
      },
    );
  }
  if (await doesLocalBranchExist(repoPath, branchName)) {
    await runGit(
      disableGitHooks([
        'worktree',
        'add',
        ...(namespace === 'local' ? ['--no-guess-remote'] : []),
        '--',
        worktreePath,
        branchName,
      ]),
      repoPath,
      { backgroundPriority: options.backgroundPriority },
    );
    if (
      namespace === 'local' &&
      (await readGitSymbolicHead(worktreePath, options)) !==
        `refs/heads/${branchName}`
    ) {
      await runGit(
        ['worktree', 'remove', '--force', '--', worktreePath],
        repoPath,
        options,
      );
      throw new Error(`Branch "${branchName}" could not be checked out`);
    }
    return branchName;
  }
  if (
    namespace !== 'local' &&
    (await doesRemoteBranchExist(repoPath, branchName))
  ) {
    await runGit(
      disableGitHooks([
        ...GIT_EXACT_CATALOGUE_REF_ARGS,
        'worktree',
        'add',
        '--track',
        '-b',
        branchName,
        '--',
        worktreePath,
        `refs/remotes/origin/${branchName}`,
      ]),
      repoPath,
      { backgroundPriority: options.backgroundPriority },
    );
    return branchName;
  }
  throw new Error(`Branch "${branchName}" was not found`);
}

/** The path a linked checkout's `.git` file names, as written (absolute, or relative to the checkout). */
async function readGitPointer(checkoutPath: string): Promise<string | null> {
  // Non-blocking open, then read only a regular file through the same handle: a FIFO `.git` must not hang the caller.
  const file = await open(
    join(checkoutPath, '.git'),
    fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
  ).catch(() => null);
  if (!file) return null;
  const pointer = await file
    .stat()
    .then((entry) => (entry.isFile() ? file.readFile('utf8') : null))
    .catch(() => null)
    .finally(() => file.close().catch(() => undefined));
  if (!pointer?.startsWith('gitdir: ')) return null;
  return pointer.slice('gitdir: '.length).replace(/\r?\n$/, '');
}

/**
 * The admin directory a linked checkout's `.git` file names; read directly, since `worktree list` splits on newlines.
 * A relative pointer resolves against `base` (the checkout itself, or where it was before a move Git did not
 * finish) as Git does: from its real path, so `..` is taken physically.
 */
async function worktreeAdminDir(
  checkoutPath: string,
  base = checkoutPath,
): Promise<string | null> {
  const pointer = await readGitPointer(checkoutPath);
  return pointer === null ? null : resolve(await realOrSame(base), pointer);
}

/** `path` with symlinks resolved; for a path that no longer exists, its parent's real path plus its name. */
async function realOrSame(path: string): Promise<string> {
  return realpath(path).catch(async () =>
    join(
      await realpath(dirname(path)).catch(() => resolve(dirname(path))),
      basename(path),
    ),
  );
}

/** Replaces `file` by renaming a fresh sibling over it, so a symlink at `file` is replaced, never followed. */
async function replaceFile(file: string, text: string): Promise<void> {
  const temporary = `${file}.canopy-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporary, text, { flag: 'wx' });
    await rename(temporary, file);
  } catch (error) {
    // A failed write can still leave the temp behind, and in the checkout it would show as untracked.
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Whether `checkoutPath/.git`, resolved against `base`, names the admin entry `admin`. */
async function pointerNamesAdmin(
  checkoutPath: string,
  admin: string,
  base = checkoutPath,
): Promise<boolean> {
  const named = await worktreeAdminDir(checkoutPath, base);
  return (
    named !== null && (await realOrSame(named)) === (await realOrSame(admin))
  );
}

/**
 * Links a moved checkout and its admin entry again when Git stopped before rewriting either side. It writes
 * the two link files itself, in the style the checkout had (`relativeLinks`), because `git worktree repair`
 * also rewrites every other registration of the repository, including another repository's checkout at a
 * stale registration's path.
 */
async function repairWorktreeBacklink(
  repoPath: string,
  admin: string,
  checkoutPath: string,
  relativeLinks: boolean,
): Promise<void> {
  const realAdmin = await realOrSame(admin);
  const dotGit = join(await realOrSame(checkoutPath), '.git');
  const linked = async (): Promise<boolean> => {
    // A relative backlink is relative to the admin entry's real path, as Git reads it.
    const backlink = await readFile(join(realAdmin, 'gitdir'), 'utf8').catch(
      () => null,
    );
    return (
      backlink !== null &&
      (await realOrSame(resolve(realAdmin, backlink.replace(/\r?\n$/, '')))) ===
        (await realOrSame(dotGit)) &&
      (await pointerNamesAdmin(checkoutPath, admin))
    );
  };
  if (await linked()) return;
  // Only an entry of this repository's own `worktrees/` is ever rewritten.
  const commonDir = await runGit(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    repoPath,
    { timeoutMs: WORKTREE_GIT_TIMEOUT_MS },
  ).catch(() => null);
  const ours =
    commonDir !== null &&
    dirname(realAdmin) === (await realOrSame(join(commonDir, 'worktrees')));
  // Git computes relative links between real paths and writes them with forward slashes.
  const written = (from: string, to: string): string =>
    (relativeLinks ? relative(from, to) : to).split(sep).join('/');
  if (ours) {
    await replaceFile(
      dotGit,
      `gitdir: ${written(dirname(dotGit), realAdmin)}\n`,
    )
      .then(() =>
        replaceFile(
          join(realAdmin, 'gitdir'),
          `${written(realAdmin, dotGit)}\n`,
        ),
      )
      .catch(() => undefined);
  }
  if (!(await linked())) {
    // eslint-disable-next-line no-console
    console.warn(
      'A moved worktree and its Git admin entry still do not name each other; `git worktree repair` can fix it.',
      { checkoutPath },
    );
  }
}

async function isMissingPath(path: string): Promise<boolean> {
  return lstat(path).then(
    () => false,
    (error: unknown) => Reflect.get(Object(error), 'code') === 'ENOENT',
  );
}

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
): Promise<void> {
  return withWorktreeRemovalLock(repoPath, (removeLockedWorktree) =>
    removeLockedWorktree(worktreePath),
  );
}

async function removeWorktreeWithoutLock(
  repoPath: string,
  worktreePath: string,
): Promise<void> {
  refuseOptionLikeWorktreePath(worktreePath);
  await terminateProcessesReferencingPath(worktreePath).catch(
    (error: unknown) => {
      // On Linux a process that outlives termination can keep writing into
      // the checkout after Git unlinks it, so that failure stops removal.
      if (
        hostOperatingSystem() === 'linux' &&
        error instanceof WorktreeProcessCleanupError
      ) {
        throw error;
      }
      // Elsewhere process cleanup is best effort. Git removal remains
      // authoritative and must still run when process enumeration is
      // unavailable.
      // eslint-disable-next-line no-console
      console.warn('Failed to clean up processes for removed worktree.', {
        worktreePath,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  const removeCheckout = async (): Promise<void> => {
    await removeWindowsWorktreeReparsePoints(worktreePath);
    // Git resolves a relative path against repoPath, its working directory.
    const checkoutPath = resolve(repoPath, worktreePath);
    const admin = await worktreeAdminDir(checkoutPath);
    await runGit(
      ['worktree', 'remove', '--force', '--', worktreePath],
      repoPath,
      {
        timeoutMs: getWorktreeDeleteTimeoutMs(),
      },
    ).catch(async (error: unknown) => {
      // A Git that removed the checkout during a timeout's helper walk still reports the timeout.
      // Git deletes the checkout, then its admin entry: both gone means it finished.
      const removed =
        Reflect.get(Object(error), 'killed') === true &&
        admin !== null &&
        (await isMissingPath(checkoutPath)) &&
        (await isMissingPath(admin));
      if (!removed) {
        throw error instanceof Error ? error : new Error(String(error));
      }
    });
  };
  if (hostOperatingSystem() !== 'linux') {
    await removeCheckout();
    return;
  }
  // Checks Canopy-owned writers before removal and again after, so a retained
  // directory and a removed-but-still-written one are reported distinctly.
  await withLinuxWorktreeRemovalVerification(worktreePath, removeCheckout);
}

export async function withWorktreeRemovalLock<T>(
  repoPath: string,
  operation: (
    removeLockedWorktree: (worktreePath: string) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const queueKey = resolve(repoPath);
  const previous = worktreeRemovalQueues.get(queueKey) ?? Promise.resolve();
  const removal = previous
    .catch(() => undefined)
    .then(() =>
      operation((worktreePath) =>
        removeWorktreeWithoutLock(repoPath, worktreePath),
      ),
    );
  const settled = removal.then(
    () => undefined,
    () => undefined,
  );
  worktreeRemovalQueues.set(queueKey, settled);

  try {
    return await removal;
  } finally {
    if (worktreeRemovalQueues.get(queueKey) === settled) {
      worktreeRemovalQueues.delete(queueKey);
    }
  }
}

export async function getWorktreeTopLevel(
  worktreePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  return runGit(['rev-parse', '--show-toplevel'], worktreePath, {
    timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
    ...(options.signal && { signal: options.signal }),
  });
}

export async function moveWorktree(
  repoPath: string,
  oldPath: string,
  newPath: string,
): Promise<void> {
  // Git resolves relative paths against repoPath, its working directory; the checks below must too.
  const from = resolve(repoPath, oldPath);
  const to = resolve(repoPath, newPath);
  // The admin entry names this checkout, so a failed move's outcome can be judged without `worktree list`.
  const pointer = await readGitPointer(from);
  const admin =
    pointer === null ? null : resolve(await realOrSame(from), pointer);
  const relativeLinks = pointer !== null && !isAbsolute(pointer);
  // A checkout with its own `.git` directory takes the unregistered rename below; anything else is refused unmoved.
  if (
    admin === null &&
    !(await stat(join(from, '.git')).then(
      (entry) => entry.isDirectory(),
      () => false,
    ))
  ) {
    throw new Error(
      `Cannot move ${oldPath}: its .git pointer could not be read.`,
    );
  }
  // Git moves into an existing directory (as newPath/<name>), never onto it: a checkout found at a
  // destination that existed before Git ran was not put there by this move.
  const destinationExisted = !(await isMissingPath(to));
  try {
    await runGit(['worktree', 'move', '--', oldPath, newPath], repoPath, {
      timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
    });
    return;
  } catch (error) {
    // Git renames the checkout, then rewrites its backlink and `.git` pointer; a timeout's walk or a failed
    // write can end it in between. The rename is atomic: this checkout at newPath, and no longer at oldPath
    // (which something may have recreated since), means it moved. A relative pointer Git has not rewritten
    // yet still resolves from the old location; one naming another entry, or both paths naming it, never counts.
    if (
      admin !== null &&
      !destinationExisted &&
      ((await pointerNamesAdmin(to, admin)) ||
        (await pointerNamesAdmin(to, admin, from))) &&
      !(await pointerNamesAdmin(from, admin))
    ) {
      await repairWorktreeBacklink(repoPath, admin, to, relativeLinks);
      return;
    }
    const gitStillRecognizesOldPath = await isRegisteredWorktreePath(
      repoPath,
      oldPath,
    ).catch(() => true);
    if (gitStillRecognizesOldPath) {
      throw error instanceof Error ? error : new Error(String(error));
    }

    const topLevel = await getWorktreeTopLevel(oldPath).catch(() => null);
    if (!topLevel) {
      throw error instanceof Error ? error : new Error(String(error));
    }

    const realOldPath = await realpath(oldPath).catch(() => null);
    if (!realOldPath) {
      throw error instanceof Error ? error : new Error(String(error));
    }

    const realTopLevel = await realpath(topLevel).catch(() =>
      resolve(topLevel),
    );
    if (realTopLevel !== realOldPath) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    await rename(oldPath, newPath);
  }
}

export async function pruneWorktrees(
  repoPath: string,
  options?: { signal?: AbortSignal },
): Promise<void> {
  await runGit(['worktree', 'prune'], repoPath, {
    timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
    signal: options?.signal,
  });
}

export function bestEffortPruneWorktrees(
  repoPath: string,
  context: string,
): void {
  void pruneWorktrees(repoPath).catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.warn(`[git] pruneWorktrees fallback failed (${context})`, {
      error,
      repoPath,
    });
  });
}

// The `worker.git.branch.delete` policy in process, for the lifecycle
// callers CAN-4098 moves onto the instruction.
export function deleteBranch(
  repoPath: string,
  branchName: string,
): Promise<void> {
  return deleteGitBranch(gitBranchDeletePort(repoPath), branchName, {
    kind: 'merged',
  });
}

export function forceDeleteBranch(
  repoPath: string,
  branchName: string,
): Promise<void> {
  return deleteGitBranch(gitBranchDeletePort(repoPath), branchName, {
    kind: 'force',
  });
}

export function deleteBranchIfMatches(
  repoPath: string,
  branchName: string,
  expectedTip: string,
): Promise<void> {
  return deleteGitBranch(gitBranchDeletePort(repoPath), branchName, {
    kind: 'tip',
    tip: expectedTip,
  });
}

export async function renameBranch(
  worktreePath: string,
  newName: string,
): Promise<void> {
  await runGit(['branch', '-m', '--', newName], worktreePath);
}

export async function getDiffStats(
  worktreePath: string,
  baseBranch?: string,
): Promise<{ insertions: number; deletions: number }> {
  return getDiffStatsAgainst(
    worktreePath,
    await resolveDiffStatsBase(worktreePath, baseBranch),
  );
}

/**
 * The revision diff stats compare the working tree with: with a base branch,
 * the merge base of `origin/<base>` (or the local branch when the remote ref
 * is missing) and HEAD, so the stats cover everything since the branch
 * diverged without upstream changes; otherwise, or without a merge base,
 * `HEAD`.
 */
export async function resolveDiffStatsBase(
  worktreePath: string,
  baseBranch?: string,
): Promise<string> {
  if (!baseBranch) return 'HEAD';
  return (await getMergeBaseForBranch(worktreePath, baseBranch)) ?? 'HEAD';
}

/** `git diff <diffRef> --shortstat`, as diff stats read it. */
export function readDiffShortstat(
  worktreePath: string,
  diffRef: string,
): Promise<string> {
  return runGit(['diff', diffRef, '--shortstat'], worktreePath);
}

/** The insertion and deletion totals of a `--shortstat` line. */
export function parseDiffShortstat(shortstat: string): {
  insertions: number;
  deletions: number;
} {
  const insertionsMatch = shortstat.match(/(\d+)\sinsertions?\(\+\)/);
  const deletionsMatch = shortstat.match(/(\d+)\sdeletions?\(-\)/);
  return {
    insertions: insertionsMatch ? Number.parseInt(insertionsMatch[1], 10) : 0,
    deletions: deletionsMatch ? Number.parseInt(deletionsMatch[1], 10) : 0,
  };
}

/**
 * The `core.quotePath` Git applies to a listing: `true` when unset, Git's
 * default, and `null` when Git refuses the configuration, which fails every
 * listing.
 */
export async function readGitQuotePath(
  worktreePath: string,
): Promise<boolean | null> {
  try {
    return (
      (await runGit(
        ['config', '--type=bool', '--get', 'core.quotePath'],
        worktreePath,
      )) !== 'false'
    );
  } catch (error) {
    // `git config --get` exits 1, and only 1, for an unset key.
    return Reflect.get(Object(error), 'code') === 1 ? true : null;
  }
}

/** {@link getDiffStats} against an already selected revision. */
export async function getDiffStatsAgainst(
  worktreePath: string,
  diffRef: string,
): Promise<{ insertions: number; deletions: number }> {
  const [shortstat, untrackedOutput] = await Promise.all([
    readDiffShortstat(worktreePath, diffRef),
    runGit(['ls-files', '--others', '--exclude-standard'], worktreePath).catch(
      () => '',
    ),
  ]);

  const totals = parseDiffShortstat(shortstat);
  let { insertions } = totals;
  const { deletions } = totals;

  if (untrackedOutput) {
    const files = untrackedOutput
      .split('\n')
      .filter(Boolean)
      .slice(0, MAX_UNTRACKED_FILES);
    const lineCounts = await estimateUntrackedInsertions(worktreePath, files);
    for (const count of lineCounts) {
      insertions += count;
    }
  }

  return { insertions, deletions };
}

export { parseDiffOutput } from './git-diff-parser';
import { decodeGitPath, parseDiffOutput } from './git-diff-parser';

export async function getChangedFilesList(
  worktreePath: string,
): Promise<ChangedFileInfo[]> {
  // `core.quotePath=false` on all four commands for the same reason as
  // `getCommittedFilesList` below: git's default C-quotes and octal-escapes
  // non-ASCII paths, and `ls-files` does it too. The unmerged listing omits
  // `-z` so paths containing backslashes, quotes, or control characters use
  // the same C-quoted fields as `diff`; quoted tabs and newlines stay on one
  // line. The builders decode those fields to actual filename identity.
  //
  // This helper feeds display surfaces — the activity panel and the
  // shared-container share preview — which rendered `"caf\303\251.md"`
  // verbatim. It is *not* the publish path: the manifest's uncommitted half
  // goes through `listWorkingTreeDiffAgainstHead` and `listUntrackedFilesStrict`,
  // which are already `-z` and unaffected (CAN-2551).
  // `diff HEAD` can omit unmerged index paths (merge, rebase, cherry-pick, or
  // revert).
  const [statusOutput, numstatOutput, untrackedOutput, unmergedOutput] =
    await Promise.all([
      runGit(
        [
          '-c',
          'core.quotePath=false',
          'diff',
          'HEAD',
          '--name-status',
          '--find-renames',
          '--find-copies',
        ],
        worktreePath,
      ).catch(() => ''),
      runGit(
        [
          '-c',
          'core.quotePath=false',
          'diff',
          'HEAD',
          '--numstat',
          '--find-renames',
          '--find-copies',
        ],
        worktreePath,
      ).catch(() => ''),
      runGit(
        [
          '-c',
          'core.quotePath=false',
          'ls-files',
          '--others',
          '--exclude-standard',
        ],
        worktreePath,
      ).catch(() => ''),
      runGit(
        ['-c', 'core.quotePath=false', 'ls-files', '--unmerged'],
        worktreePath,
      ).catch(() => ''),
    ]);

  return buildChangedFilesList(worktreePath, {
    statusOutput,
    numstatOutput,
    untrackedOutput,
    unmergedOutput,
  });
}

/** The four outputs `getChangedFilesList` reads, trimmed; `''` on failure. */
export interface ChangedFilesListOutputs {
  readonly statusOutput: string;
  readonly numstatOutput: string;
  readonly untrackedOutput: string;
  readonly unmergedOutput: string;
}

/**
 * The changed-files list of `getChangedFilesList`'s outputs. The
 * `activity:changed-files` projection rebuilds these outputs from the
 * canonical engine's reads (CAN-4103).
 */
export async function buildChangedFilesList(
  worktreePath: string,
  {
    statusOutput,
    numstatOutput,
    untrackedOutput,
    unmergedOutput,
  }: ChangedFilesListOutputs,
  estimate: typeof estimateUntrackedChanges = estimateUntrackedChanges,
): Promise<ChangedFileInfo[]> {
  const changedFiles = parseDiffOutput(statusOutput, numstatOutput);

  const unmergedPaths = new Set<string>();
  for (const entry of unmergedOutput.split('\n').filter(Boolean)) {
    const pathStart = entry.indexOf('\t');
    if (pathStart === -1) continue;
    unmergedPaths.add(decodeGitPath(entry.slice(pathStart + 1)));
  }

  unmergedPaths.forEach((path: string) => {
    const existing = changedFiles.get(path);
    changedFiles.set(
      path,
      existing
        ? { ...existing, status: 'unmerged' }
        : { path, status: 'unmerged', insertions: 0, deletions: 0 },
    );
  });

  const untrackedFiles = untrackedOutput
    .split('\n')
    .filter(Boolean)
    .slice(0, MAX_UNTRACKED_FILES)
    .map(decodeGitPath);
  const untrackedChanges = await estimate(worktreePath, untrackedFiles);

  untrackedFiles.forEach((path, index) => {
    if (changedFiles.has(path)) return;
    const change = untrackedChanges[index];
    changedFiles.set(path, {
      path,
      status: 'untracked',
      insertions: change?.insertions ?? 0,
      deletions: 0,
      ...(change?.binary === true ? { binary: true } : {}),
    });
  });

  return Array.from(changedFiles.values()).sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

/**
 * The paths Changed Files lists, without counting lines or reading untracked
 * files: a remote diff's first gate (CAN-8720). `committed` adds the paths
 * committed since the merge base with that base branch.
 */
export async function listedChangePaths(
  worktreePath: string,
  committed: { baseBranch: string | undefined } | null,
  { workingTree = true }: { workingTree?: boolean } = {},
): Promise<{ paths: Set<string>; deleted: Set<string> }> {
  // Exact paths from NUL-separated, untrimmed records: a name ending in a
  // space, or one Git would quote, is only itself (CAN-8823).
  const records = ([command, ...args]: string[]): Promise<string[]> =>
    runGit([command ?? '', '-z', ...args], worktreePath, {
      preserveWhitespace: true,
    }).then(
      (output) => output.split('\0').filter((record) => record !== ''),
      (): string[] => [],
    );
  // Changed Files drops a whole list once its legacy text, with Git's
  // quoting, passes runGit's limit (legacyOutput): so does the gate (#11786
  // review 3). Each row is a record's fields, quoted from `quoteFrom` on.
  const shown = (rows: string[][], quoteFrom: number): string[][] => {
    const lines = rows.map((row) =>
      row
        .map((field, at) => (at < quoteFrom ? field : quoteGitPath(field)))
        .join('\t'),
    );
    const bytes = lines.reduce(
      (sum, line) => sum + Buffer.byteLength(line) + 1,
      0,
    );
    if (bytes > LEGACY_MAX_OUTPUT_BYTES) return [];
    // It also trims that text, so a whitespace-only row at either end isn't
    // listed or counted (#11786 review 4).
    let start = 0;
    let end = lines.length;
    while (start < end && lines[start]?.trim() === '') start += 1;
    while (end > start && lines[end - 1]?.trim() === '') end -= 1;
    // An edge row the trim only shortens shows another name, or none: it
    // still counts, but its path is never admitted (review 5).
    return rows
      .slice(start, end)
      .map((row, at, kept) =>
        (at === 0 && lines[start] !== lines[start]?.trimStart()) ||
        (at === kept.length - 1 && lines[end - 1] !== lines[end - 1]?.trimEnd())
          ? []
          : row,
      );
  };
  // `--name-status -z`: a status, then its path, or a rename's or copy's
  // prior and new paths. Only the new path is listed: a prior path can name
  // another file on a case-insensitive checkout (#11786 review 1, CAN-8839).
  // Listed deletions, whose file Git says is gone (CAN-8867).
  const deleted = new Set<string>();
  const changed = (fields: string[]): string[] => {
    const rows: string[][] = [];
    for (let index = 0; index < fields.length; ) {
      const size = /^[RC]/.test(fields[index] ?? '') ? 3 : 2;
      const row = fields.slice(index, (index += size));
      if (row.length === size) rows.push(row);
    }
    return shown(rows, 1).map((row) => {
      const path = row[row.length - 1] ?? '';
      if (row[0]?.startsWith('D')) deleted.add(path);
      return path;
    });
  };
  const renames = ['--name-status', '--find-renames', '--find-copies'];
  const [status, untracked, unmerged, mergeBase] = await Promise.all([
    // A committed diff is held to the committed changes alone.
    workingTree ? records(['diff', 'HEAD', ...renames]) : [],
    workingTree ? records(['ls-files', '--others', '--exclude-standard']) : [],
    workingTree ? records(['ls-files', '--unmerged']) : [],
    committed && getMergeBaseForBranch(worktreePath, committed.baseBranch),
  ]);
  const paths = [
    ...changed(status),
    // Changed Files lists only the first untracked files (#11786 review 1).
    ...shown(
      untracked.map((path) => [path]),
      0,
    )
      .slice(0, MAX_UNTRACKED_FILES)
      .map(([path]) => path ?? ''),
    // `<mode> <object> <stage>\t<path>`
    ...shown(
      unmerged.map((record) => [
        record.slice(0, record.indexOf('\t')),
        record.slice(record.indexOf('\t') + 1),
      ]),
      1,
    ).map(([, path]) => path ?? ''),
  ];
  // A path is a deletion only when no current row lists it as there: a file
  // deleted on the branch and added back keeps its working-tree side (#11821
  // review 1).
  const present = new Set(paths.filter((path) => !deleted.has(path)));
  if (mergeBase)
    paths.push(
      ...changed(
        await records([
          'diff',
          ...renames,
          '--end-of-options',
          `${mergeBase}..HEAD`,
        ]),
      ),
    );
  // A name holding U+FFFD may be another, undecodable name: never listed.
  return {
    paths: new Set(
      paths.filter((path) => path !== '' && !path.includes('\uFFFD')),
    ),
    deleted: new Set([...deleted].filter((path) => !present.has(path))),
  };
}

/**
 * Whether every name on `filePath` is on disk exactly as spelled, with no
 * case or normalization folding, and names the pinned entry (CAN-8867).
 */
export async function namedExactlyOnDisk(
  repoPath: string,
  filePath: string,
  pin: { dev: number; ino: number },
): Promise<boolean> {
  let dir = repoPath;
  for (const name of filePath.split('/')) {
    if (!(await readdir(dir)).includes(name)) return false;
    dir = join(dir, name);
  }
  // The exact name must still be the pinned file, not one swapped in for the
  // check (#11821 review 2).
  const entry = await lstat(dir);
  return entry.dev === pin.dev && entry.ino === pin.ino;
}

export async function getCommittedFilesList(
  worktreePath: string,
  baseBranch?: string,
): Promise<ChangedFileInfo[]> {
  const mergeBase = await getMergeBaseForBranch(worktreePath, baseBranch);
  if (!mergeBase) {
    return [];
  }
  return getCommittedFilesBetween(worktreePath, mergeBase, 'HEAD');
}

export async function getCommittedFilesBetween(
  worktreePath: string,
  fromSha: string,
  toSha: string,
): Promise<ChangedFileInfo[]> {
  // `core.quotePath=false` keeps non-ASCII paths as raw UTF-8. Git's default
  // renders them C-quoted and octal-escaped (`"caf\303\251.md"`): before
  // CAN-2551, the activity panel showed the escaped form, and
  // shared-container publishing rejected the quotes outright and dropped every
  // accented, CJK, or emoji-named committed file from the manifest with no
  // disclosure. Other C-quoted fields are decoded by the builder (CAN-3224);
  // downstream portability validation remains responsible for publication.
  const [statusOutput, numstatOutput] = await Promise.all([
    runGit(
      [
        '-c',
        'core.quotePath=false',
        'diff',
        '--name-status',
        '--find-renames',
        '--find-copies',
        '--end-of-options',
        `${fromSha}..${toSha}`,
      ],
      worktreePath,
    ).catch(() => ''),
    runGit(
      [
        '-c',
        'core.quotePath=false',
        'diff',
        '--numstat',
        '--find-renames',
        '--find-copies',
        '--end-of-options',
        `${fromSha}..${toSha}`,
      ],
      worktreePath,
    ).catch(() => ''),
  ]);

  return buildCommittedFilesList(statusOutput, numstatOutput);
}

/** The committed-files list of `getCommittedFilesBetween`'s two outputs. */
export function buildCommittedFilesList(
  statusOutput: string,
  numstatOutput: string,
): ChangedFileInfo[] {
  const files = parseDiffOutput(statusOutput, numstatOutput);
  return Array.from(files.values()).sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

/**
 * Host reads for the `worker.git.diff.get` change-set engine, with the
 * environment and executable every desktop Git command uses (D8). Output is
 * untrimmed; the legacy listing's 8 MiB limit is applied when its outputs are
 * rebuilt, so these reads allow more. `signal` kills a running read.
 */
export function gitChangeSetReads(
  repoPath: string,
  signal?: AbortSignal,
): GitChangeSetReader {
  return {
    read: (read) =>
      runGit(gitChangeSetReadArgs(read), repoPath, {
        preserveWhitespace: true,
        maxBuffer: 32 * 1024 * 1024,
        signal,
      }),
    estimateUntracked: (paths) => estimateUntrackedChanges(repoPath, paths),
  };
}

/**
 * Host reads for the review fingerprint (CAN-8939): the argv the daemon runs
 * too, with the same 8 MiB limit. A read Git refuses answers null, as Electron
 * main always answered it. With `refuseIncompletePatch`, as core.review.get
 * reads, a patch Git couldn't produce, such as an incomplete fetch of a
 * partial clone's objects, is refused instead; a patch over the limit still
 * answers null.
 */
export function gitReviewFingerprintReads({
  refuseIncompletePatch = false,
}: { refuseIncompletePatch?: boolean } = {}): ReviewFingerprintReader {
  return {
    run: async (read, repoPath) => {
      try {
        return await runGit(gitReviewFingerprintReadArgs(read), repoPath, {
          preserveWhitespace: true,
          maxBuffer: REVIEW_PATCH_MAX_BYTES,
        });
      } catch (error) {
        const overLimit =
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        if (!refuseIncompletePatch || read.kind !== 'review-patch' || overLimit)
          return null;
        throw new ReviewFingerprintUnavailableError(error);
      }
    },
    defaultBranch: (repoPath) =>
      getRemoteDefaultBranch(repoPath).catch(() => null),
  };
}

export async function initGitRepo(dir: string): Promise<void> {
  await runGit(['init'], dir);
}

export async function initLocalRepo(
  dir: string,
  name: string,
  manifest: Parameters<typeof writeCanopyJson>[1] = { version: 1 },
): Promise<void> {
  await initGitRepo(dir);
  await writeFile(join(dir, 'README.md'), `# ${name}\n`, 'utf-8');
  await writeFile(
    join(dir, '.gitignore'),
    `# ${BRAND.displayName} multi-repo child repositories\nrepos/\n`,
    'utf-8',
  );
  await writeCanopyJson(dir, manifest);
  await runGit(
    ['add', 'README.md', '.gitignore', basename(getCanopyJsonPath(dir))],
    dir,
  );
  await commitWithLocalIdentity(dir, 'Initial commit');
}

export async function commitWithLocalIdentity(
  repoPath: string,
  message: string,
): Promise<string> {
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('Commit message must not be empty');
  }
  await runGit(
    [
      '-c',
      `user.name=${BRAND.displayName}`,
      '-c',
      `user.email=${BRAND.internalName}@local.invalid`,
      'commit',
      '-m',
      trimmed,
    ],
    repoPath,
  );
  return runGit(['rev-parse', 'HEAD'], repoPath);
}

export async function getRemoteUrl(
  repoPath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const read = async (): Promise<string | null> => {
    try {
      return await runGit(['remote', 'get-url', 'origin'], repoPath, {
        signal,
      });
    } catch {
      return null;
    }
  };
  return signal ? read() : observeGitOriginUrl(repoPath, read);
}

/**
 * Returns the configured origin URL while distinguishing an absent origin
 * from an operational Git failure. Use this when `null` changes control flow
 * rather than serving as best-effort display data.
 */
export async function getRemoteUrlStrict(
  repoPath: string,
): Promise<string | null> {
  try {
    return await runGit(['remote', 'get-url', 'origin'], repoPath);
  } catch (error) {
    // Git remote get-url exits 2 for an unknown remote. Spawn, signal and
    // other Git failures do not establish that origin is absent.
    if (getErrorExitCode(error) !== 2) throw error;
    const remotes = (await runGit(['remote'], repoPath))
      .split('\n')
      .map((remote) => remote.trim());
    if (!remotes.includes('origin')) {
      return null;
    }
    throw error;
  }
}

/**
 * Returns the URL `git push origin` would actually write to.
 *
 * `remote.origin.pushurl` may differ from the fetch URL, so a repository can
 * fetch from GitHub while pushing somewhere else entirely. Any check that
 * gates a push on "is this a GitHub remote?" must ask this, not
 * {@link getRemoteUrlStrict} — otherwise it validates one host and mutates
 * another. When no `pushurl` is configured Git falls back to the fetch URL,
 * so this returns the same value in the common case.
 *
 * Like {@link getRemoteUrlStrict}, an absent origin answers `null` while an
 * operational failure throws, so callers can tell "no remote" from "could not
 * look it up".
 */
export async function getPushRemoteUrlStrict(
  repoPath: string,
): Promise<string | null> {
  try {
    return await runGit(['remote', 'get-url', '--push', 'origin'], repoPath);
  } catch (error) {
    const remotes = (await runGit(['remote'], repoPath))
      .split('\n')
      .map((remote) => remote.trim());
    if (!remotes.includes('origin')) {
      return null;
    }
    throw error;
  }
}

export async function getLocalDefaultBranch(
  repoPath: string,
  excludeBranch?: string,
): Promise<string | null> {
  const repoRoot = await getRepoRootFromWorktree(repoPath);
  const currentRootBranch = await getCurrentBranch(repoRoot).catch(() => null);
  if (
    currentRootBranch &&
    currentRootBranch !== 'HEAD' &&
    currentRootBranch !== excludeBranch
  ) {
    return currentRootBranch;
  }

  const configuredDefaultBranch = await runGit(
    ['config', '--get', 'init.defaultBranch'],
    repoRoot,
    { preserveWhitespace: true },
  ).then(
    (value) => value.replace(/\r?\n$/, ''),
    () => null,
  );
  if (
    configuredDefaultBranch &&
    configuredDefaultBranch !== excludeBranch &&
    (await doesLocalBranchExist(repoRoot, configuredDefaultBranch))
  ) {
    return configuredDefaultBranch;
  }

  const localCandidates = (await listLocalBranchNames(repoRoot))
    .filter((candidate) => candidate !== excludeBranch)
    .sort((left, right) => {
      const rankDelta =
        getLocalDefaultBranchCandidateRank(left) -
        getLocalDefaultBranchCandidateRank(right);
      if (rankDelta !== 0) {
        return rankDelta;
      }
      return left.localeCompare(right);
    });

  return localCandidates[0] ?? null;
}

function extractGitErrorStderr(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('stderr' in error)) {
    return null;
  }

  const stderr = error.stderr;
  if (typeof stderr !== 'string') {
    return null;
  }

  const trimmed = stderr.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function gitMergeWritePort(
  repoPath: string,
  onFailure?: (error: unknown) => void,
): GitMergeWritePort {
  return {
    currentBranch: () => getCurrentBranch(repoPath),
    repositoryRoot: () => getRepoRootFromWorktree(repoPath),
    localBranchExists: (root, branch) => doesLocalBranchExist(root, branch),
    baseWorktree: (root, branch) =>
      findExistingWorktreePathForBranch(root, branch),
    temporaryWorktree: () =>
      join(tmpdir(), `${BRAND.internalName}-merge-${randomUUID()}`),
    addWorktree: async (root, path, branch) => {
      await runGit(['worktree', 'add', '--', path, branch], root);
    },
    isDirty: async (path) =>
      (
        await runGit(
          ['status', '--porcelain', '--untracked-files=normal'],
          path,
        )
      ).trim().length > 0,
    merge: async (path, source, base) => {
      try {
        // CAN-7169: the core policy validated both names; re-checked here.
        assertGitRefName(source);
        await runGit(['merge', '--no-edit', source], path);
      } catch (error) {
        const failure = new Error(
          extractGitErrorStderr(error) ??
            (error instanceof Error
              ? error.message
              : `Failed to merge "${source}" into "${base}"`),
        );
        onFailure?.(failure);
        throw failure;
      }
    },
    hasUnmergedPaths: (path) => hasUnmergedPaths(path),
    abort: (path) => abortMerge(path),
    head: (path) => runGit(['rev-parse', 'HEAD'], path),
    removeWorktree: async (root, path) => {
      await runGit(['worktree', 'remove', '--force', '--', path], root);
    },
  };
}

export async function mergeBranchIntoLocalBase(
  repoPath: string,
  sourceBranch: string,
  baseBranch: string,
): Promise<string> {
  let failure: unknown;
  const result = await mergeGitBranches(
    gitMergeWritePort(repoPath, (error) => {
      failure = error;
    }),
    sourceBranch,
    baseBranch,
  );
  if (result.outcome === 'conflict') throw failure;
  return result.mergeCommitHash;
}

export async function hasCommitsAhead(
  repoPath: string,
  baseBranch?: string,
): Promise<boolean> {
  try {
    const comparisonBaseRef = await resolveComparisonBaseRef(
      repoPath,
      baseBranch,
    );
    if (!comparisonBaseRef) {
      return false;
    }
    const output = await runGit(
      [
        ...GIT_EXACT_CATALOGUE_REF_ARGS,
        'rev-list',
        `${comparisonBaseRef}..HEAD`,
        '--count',
      ],
      repoPath,
    );
    return Number.parseInt(output, 10) > 0;
  } catch {
    return false;
  }
}

export async function hasCommitsAheadOfUpstream(
  repoPath: string,
): Promise<boolean> {
  try {
    // No fetch: pushes from this checkout already update the remote-tracking
    // ref, and a network round-trip here can only clear rare false positives
    // for an advisory warning while hanging exports offline.
    const output = await runGit(
      ['rev-list', '@{upstream}..HEAD', '--count'],
      repoPath,
    );
    return Number.parseInt(output, 10) > 0;
  } catch {
    // A branch without an upstream has not been pushed in a form another
    // machine can fetch, so preserve the export warning in that case.
    return true;
  }
}

async function getLocalCommitCount(repoPath: string): Promise<number> {
  try {
    const output = await runGit(['rev-list', '--count', 'HEAD'], repoPath);
    return Number.parseInt(output, 10);
  } catch {
    return 0;
  }
}

const MAX_FILE_CONTENT_CHARS = 500_000;
const MAX_FILE_CONTENT_PREFIX_BYTES = (MAX_FILE_CONTENT_CHARS + 1) * 4;

async function getFileAtRef(
  worktreePath: string,
  ref: string,
  filePath: string,
  options?: { disableReplaceObjects?: boolean },
): Promise<string> {
  try {
    return await runGitRaw(
      ['show', '--end-of-options', `${ref}:${filePath}`],
      worktreePath,
      options,
    );
  } catch {
    return '';
  }
}

/**
 * A working-tree file as a diff reads it, never through a symlink: a symlink
 * reads as its target path, as Git stores it, and anything else that isn't a
 * regular file inside the worktree reads as missing (`null`). Remote
 * controllers read these diffs (CAN-8656), so a link in the checkout can't
 * hand them a file elsewhere on this computer, and a named pipe can't block
 * a read.
 *
 * The file opens from its resolved folder with `O_NOFOLLOW` and
 * `O_NONBLOCK`, and is read only if the opened file is the one checked
 * (device and inode) and its folder still resolves to the same place. Node
 * has no `openat`, so a folder swapped for a link after the check and back
 * before the recheck isn't caught. `O_NOFOLLOW` reads as 0 on Windows.
 */
async function readWorkingTreeEntry(
  worktreePath: string,
  filePath: string,
  { maxBytes = Number.POSITIVE_INFINITY, prefixBytes = 0 } = {},
): Promise<{ link: string } | { data: Buffer } | null> {
  const pin = workingTreePin.getStore();
  if (pin === 'absent') return null;
  if (pin && filePath.split(/[\\/]/).some(isGitName)) return null;
  const fullPath = join(worktreePath, filePath);
  const [root, parent] = await Promise.all([
    realpath(worktreePath),
    realpath(dirname(fullPath)),
  ]);
  if (parent !== root && !parent.startsWith(root + sep)) return null;
  const resolved = join(parent, basename(fullPath));
  // A pinned read checks again the folder it opens from (CAN-8720).
  if (pin && (await outsideOrGitMetadata(root, resolved).catch(() => true)))
    return null;
  const entry = await lstat(resolved);
  // The opened file must also be the one a pin names (below, `unchanged`).
  if (pin && (entry.dev !== pin.dev || entry.ino !== pin.ino)) return null;
  // Read only what was checked: the same entry, its folder resolving to the
  // same place.
  const unchanged = async (now: {
    dev: number;
    ino: number;
  }): Promise<boolean> =>
    now.dev === entry.dev &&
    now.ino === entry.ino &&
    (await realpath(dirname(fullPath))) === parent;
  if (entry.isSymbolicLink()) {
    const link = await readlink(resolved);
    return (await unchanged(await lstat(resolved))) ? { link } : null;
  }
  if (!entry.isFile() || entry.size > maxBytes) return null;
  const file = await open(
    resolved,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const opened = await file.stat();
    if (!opened.isFile() || !(await unchanged(opened))) return null;
    if (prefixBytes === 0) return { data: await file.readFile() };
    const prefix = Buffer.alloc(prefixBytes);
    const { bytesRead } = await file.read(prefix, 0, prefixBytes, 0);
    return { data: prefix.subarray(0, bytesRead) };
  } finally {
    await file.close();
  }
}

/** The entry a remote diff may read (`remoteReadPin`), or none at all. */
export type WorkingTreePin = { dev: number; ino: number } | 'absent';
const workingTreePin = new AsyncLocalStorage<WorkingTreePin>();

/** Runs `read` so its working-tree reads open only the pinned entry. */
export function withWorkingTreePin<T>(
  pin: WorkingTreePin,
  read: () => Promise<T>,
): Promise<T> {
  return workingTreePin.run(pin, read);
}

const isGitName = (name: string): boolean => name.toLowerCase() === '.git';
const escapes = (rel: string): boolean =>
  rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
const missingOrNull = (error: unknown): null => {
  const code: unknown =
    typeof error === 'object' && error ? Reflect.get(error, 'code') : '';
  if (code === 'ENOENT' || code === 'ENOTDIR') return null;
  throw error;
};

/**
 * Whether resolved `path` is outside `root` or reaches Git metadata below
 * it: a segment named `.git`, or the same file as its folder's `.git`.
 */
/**
 * Whether `dir` is laid out as a Git folder, whatever its name: a `HEAD`
 * entry plus `objects`, `commondir` or `refs`, each of any type and links
 * not followed. That covers every folder Git itself accepts (review 6).
 */
async function isGitFolder(dir: string): Promise<boolean> {
  const present = await Promise.all(
    ['HEAD', 'objects', 'commondir', 'refs'].map((name) =>
      lstat(join(dir, name)).then(
        () => true,
        () => false,
      ),
    ),
  );
  return present[0] === true && present.slice(1).includes(true);
}

async function outsideOrGitMetadata(
  root: string,
  path: string,
): Promise<boolean> {
  const inside = relative(root, path);
  if (escapes(inside) || (await isGitFolder(root))) return true;
  let dir = root;
  for (const name of inside === '' ? [] : inside.split(sep)) {
    const [here, git] = await Promise.all([
      stat(join(dir, name)),
      stat(join(dir, '.git')).catch(() => null),
    ]);
    if (
      isGitName(name) ||
      (git && here.ino !== 0 && here.ino === git.ino && here.dev === git.dev)
    )
      return true;
    dir = join(dir, name);
    if (await isGitFolder(dir)) return true;
  }
  return false;
}

/**
 * For a remote diff (CAN-8720): 'refused' when the resolved path is outside
 * the repository, reaches Git metadata or can't be checked; else the entry
 * to read, or 'absent' when nothing is there, checking the deepest existing
 * folder and the missing names.
 */
export async function remoteReadPin(
  repoPath: string,
  filePath: string,
): Promise<WorkingTreePin | 'refused'> {
  const names = filePath.split(/[\\/]/);
  const full = join(repoPath, filePath);
  // No name on the typed or the resolved path may be `.git` (review 3).
  if (names.length > 256 || names.some(isGitName)) return 'refused';
  try {
    const entry = await lstat(full).catch(missingOrNull);
    let target = full;
    if (entry === null) {
      if (names.some((name) => name === '' || name === '..')) return 'refused';
      while ((await lstat(target).catch(missingOrNull)) === null) {
        target = dirname(target);
        if (escapes(relative(repoPath, target))) return 'refused';
      }
    }
    const root = await realpath(repoPath);
    if (await outsideOrGitMetadata(root, await realpath(target)))
      return 'refused';
    if (entry === null) return 'absent';
    // The typed path must still name the entry seen before the check.
    const again = await lstat(full);
    return again.dev === entry.dev && again.ino === entry.ino
      ? { dev: entry.dev, ino: entry.ino }
      : 'refused';
  } catch {
    return 'refused';
  }
}

async function getWorkingTreeFile(
  worktreePath: string,
  filePath: string,
): Promise<string> {
  try {
    const entry = await readWorkingTreeEntry(worktreePath, filePath);
    if (!entry) return '';
    return 'link' in entry ? entry.link : entry.data.toString('utf-8');
  } catch {
    return '';
  }
}

function isPreviewableImagePath(filePath: string): boolean {
  return extname(filePath).toLowerCase() in IMAGE_DIFF_MIME_MAP;
}

/**
 * Whether a working-tree image path shows as an image: a symlink named like
 * one diffs as its target path, as Git stores it, not as an empty image. It
 * asks the contained reader, so a path outside the worktree reads as missing
 * whatever is there.
 */
async function isPreviewableWorkingTreeImage(
  worktreePath: string,
  filePath: string,
): Promise<boolean> {
  if (!isPreviewableImagePath(filePath)) return false;
  const entry = await readWorkingTreeEntry(worktreePath, filePath, {
    prefixBytes: 1,
  }).catch(() => null);
  return entry === null || !('link' in entry);
}

function imageDataUrl(filePath: string, data: Buffer): string {
  const extension = extname(filePath).toLowerCase();
  const mime = IMAGE_DIFF_MIME_MAP[extension] ?? 'application/octet-stream';
  return `data:${mime};base64,${data.toString('base64')}`;
}

async function getFileAtRefBuffer(
  worktreePath: string,
  ref: string,
  filePath: string,
  options?: { disableReplaceObjects?: boolean },
): Promise<Buffer | undefined> {
  try {
    const sizeRaw = await runGit(
      ['cat-file', '-s', '--end-of-options', `${ref}:${filePath}`],
      worktreePath,
      options,
    );
    const size = Number.parseInt(sizeRaw, 10);
    if (!Number.isFinite(size) || size > MAX_IMAGE_DIFF_PREVIEW_BYTES) {
      return undefined;
    }
    return await runGitBuffer(
      ['show', '--end-of-options', `${ref}:${filePath}`],
      worktreePath,
      options,
    );
  } catch {
    return undefined;
  }
}

function readGitBlobPrefix(
  worktreePath: string,
  objectSpec: string,
  maximumBytes: number,
): Promise<Buffer> {
  return readGitStdoutPrefix(
    worktreePath,
    ['cat-file', 'blob', '--end-of-options', objectSpec],
    maximumBytes,
  );
}

/**
 * The first `maximumBytes` of `git <args>` stdout in `cwd`; Git is stopped
 * once they are read. Rejects when Git fails before that.
 */
export async function readGitStdoutPrefix(
  cwd: string,
  args: string[],
  maximumBytes: number,
): Promise<Buffer> {
  const launch = prepareBackgroundProcessLaunch(
    await getResolvedGitExecutableForSpawn(),
    args,
    false,
  );
  return new Promise<Buffer>((resolvePrefix, rejectPrefix) => {
    const child = spawn(launch.command, launch.args, {
      cwd,
      env: withGitRequestContextEnv(
        getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
      ),
      windowsHide: hostPlatformOperatingSystem() === 'win32',
    });
    if (launch.lowerPriorityAfterSpawn && typeof child.pid === 'number') {
      lowerSpawnedProcessPriority(child.pid);
    }
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let reachedLimit = false;
    let settled = false;
    let stderr = '';
    child.stdout.on('data', (value: unknown) => {
      if (reachedLimit) return;
      if (!Buffer.isBuffer(value)) {
        child.kill();
        if (!settled) {
          settled = true;
          rejectPrefix(new Error('Git returned invalid output'));
        }
        return;
      }
      const remaining = maximumBytes - bytesRead;
      const selected = value.subarray(0, remaining);
      if (selected.byteLength > 0) {
        chunks.push(Buffer.from(selected));
        bytesRead += selected.byteLength;
      }
      if (bytesRead >= maximumBytes) {
        reachedLimit = true;
        child.kill();
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.once('error', (error) => {
      if (settled || reachedLimit) return;
      settled = true;
      rejectPrefix(error);
    });
    child.once('close', (exitCode) => {
      if (settled) return;
      settled = true;
      if (exitCode === 0 || reachedLimit) {
        resolvePrefix(Buffer.concat(chunks, bytesRead));
        return;
      }
      rejectPrefix(new Error(stderr.trim() || 'Git command failed'));
    });
  });
}

async function getFileAtRefPrefix(
  worktreePath: string,
  ref: string,
  filePath: string,
): Promise<{ data: Buffer; truncated: boolean }> {
  try {
    const objectSpec = `${ref}:${filePath}`;
    const sizeRaw = await runGit(['cat-file', '-s', objectSpec], worktreePath);
    if (!/^\d+$/.test(sizeRaw))
      throw new Error('Git returned invalid blob size');
    const size = BigInt(sizeRaw);
    const prefixSize = Number(
      size > BigInt(MAX_FILE_CONTENT_PREFIX_BYTES)
        ? BigInt(MAX_FILE_CONTENT_PREFIX_BYTES)
        : size,
    );
    if (prefixSize === 0) {
      return { data: Buffer.alloc(0), truncated: false };
    }
    const data =
      size > BigInt(MAX_FILE_CONTENT_PREFIX_BYTES)
        ? await readGitBlobPrefix(worktreePath, objectSpec, prefixSize)
        : await runGitBuffer(
            ['cat-file', 'blob', '--end-of-options', objectSpec],
            worktreePath,
          );
    return {
      data,
      truncated: size > BigInt(data.byteLength),
    };
  } catch {
    return { data: Buffer.alloc(0), truncated: false };
  }
}

async function getWorkingTreeFileBuffer(
  worktreePath: string,
  filePath: string,
): Promise<Buffer | undefined> {
  try {
    const entry = await readWorkingTreeEntry(worktreePath, filePath, {
      maxBytes: MAX_IMAGE_DIFF_PREVIEW_BYTES,
    });
    // A symlink has no image to preview.
    return entry && 'data' in entry ? entry.data : undefined;
  } catch {
    return undefined;
  }
}

async function buildImageDiffContent(
  filePath: string,
  oldData: Promise<Buffer | undefined>,
  newData: Promise<Buffer | undefined>,
): Promise<FileDiffContent> {
  const [oldBuffer, newBuffer] = await Promise.all([oldData, newData]);
  const imagePreview: FileDiffImagePreview = {};
  if (oldBuffer) {
    imagePreview.oldDataUrl = imageDataUrl(filePath, oldBuffer);
  }
  if (newBuffer) {
    imagePreview.newDataUrl = imageDataUrl(filePath, newBuffer);
  }
  const result: FileDiffContent = {
    oldValue: '',
    newValue: '',
    truncated: false,
    binary: true,
  };
  if (imagePreview.oldDataUrl || imagePreview.newDataUrl) {
    result.imagePreview = imagePreview;
  }
  return result;
}

async function buildImageDiffContentWithPaths(
  oldFilePath: string,
  newFilePath: string,
  oldData: Promise<Buffer | undefined>,
  newData: Promise<Buffer | undefined>,
): Promise<FileDiffContent> {
  const [oldBuffer, newBuffer] = await Promise.all([oldData, newData]);
  const imagePreview: FileDiffImagePreview = {};
  if (oldBuffer) {
    imagePreview.oldDataUrl = imageDataUrl(oldFilePath, oldBuffer);
  }
  if (newBuffer) {
    imagePreview.newDataUrl = imageDataUrl(newFilePath, newBuffer);
  }
  return {
    oldValue: '',
    newValue: '',
    truncated: false,
    binary: true,
    ...(imagePreview.oldDataUrl || imagePreview.newDataUrl
      ? { imagePreview }
      : {}),
  };
}

async function isFileBinary(
  worktreePath: string,
  filePath: string,
  oldRef?: string,
  newRef?: string,
  options?: {
    disableReplaceObjects?: boolean;
    disableTextconv?: boolean;
  },
): Promise<boolean> {
  try {
    const diffSafetyArgs = options?.disableTextconv
      ? ['--no-ext-diff', '--no-textconv']
      : [];
    let diffArgs: string[];
    if (oldRef && newRef) {
      diffArgs = [
        'diff',
        '--numstat',
        ...diffSafetyArgs,
        '--end-of-options',
        oldRef,
        newRef,
        '--',
        filePath,
      ];
    } else if (oldRef) {
      diffArgs = [
        'diff',
        '--numstat',
        ...diffSafetyArgs,
        '--end-of-options',
        oldRef,
        '--',
        filePath,
      ];
    } else {
      diffArgs = [
        'diff',
        'HEAD',
        '--numstat',
        ...diffSafetyArgs,
        '--',
        filePath,
      ];
    }
    const numstat = await runGit(diffArgs, worktreePath, options);
    if (numstat.startsWith('-\t-\t')) return true;
  } catch {
    // Ignore — might be untracked
  }

  // Fallback: check file content for null bytes (first 8KB only), through
  // the same reader as the diff: a symlink is its target path, so text.
  try {
    const entry = await readWorkingTreeEntry(worktreePath, filePath, {
      prefixBytes: 8192,
    });
    return entry !== null && 'data' in entry && entry.data.includes(0);
  } catch {
    return false;
  }
}

export interface FileDiffContent {
  oldValue: string;
  newValue: string;
  truncated: boolean;
  binary: boolean;
  imagePreview?: FileDiffImagePreview;
}

function truncateContent(value: string): { value: string; truncated: boolean } {
  if (value.length > MAX_FILE_CONTENT_CHARS) {
    return { value: value.slice(0, MAX_FILE_CONTENT_CHARS), truncated: true };
  }
  return { value, truncated: false };
}

/** Build a bounded read-only diff for authenticated content with no Git base. */
export async function getAddedFileDiff(
  filePath: string,
  data: Buffer,
): Promise<FileDiffContent> {
  if (isPreviewableImagePath(filePath)) {
    return buildImageDiffContent(
      filePath,
      Promise.resolve(undefined),
      Promise.resolve(
        data.length <= MAX_IMAGE_DIFF_PREVIEW_BYTES ? data : undefined,
      ),
    );
  }
  if (data.subarray(0, 8192).includes(0)) {
    return { oldValue: '', newValue: '', truncated: false, binary: true };
  }
  const content = truncateContent(data.toString('utf8'));
  return {
    oldValue: '',
    newValue: content.value,
    truncated: content.truncated,
    binary: false,
  };
}

export async function getFileDiffUncommitted(
  worktreePath: string,
  filePath: string,
  options?: { authenticatedWorkingTreeData: Buffer | null },
): Promise<FileDiffContent> {
  if (options) {
    const newBuffer = options.authenticatedWorkingTreeData;
    if (isPreviewableImagePath(filePath)) {
      return buildImageDiffContent(
        filePath,
        getFileAtRefBuffer(worktreePath, 'HEAD', filePath),
        Promise.resolve(
          newBuffer && newBuffer.length <= MAX_IMAGE_DIFF_PREVIEW_BYTES
            ? newBuffer
            : undefined,
        ),
      );
    }
    const oldPrefix = await getFileAtRefPrefix(worktreePath, 'HEAD', filePath);
    if (
      oldPrefix.data.subarray(0, 8192).includes(0) ||
      newBuffer?.subarray(0, 8192).includes(0)
    ) {
      return { oldValue: '', newValue: '', truncated: false, binary: true };
    }
    const newRaw = newBuffer?.toString('utf8') ?? '';
    const old = truncateContent(oldPrefix.data.toString('utf8'));
    const nw = truncateContent(newRaw);
    return {
      oldValue: old.value,
      newValue: nw.value,
      truncated: oldPrefix.truncated || old.truncated || nw.truncated,
      binary: false,
    };
  }
  if (await isPreviewableWorkingTreeImage(worktreePath, filePath)) {
    return buildImageDiffContent(
      filePath,
      getFileAtRefBuffer(worktreePath, 'HEAD', filePath),
      getWorkingTreeFileBuffer(worktreePath, filePath),
    );
  }
  if (await isFileBinary(worktreePath, filePath, 'HEAD')) {
    return { oldValue: '', newValue: '', truncated: false, binary: true };
  }
  const oldRaw = await getFileAtRef(worktreePath, 'HEAD', filePath);
  const newRaw = await getWorkingTreeFile(worktreePath, filePath);
  const old = truncateContent(oldRaw);
  const nw = truncateContent(newRaw);
  return {
    oldValue: old.value,
    newValue: nw.value,
    truncated: old.truncated || nw.truncated,
    binary: false,
  };
}

/**
 * Diff one path between two explicit commits.
 *
 * Unlike {@link getFileDiffCommitted} this never resolves a branch name, so it
 * works in a bounded shared-container replica where only the two commits
 * themselves were fetched and no local branch ref exists (CAN-2551).
 */
export async function getFileDiffBetweenCommits(
  repoPath: string,
  filePath: string,
  oldCommitSha: string,
  newCommitSha: string,
): Promise<FileDiffContent> {
  if (
    !/^[a-fA-F0-9]{40}$/.test(oldCommitSha) ||
    !/^[a-fA-F0-9]{40}$/.test(newCommitSha)
  ) {
    throw new Error('Full commit SHAs are required to diff between commits');
  }
  // A shared-container replica is another user's repository, so its config must
  // never drive object replacement or a textconv filter — not just on the probe
  // but on every read that produces what the recipient actually sees. The
  // materializer's own git calls set the same flag (CAN-2551).
  const untrustedRepoOptions = { disableReplaceObjects: true } as const;
  if (isPreviewableImagePath(filePath)) {
    return buildImageDiffContent(
      filePath,
      getFileAtRefBuffer(
        repoPath,
        oldCommitSha,
        filePath,
        untrustedRepoOptions,
      ),
      getFileAtRefBuffer(
        repoPath,
        newCommitSha,
        filePath,
        untrustedRepoOptions,
      ),
    );
  }
  if (
    await isFileBinary(repoPath, filePath, oldCommitSha, newCommitSha, {
      disableReplaceObjects: true,
      disableTextconv: true,
    })
  ) {
    return { oldValue: '', newValue: '', truncated: false, binary: true };
  }
  const oldRaw = await getFileAtRef(
    repoPath,
    oldCommitSha,
    filePath,
    untrustedRepoOptions,
  );
  const newRaw = await getFileAtRef(
    repoPath,
    newCommitSha,
    filePath,
    untrustedRepoOptions,
  );
  const old = truncateContent(oldRaw);
  const nw = truncateContent(newRaw);
  return {
    oldValue: old.value,
    newValue: nw.value,
    truncated: old.truncated || nw.truncated,
    binary: false,
  };
}

/** True when `commitSha` is present locally, without contacting the remote. */
export async function hasLocalCommit(
  repoPath: string,
  commitSha: string,
): Promise<boolean> {
  if (!/^[a-fA-F0-9]{40}$/.test(commitSha)) return false;
  try {
    await runGit(
      ['cat-file', '-e', '--end-of-options', `${commitSha}^{commit}`],
      repoPath,
      {
        disableReplaceObjects: true,
      },
    );
    return true;
  } catch {
    return false;
  }
}

export async function getFileDiffCommitted(
  worktreePath: string,
  filePath: string,
  baseBranch?: string,
): Promise<FileDiffContent> {
  const mergeBase = await getMergeBaseForBranch(worktreePath, baseBranch);
  if (!mergeBase)
    return { oldValue: '', newValue: '', truncated: false, binary: false };
  if (isPreviewableImagePath(filePath)) {
    return buildImageDiffContent(
      filePath,
      getFileAtRefBuffer(worktreePath, mergeBase, filePath),
      getFileAtRefBuffer(worktreePath, 'HEAD', filePath),
    );
  }
  if (await isFileBinary(worktreePath, filePath, mergeBase, 'HEAD')) {
    return { oldValue: '', newValue: '', truncated: false, binary: true };
  }
  const oldRaw = await getFileAtRef(worktreePath, mergeBase, filePath);
  const newRaw = await getFileAtRef(worktreePath, 'HEAD', filePath);
  const old = truncateContent(oldRaw);
  const nw = truncateContent(newRaw);
  return {
    oldValue: old.value,
    newValue: nw.value,
    truncated: old.truncated || nw.truncated,
    binary: false,
  };
}

export async function getFileDiffCombined(
  worktreePath: string,
  filePath: string,
  baseBranch?: string,
): Promise<FileDiffContent> {
  const mergeBase = await getMergeBaseForBranch(worktreePath, baseBranch);
  const ref = mergeBase ?? 'HEAD';
  if (await isPreviewableWorkingTreeImage(worktreePath, filePath)) {
    return buildImageDiffContent(
      filePath,
      getFileAtRefBuffer(worktreePath, ref, filePath),
      getWorkingTreeFileBuffer(worktreePath, filePath),
    );
  }
  if (await isFileBinary(worktreePath, filePath, ref)) {
    return { oldValue: '', newValue: '', truncated: false, binary: true };
  }
  const oldRaw = await getFileAtRef(worktreePath, ref, filePath);
  const newRaw = await getWorkingTreeFile(worktreePath, filePath);
  const old = truncateContent(oldRaw);
  const nw = truncateContent(newRaw);
  return {
    oldValue: old.value,
    newValue: nw.value,
    truncated: old.truncated || nw.truncated,
    binary: false,
  };
}

export async function getFileDiffBetweenTrees(
  repoPath: string,
  filePath: string,
  startTree: string,
  endTree: string,
  options?: { disableReplaceObjects?: boolean },
): Promise<FileDiffContent> {
  return getFileDiffBetweenTreesWithPaths(
    repoPath,
    filePath,
    filePath,
    startTree,
    endTree,
    options,
  );
}

/**
 * Trusted tree-to-tree reader for rename/copy records. Callers must derive the
 * old path from Git's immutable changed-file set rather than renderer input.
 */
export async function getFileDiffBetweenTreesWithPaths(
  repoPath: string,
  oldFilePath: string,
  newFilePath: string,
  startTree: string,
  endTree: string,
  options?: {
    disableReplaceObjects?: boolean;
    disableTextconv?: boolean;
  },
): Promise<FileDiffContent> {
  if (
    isPreviewableImagePath(oldFilePath) ||
    isPreviewableImagePath(newFilePath)
  ) {
    return buildImageDiffContentWithPaths(
      oldFilePath,
      newFilePath,
      getFileAtRefBuffer(repoPath, startTree, oldFilePath, options),
      getFileAtRefBuffer(repoPath, endTree, newFilePath, options),
    );
  }
  if (
    oldFilePath === newFilePath &&
    (await isFileBinary(repoPath, newFilePath, startTree, endTree, options))
  ) {
    return { oldValue: '', newValue: '', truncated: false, binary: true };
  }
  const numstat =
    oldFilePath === newFilePath
      ? ''
      : await runGit(
          [
            'diff',
            '--numstat',
            '--no-ext-diff',
            ...(options?.disableTextconv ? ['--no-textconv'] : []),
            '--end-of-options',
            startTree,
            endTree,
            '--',
            oldFilePath,
            newFilePath,
          ],
          repoPath,
          options,
        ).catch(() => '');
  if (
    oldFilePath !== newFilePath &&
    numstat.split('\n').some((line) => line.startsWith('-\t-\t'))
  ) {
    return { oldValue: '', newValue: '', truncated: false, binary: true };
  }
  const oldRaw = await getFileAtRef(repoPath, startTree, oldFilePath, options);
  const newRaw = await getFileAtRef(repoPath, endTree, newFilePath, options);
  const old = truncateContent(oldRaw);
  const nw = truncateContent(newRaw);
  return {
    oldValue: old.value,
    newValue: nw.value,
    truncated: old.truncated || nw.truncated,
    binary: false,
  };
}

export async function addRemoteAndSync(
  repoPath: string,
  remoteUrl: string,
): Promise<void> {
  await runGit(['remote', 'add', '--', 'origin', remoteUrl], repoPath);

  try {
    await runGit(['fetch', 'origin'], repoPath);

    // CAN-7169: the remote names its default branch. The reader returns only
    // a valid name (an invalid one counts as no default), and it reaches Git
    // only as a refspec.
    const [defaultBranch, currentBranch, commitCount] = await Promise.all([
      getRemoteDefaultBranch(repoPath),
      getCurrentBranch(repoPath),
      getLocalCommitCount(repoPath),
    ]);

    if (defaultBranch) {
      // Only use -X theirs for fresh repos (single initial commit) to avoid
      // silently overwriting user content in repos with real work.
      const mergeStrategy =
        commitCount <= 1 ? ['-X', 'theirs'] : ['-X', 'ours'];

      await runGit(
        [
          'pull',
          '--no-rebase',
          '--no-edit',
          ...mergeStrategy,
          '--allow-unrelated-histories',
          'origin',
          originBranchRefspec(defaultBranch),
        ],
        repoPath,
      );

      // Best-effort push — may fail due to branch protection rules
      const pushTarget =
        currentBranch === defaultBranch ? 'HEAD' : `HEAD:${defaultBranch}`;
      try {
        await runGit(['push', '-u', 'origin', pushTarget], repoPath);
      } catch {
        // Push rejected (e.g. protected branch) — link is still valid
      }
      return;
    }

    // Best-effort push for repos with no detected default branch
    try {
      await runGit(['push', '-u', 'origin', 'HEAD'], repoPath);
    } catch {
      // Push rejected — link is still valid
    }
  } catch (cause) {
    await abortMerge(repoPath);
    await removeOriginRemote(repoPath);
    const detail = cause instanceof Error ? cause.message : 'Unknown git error';
    throw new Error(`Failed to link remote: ${detail}`);
  }
}

/**
 * Create a commit, allowing an empty tree (no staged changes). Used by the
 * split-PR carve engine, which sometimes needs a commit boundary even when a
 * carved slice has no file changes of its own.
 */
export async function commitAllowEmpty(
  worktreePath: string,
  message: string,
): Promise<void> {
  await runGit(['commit', '--allow-empty', '-m', message], worktreePath);
}

/**
 * Apply a patch to both the index and working tree via stdin.
 * `unidiffZero` maps to `--unidiff-zero`, used for zero-context patches.
 */
export async function applyIndexPatch(
  worktreePath: string,
  patchText: string,
  options: { unidiffZero: boolean },
): Promise<void> {
  const args = ['apply', '--index'];
  if (options.unidiffZero) {
    args.push('--unidiff-zero');
  }
  await runGit(args, worktreePath, { stdin: patchText });
}

/**
 * Apply a patch to the working tree with Git's three-way merge fallback.
 */
export async function applyPatch3Way(
  worktreePath: string,
  patchText: string,
): Promise<{ appliedWithConflicts: boolean }> {
  if (patchText.length === 0) {
    return { appliedWithConflicts: false };
  }
  try {
    await runGit(['apply', '--3way', '--whitespace=nowarn'], worktreePath, {
      stdin: patchText,
    });
    return { appliedWithConflicts: false };
  } catch (error) {
    // `git apply --3way` exits 1 after WRITING conflict markers when the
    // three-way merge conflicts ("Applied patch to '<file>' with conflicts.").
    // That outcome is a partial success, not a no-op — callers must tell the
    // user to resolve markers rather than claim nothing was applied.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('with conflicts')) {
      return { appliedWithConflicts: true };
    }
    throw error;
  }
}

/**
 * Uncommitted tracked changes (worktree + index vs HEAD) as a `--binary`
 * patch that `git apply` can re-apply losslessly, including modified binary
 * files. Unlike {@link getCombinedDiffText} this THROWS on failure: it backs
 * session export, where silently returning '' would drop the user's changes
 * from the bundle without any warning.
 */
export async function getUncommittedBinaryDiffText(
  repoPath: string,
): Promise<string> {
  const { stdout } = await execFileAsync(
    await getResolvedGitExecutableForSpawn(),
    ['diff', '--binary', 'HEAD'],
    {
      cwd: repoPath,
      // Binary patches inflate quickly; keep headroom well above the default
      // runner's 8MB so a large asset edit fails the export loudly, not often.
      maxBuffer: 1024 * 1024 * 128,
      windowsHide: process.platform === 'win32',
    },
  );
  return stdout;
}

/**
 * Restore specific paths in the working tree and index to their state at
 * `ref`.
 */
export async function checkoutPathsFromRef(
  worktreePath: string,
  ref: string,
  paths: string[],
): Promise<void> {
  if (paths.length === 0) {
    return;
  }
  await runGit(
    ['checkout', revisionArgument(ref), '--', ...paths],
    worktreePath,
  );
}

/**
 * Remove paths from the working tree and index.
 */
export async function removePaths(
  worktreePath: string,
  paths: string[],
): Promise<void> {
  if (paths.length === 0) {
    return;
  }
  await runGit(['rm', '-f', '--', ...paths], worktreePath);
}

/**
 * Merge `branch` into the current branch with `--no-ff`, always creating a
 * merge commit even when a fast-forward would be possible.
 */
export async function mergeBranch(
  worktreePath: string,
  branch: string,
  message: string,
): Promise<void> {
  await runGit(
    ['merge', '--no-ff', '-m', message, '--end-of-options', branch],
    worktreePath,
  );
}

/**
 * Delete a local branch. `force` maps to `-D` instead of `-d`.
 */
export async function deleteLocalBranch(
  repoPath: string,
  branch: string,
  force: boolean,
): Promise<void> {
  await runGit(['branch', force ? '-D' : '-d', '--', branch], repoPath);
}

/**
 * Resolve the tree SHA that `ref` points to.
 */
export async function getTreeSha(
  repoPath: string,
  ref: string,
): Promise<string> {
  return runGit(
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{tree}`],
    repoPath,
  );
}

/**
 * Return whether `ancestor` is an ancestor of `descendant`.
 *
 * `git merge-base --is-ancestor` exits 1 when `ancestor` is not an ancestor
 * of `descendant`, which this treats as a normal `false` result. Any other
 * failure (e.g. exit code 128 for a bad/unknown revision) is rethrown so
 * callers gating mutating operations on this don't silently treat a typo'd
 * SHA or missing ref as a negative answer.
 */
export async function isAncestor(
  repoPath: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    await runGit(
      ['merge-base', '--is-ancestor', '--end-of-options', ancestor, descendant],
      repoPath,
    );
    return true;
  } catch (error) {
    if (getErrorExitCode(error) === 1) {
      return false;
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/** Read one full ref without Git's revision or short-name fallback. */
export async function resolveExactRefSha(
  repoPath: string,
  ref: string,
): Promise<string> {
  return runGit(['show-ref', '--verify', '--hash', '--', ref], repoPath);
}

/**
 * Resolve `ref` to a full commit SHA.
 */
export async function resolveRefSha(
  repoPath: string,
  ref: string,
): Promise<string> {
  return runGit(['rev-parse', '--verify', '--end-of-options', ref], repoPath);
}

/**
 * Keep an unambiguous full ref as a start point so Git applies its normal
 * upstream policy. If the name is shadowed, use the exact ref's object ID.
 */
export async function resolveExactRefStartPoint(
  repoPath: string,
  ref: string,
): Promise<string> {
  const symbolicName = await runGit(
    [
      '-c',
      'core.warnAmbiguousRefs=true',
      'rev-parse',
      '--symbolic-full-name',
      '--verify',
      '--end-of-options',
      ref,
    ],
    repoPath,
  ).catch(() => undefined);
  if (symbolicName === ref) return ref;
  const tip = await resolveExactRefSha(repoPath, ref);
  return `${tip}^{commit}`;
}

/**
 * Push a local branch to a same-named remote branch on origin. Never force
 * pushes — callers that need to overwrite remote history must handle that
 * explicitly elsewhere.
 */
export async function pushNamedBranch(
  repoPath: string,
  branch: string,
): Promise<void> {
  // CAN-7169: a clone can name a local branch like an option; a refspec
  // under refs/heads/ never parses as one.
  await runGit(
    ['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
    repoPath,
  );
}

/**
 * Push `branch` to a same-named branch on `origin` for the shared-container
 * recovery flow, under the same bounded remote timeout and non-interactive
 * credential policy the readiness probe uses.
 *
 * Deliberately narrow: an argument array (never a shell string), no force
 * option, no refspec rewriting, and no working-tree mutation. It publishes the
 * commit `branch` already points at; it never stages, commits, or checks out.
 * Kept separate from `pushNamedBranch` so the PR-splitter's interactive,
 * unbounded push behavior is unchanged.
 *
 * Also omits `-u` on purpose. `pushNamedBranch` sets upstream because its
 * callers want the branch tracked afterwards; this one is a repair step whose
 * only job is to make the commit reachable on `origin`. The readiness
 * classification never consults `branch.<name>.remote`/`.merge` — it resolves
 * the same-named branch against the live remote — so setting upstream would
 * silently rewrite the user's local Git config (changing what a later `git
 * pull` outside Canopy does) to no benefit here.
 */
export async function pushBranchToOriginNonInteractive(
  repoPath: string,
  branch: string,
): Promise<void> {
  // CAN-7169: a refspec under refs/heads/ never parses as an option.
  await runGit(
    ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
    repoPath,
    {
      timeoutMs: SHARED_CONTAINER_GIT_PUSH_TIMEOUT_MS,
      nonInteractive: true,
    },
  );
}

/** Every configured value of a git config key; empty when it isn't set. */
async function getConfigValues(
  repoPath: string,
  key: string,
): Promise<string[]> {
  try {
    const output = await runGit(['config', '--get-all', '--', key], repoPath);
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  } catch (error) {
    // `git config --get-all` exits 1 when the key isn't set.
    if (getErrorExitCode(error) === 1) return [];
    throw error;
  }
}

/**
 * Every URL a push to origin goes to (CAN-6869): its configured push URLs
 * when any is set, else every one of its URLs, as git pushes to each. The
 * values are as configured, before the user's own url.*.insteadOf rewriting.
 */
export async function getOriginPushUrls(repoPath: string): Promise<string[]> {
  const pushUrls = await getConfigValues(repoPath, 'remote.origin.pushurl');
  return pushUrls.length > 0
    ? pushUrls
    : getConfigValues(repoPath, 'remote.origin.url');
}

/**
 * Hard-reset the working tree and index to `ref`. Used by the carve engine
 * to restore a worktree after a failed carve attempt.
 */
export async function resetHardTo(
  worktreePath: string,
  ref: string,
  options?: {
    signal?: AbortSignal;
    skipLfsSmudge?: boolean;
    timeoutMs?: number;
  },
): Promise<void> {
  await runGit(['reset', '--hard', revisionArgument(ref)], worktreePath, {
    signal: options?.signal,
    skipLfsSmudge: options?.skipLfsSmudge,
    timeoutMs: options?.timeoutMs,
  });
}

/**
 * Remove untracked files and directories from the working tree. Used by the
 * carve engine to finish a restore after `resetHardTo`: a hard reset reverts
 * tracked changes but leaves behind files the carve materialized via
 * `checkoutPathsFromRef` that did not exist at the restore ref. Ignored files
 * (gitignored build artifacts) are intentionally left alone.
 */
export async function cleanUntrackedFiles(
  worktreePath: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  await runGit(['clean', '-fd'], worktreePath, options);
}

/**
 * Return the short name of the branch currently checked out in `worktreePath`,
 * or null when HEAD is detached. Used by the split-PR orchestrator to resolve
 * the original PR's head branch for a fresh (non-resume) run.
 */
export async function getCheckedOutBranch(
  worktreePath: string,
): Promise<string | null> {
  const name = await getCurrentBranch(worktreePath).catch(() => 'HEAD');
  return name === 'HEAD' ? null : name;
}

/**
 * Create a branch pointing at `startPoint` WITHOUT switching the repo's
 * checkout. Uses `git branch <name> <startPoint>` plumbing so the user's
 * working tree is never mutated. Used by the split-PR orchestrator to create
 * the integration branch and reconstruct-tip scaffolding off the original
 * worktree path without disturbing what it has checked out.
 */
export async function createBranchAt(
  repoPath: string,
  branch: string,
  startPoint: string,
): Promise<void> {
  await runGit(['branch', '--end-of-options', branch, startPoint], repoPath);
}

/**
 * Create `branch` pointing at a fresh empty commit on top of `startPoint`,
 * WITHOUT switching the repo's checkout. Uses `git commit-tree` plumbing to
 * mint a commit that reuses `startPoint`'s tree with `startPoint` as its single
 * parent, then points `branch` at it via `git branch`. This is the no-checkout
 * equivalent of `git commit --allow-empty` and is used to seed the split-PR
 * integration branch with its initialization commit so Octokit's `pulls.create`
 * has a real head commit while the file diff stays empty.
 */
export async function createBranchWithEmptyCommit(
  repoPath: string,
  branch: string,
  startPoint: string,
  message: string,
): Promise<string> {
  const startTree = await runGit(
    ['rev-parse', '--verify', '--end-of-options', `${startPoint}^{tree}`],
    repoPath,
  );
  const commitSha = await runGit(
    ['commit-tree', startTree, '-p', startPoint, '-m', message],
    repoPath,
  );
  await runGit(['branch', '--end-of-options', branch, commitSha], repoPath);
  return commitSha;
}

/**
 * Add a temporary detached worktree at `worktreePath` checked out at `ref`,
 * WITHOUT switching the primary repo's checkout. Callers MUST remove it via
 * `removeGitWorktree` in a finally block. Used by the split-PR reconstruct-tip
 * check so leaf-branch merges happen in a throwaway worktree rather than the
 * user's checkout.
 */
export async function addDetachedWorktree(
  repoPath: string,
  worktreePath: string,
  ref: string,
  options?: { signal?: AbortSignal },
): Promise<void> {
  await runGit(
    disableGitHooks(['worktree', 'add', '--detach', '--', worktreePath, ref]),
    repoPath,
    { signal: options?.signal },
  );
}

/**
 * Remove a worktree previously added via `addDetachedWorktree`. Forced so a
 * dirty temp worktree (e.g. a merge left mid-flight) is still cleaned up.
 */
export async function removeGitWorktree(
  repoPath: string,
  worktreePath: string,
): Promise<void> {
  await runGit(['worktree', 'remove', '--force', '--', worktreePath], repoPath);
}

/** Parse one CR/LF-delimited git progress line. */
export function parseCloneProgress(line: string): number | null {
  const match = /(?:Receiving objects|Resolving deltas):\s+(\d{1,3})%/.exec(
    line,
  );
  if (!match) return null;
  const percent = Number(match[1]);
  return percent <= 100 ? percent : null;
}

export class GitCloneError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

/** Asynchronous clone with bounded stderr and cancellation of credential-helper children. */
export async function cloneRepoWithProgress(
  url: string,
  destination: string,
  options: {
    nonInteractive: true;
    signal?: AbortSignal;
    timeoutMs?: number;
    onProgress: (percent: number) => void;
  },
): Promise<void> {
  const executable = await getResolvedGitExecutableForSpawn();
  const deadline = Date.now() + (options.timeoutMs ?? 15 * 60 * 1000);
  if (options.signal?.aborted) throw new GitCloneError('Clone cancelled', '');
  await cloneThenCheckOut(destination, {
    signal: options.signal,
    clone: () =>
      new Promise<void>((resolvePromise, reject) => {
        const child = spawn(
          executable,
          [
            '-c',
            `core.hooksPath=${devNull}`,
            'clone',
            // Checkout is the first moment repository-controlled content gets a
            // say, and a committed `.gitattributes` can name any filter driver the
            // user happens to have configured globally — not just LFS. So nothing
            // is checked out here at all; `checkoutClonedWorktree` populates the
            // tree afterwards with filters disabled wholesale.
            '--no-checkout',
            '--progress',
            '--',
            url,
            destination,
          ],
          {
            detached: process.platform !== 'win32',
            windowsHide: true,
            env: {
              ...getEnhancedEnv({
                includeCanopySecrets: false,
                environment: false,
              }),
              GIT_TERMINAL_PROMPT: '0',
              GCM_INTERACTIVE: 'never',
              GIT_LFS_SKIP_SMUDGE: '1',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          },
        );
        let tail = Buffer.alloc(0);
        let pending = '';
        let stopped = false;
        let lastPercent: number | null = null;
        const stop = (): void => {
          if (stopped) return;
          stopped = true;
          if (child.pid === undefined) return;
          const exited = child.exitCode !== null || child.signalCode !== null;
          // Git already exited: stop waiting for a stderr a helper still holds.
          if (exited) child.stderr.destroy();
          if (process.platform === 'win32') {
            // taskkill names Git's PID, which may belong to another process
            // once Git's exit was seen.
            if (exited) return;
            const taskkill = systemTaskkill();
            if (!taskkill) child.kill('SIGKILL');
            else
              // shortcut: taskkill resolves the PID after Git's liveness check, so a Git that exits in between and a new process given its PID would have that tree ended; assign Git to a Job Object at launch (Windows-lane follow-up).
              execFile(
                taskkill,
                ['/PID', String(child.pid), '/T', '/F'],
                { windowsHide: true },
                (): void => {},
              );
          } else {
            // The group is signalled even after Git exited, as in
            // cloneRepoWithLiveProgress (same shortcut).
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              /* Already exited. */
            }
          }
        };
        const timer = setTimeout(stop, options.timeoutMs ?? 15 * 60 * 1000);
        options.signal?.addEventListener('abort', stop, { once: true });
        if (options.signal?.aborted) stop();
        const clean = (): void => {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', stop);
        };
        child.stderr.on('data', (chunk: Buffer): void => {
          tail = Buffer.concat([tail, chunk]).subarray(-8192);
          pending += chunk.toString('utf8');
          const lines = pending.split(/[\r\n]/);
          pending = (lines.pop() ?? '').slice(-8192);
          for (const line of lines) {
            const percent = parseCloneProgress(line);
            if (percent !== null && percent !== lastPercent) {
              lastPercent = percent;
              options.onProgress(percent);
            }
          }
        });
        child.once('error', (error): void => {
          clean();
          reject(new GitCloneError(error.message, tail.toString('utf8')));
        });
        child.once('close', (code): void => {
          clean();
          if (code === 0 && !stopped) resolvePromise();
          else
            reject(
              new GitCloneError(
                stopped ? 'Clone cancelled or timed out' : 'Clone failed',
                tail.toString('utf8'),
              ),
            );
        });
      }),
    // Populating the tree is part of cloning, not a step a caller can forget:
    // the `--no-checkout` above is only safe because this runs. It shares the
    // caller's deadline rather than starting a second one — the claim lease
    // this budget protects does not restart either.
    checkOut: () =>
      checkoutClonedWorktree(destination, {
        signal: options.signal,
        timeoutMs: Math.max(1, deadline - Date.now()),
      }),
  });
}

/**
 * Populate the working tree of a `--no-checkout` clone without letting the
 * repository choose what runs on this machine.
 *
 * `.git/info/attributes` outranks any `.gitattributes` committed in the tree,
 * so one `* -filter` line unsets the filter attribute for every path. That
 * covers whatever driver the repository names, not a list of the ones we
 * thought of — LFS included — and needs no knowledge of the user's global Git
 * configuration.
 */
async function checkoutClonedWorktree(
  repoPath: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  const attributes = join(repoPath, '.git', 'info', 'attributes');
  // A clone made from a configured `init.templateDir` can arrive with this
  // file already written. It is the user's, not ours, so it is put back
  // exactly as found — byte for byte, since attributes files are not required
  // to be UTF-8 — and the safety rule below is for this checkout only. A file
  // that exists but cannot be read is not something to overwrite and then
  // delete, so the clone stops instead.
  const original = await readFile(attributes).catch((error: unknown): null => {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return null;
    throw new GitCloneError(
      'Could not read the repository attributes file',
      String(error),
    );
  });
  await mkdir(dirname(attributes), { recursive: true });
  await writeFile(attributes, '* -filter -diff -merge -text\n', 'utf8');
  try {
    // A repository with no commits has nothing to populate, and asking for HEAD
    // there exits non-zero rather than returning nothing. `--quiet` makes that
    // exit code the only signal, so the two cases are told apart by asking
    // whether any ref exists at all: no refs means an empty repository, while a
    // HEAD that will not resolve in a repository that has refs is a clone whose
    // remote HEAD points at a deleted or renamed branch — populating nothing
    // there would look like success.
    const head = await runGit(
      ['rev-parse', '--verify', '--quiet', 'HEAD'],
      repoPath,
      { nonInteractive: true, signal: options?.signal },
    ).catch((): string => '');
    if (head === '') {
      const refs = await runGit(['for-each-ref', '--count=1'], repoPath, {
        nonInteractive: true,
        signal: options?.signal,
      }).catch((): string => '');
      if (refs !== '')
        throw new GitCloneError(
          'Clone has no usable default branch',
          `HEAD did not resolve in ${repoPath}`,
        );
      return;
    }
    await runGit(
      // The clone disables hooks for itself; this is a second invocation and
      // needs saying again. A committed `post-checkout` would otherwise run
      // here, which is exactly what checking out untrusted content must not do.
      ['-c', `core.hooksPath=${devNull}`, 'checkout', 'HEAD', '--', '.'],
      repoPath,
      {
        nonInteractive: true,
        skipLfsSmudge: true,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      },
    );
  } finally {
    // The file exists to make *this* checkout safe. Leaving it behind would
    // silently disable LFS, diff and merge drivers, and text normalization for
    // every later operation in the user's own repository.
    if (original === null) await rm(attributes, { force: true });
    else await writeFile(attributes, original);
  }
}
