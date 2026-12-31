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
  writeFile,
} from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { devNull } from 'node:os';
import { tmpdir } from 'node:os';
import { STRICT_REMOTE_CONFIG } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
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
  FileDiffImagePreview,
  ListBranchesResponse,
} from '@canopy/desktop-shared/types';
import {
  addGitWorktree,
  type GitWorktreeAdded,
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
  REVIEW_PATCH_GIT_ALLOW_PROTOCOL,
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
import { renameWithRetry } from './atomic-file';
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
  invalidateGitStatusCache,
  isGitWriteSubcommand,
  runCoalescedGitStatus,
} from './desktop-git-tree-snapshot';

const execFileAsync: typeof execFile.__promisify__ = promisify(execFile);
if (typeof setGitExecutableResolver === 'function') {
  setGitExecutableResolver(getResolvedGitExecutableForSpawn);
}
export const WORKTREE_GIT_TIMEOUT_MS = 30_000;
const GIT_REMOTE_PROBE_TIMEOUT_MS = 10_000;
const CHECK_IGNORE_CHUNK_SIZE = 5_000;
const IGNORED_LISTING_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_DIFF_PREVIEW_BYTES = 5 * 1024 * 1024;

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

function gitCancelledError(signal: AbortSignal): Error {
  const cause: unknown = signal.reason;
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
    cause,
  });
}

function gitTimedOutError(error: unknown): Error {
  return Object.assign(
    error instanceof Error ? error : new Error('Git timed out'),
    { killed: true, signal: 'SIGTERM', code: null },
  );
}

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
  const release = (): void => {
    git?.stdout?.destroy();
    git?.stderr?.destroy();
  };
  const onAbort = (): void => {
    if (ending) {
      if (walked) endGit.abort(signal?.reason);
      return;
    }
    ending = true;
    clearTimeout(timer);
    if (!timedOut) signal?.removeEventListener('abort', onAbort);
    const end = (): void => {
      walked = true;
      if (timedOut && !signal?.aborted) {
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
    try {
      if (taskkill) {
        execFile(
          taskkill,
          ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true, timeout: 5_000 },
          end,
        );
        return;
      }
      const root = pid;
      execFile(
        '/bin/ps',
        ['-A', '-o', PS_COLUMNS],
        { timeout: 5_000 },
        (error, stdout) => {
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
            if (helpers.length > 0)
              setTimeout(() => {
                try {
                  execFile(
                    '/bin/ps',
                    ['-o', PS_COLUMNS, '-p', helpers.join(',')],
                    { timeout: 5_000 },
                    (_error, again) => {
                      const now = psStartTimes(again);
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
      if (Reflect.get(Object(error), 'code') !== 'ESRCH')
        // eslint-disable-next-line no-console
        console.warn('[git] Could not end a cancelled Git helper', { error });
    }
}

function psStartTimes(psOutput: string): Map<number, string> {
  const started = new Map<number, string>();
  for (const line of psOutput.split('\n')) {
    const [pid, , ...lstart] = line.trim().split(/\s+/);
    if (Number(pid) > 0 && lstart.length > 0)
      started.set(Number(pid), lstart.join(' '));
  }
  return started;
}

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

function withoutAskpass(
  drop: boolean | undefined,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (!drop) return env;
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !key.toUpperCase().includes('ASKPASS'),
    ),
  );
}

function withSshAskpassNever(
  never: boolean | undefined,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return never ? { ...env, SSH_ASKPASS_REQUIRE: 'never' } : env;
}

function withAllowedProtocols(
  allowed: string | undefined,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return allowed === undefined ? env : { ...env, GIT_ALLOW_PROTOCOL: allowed };
}

async function runGit(
  args: string[],
  cwd?: string,
  options?: {
    environment?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxBuffer?: number;
    preserveWhitespace?: boolean;
    stdin?: string;
    signal?: AbortSignal;
    backgroundPriority?: boolean;
    disableReplaceObjects?: boolean;
    nonInteractive?: boolean;
    skipLfsSmudge?: boolean;
    beforeLaunch?: AbortSignal;
    untranslated?: boolean;
    dropAskpass?: boolean;
    sshAskpassNever?: boolean;
    allowProtocol?: string;
  },
): Promise<string> {
  await assertWorkingDirectoryAvailable(cwd);
  options?.beforeLaunch?.throwIfAborted();
  const scopedAttributeCheck = assertScopedWorktreeAddAttributes(cwd, args);
  if (scopedAttributeCheck) await scopedAttributeCheck;
  const scoped = scopedWorktreeAddLaunch(cwd, args);
  const environment = (): NodeJS.ProcessEnv =>
    options?.environment ??
    withGitRequestContextEnv(
      getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
    );
  const launchEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
    withAllowedProtocols(
      options?.allowProtocol,
      withSshAskpassNever(
        options?.sshAskpassNever,
        withoutAskpass(options?.dropAskpass, scoped.env(env)),
      ),
    );
  const launch = prepareBackgroundProcessLaunch(
    await getResolvedGitExecutableForSpawn(),
    scoped.args,
    options?.backgroundPriority === true,
  );
  options?.beforeLaunch?.throwIfAborted();
  const invalidateStatusOnWrite =
    cwd !== undefined && isGitWriteSubcommand(args);
  if (invalidateStatusOnWrite) invalidateGitStatusCache(cwd);
  const cancel = gitTreeCancel(options?.signal, options?.timeoutMs);
  if (options?.stdin !== undefined) {
    const stdinInput = options.stdin;
    return new Promise((resolvePromise, reject) => {
      const child = execFile(
        launch.command,
        launch.args,
        {
          cwd,
          env: launchEnv({
            ...environment(),
            ...(options?.disableReplaceObjects
              ? { GIT_NO_REPLACE_OBJECTS: '1' }
              : {}),
            ...(options?.nonInteractive
              ? { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
              : {}),
            ...(options?.skipLfsSmudge ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
            ...(options?.untranslated ? { LC_ALL: 'C' } : {}),
          }),
          maxBuffer: options.maxBuffer ?? 1024 * 1024 * 8,
          signal: cancel.signal,
          windowsHide: process.platform === 'win32',
        },
        (failure, stdout, stderr) => {
          cancel.done();
          if (invalidateStatusOnWrite) invalidateGitStatusCache(cwd);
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
      child.stdin?.on('error', (error) => {
        if (!options.signal?.aborted) reject(error);
      });
      child.stdin?.end(stdinInput);
    });
  }

  const pending = execFileAsync(launch.command, launch.args, {
    cwd,
    env: launchEnv({
      ...environment(),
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
  let stdout: string;
  try {
    ({ stdout } = await settleGit(
      pending,
      cancel,
      options?.signal,
      async (error) =>
        rethrowClassifiedGitError(
          await workingDirectoryLaunchError(error, cwd),
        ),
    ));
  } finally {
    if (invalidateStatusOnWrite) invalidateGitStatusCache(cwd);
  }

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
const fetchOriginCompletedAtMs = new Map<string, number>();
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

const NO_ASKPASS_FETCH_KEY_SUFFIX = '\0no-askpass';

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
  for (const fetchKey of [commonDir, `${commonDir}#prune`].flatMap((key) => [
    key,
    `${key}${NO_ASKPASS_FETCH_KEY_SUFFIX}`,
  ])) {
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
  environment?: NodeJS.ProcessEnv,
): Promise<string> {
  const gitCommonDir = await runGit(
    ['rev-parse', '--git-common-dir'],
    repoPath,
    { signal, environment },
  );
  return resolveGitPath(repoPath, gitCommonDir);
}

export async function getGitCommonDir(
  repoPath: string,
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
): Promise<string> {
  const read = async (): Promise<string> =>
    realpath(await resolveGitCommonDir(repoPath, signal, environment));
  return signal || environment
    ? read()
    : observeGitCommonDirectory(repoPath, read);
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

const ALLOWED_GIT_REMOTE_SCHEMES = ['https', 'http', 'ssh', 'git', 'file'];

function allowedGitRemoteTransport(remote: string): string | null {
  const trimmed = remote.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    return null;
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/.test(trimmed)) {
    return trimmed;
  }
  const scheme = trimmed.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//)?.[1];
  if (scheme) {
    return ALLOWED_GIT_REMOTE_SCHEMES.includes(scheme.toLowerCase())
      ? trimmed
      : null;
  }
  const shorthand = trimmed.match(
    /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:@[^/\s]+)?$/,
  );
  if (shorthand) {
    return `https://github.com/${shorthand[1]}/${shorthand[2]}`;
  }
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
    const output = await runGitRaw(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      repoPath,
    );
    return output.split('\0').filter((line) => line.length > 0);
  } catch {
    return [];
  }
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
  const paired =
    (await resolveExactRefSha(
      repoPath,
      buildTurnDiffPairRefName(projectId, worktreeId, startTree, endTree),
    ).catch(() => '')) === endTree;
  if (!paired || filePath.includes('\uFFFD')) return false;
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
      signal: AbortSignal.timeout(GIT_REMOTE_PROBE_TIMEOUT_MS),
      nonInteractive: true,
    },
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

export async function listIgnoredPathEntries(
  cwd: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const executable = await getResolvedGitExecutableForSpawn();
  signal?.throwIfAborted();
  return new Promise((resolvePromise, reject) => {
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

export async function isGitRepoOrThrow(dir: string): Promise<boolean> {
  try {
    await runGit(['rev-parse', '--git-dir'], dir, { untranslated: true });
    return true;
  } catch (error) {
    if (
      getErrorExitCode(error) === 128 &&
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

export function buildCloneRepoArgs(
  url: string,
  destination: string,
  followRedirects: boolean,
  cloneFlags: readonly string[] = [],
): string[] {
  return [
    ...(followRedirects ? [] : STRICT_REMOTE_CONFIG),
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
    destinationCreatedByRequest?: boolean;
  },
): Promise<void> {
  const strict = options?.followRedirects === false;
  const gitOptions = {
    nonInteractive: options?.nonInteractive === true,
    skipLfsSmudge: strict || options?.skipLfsSmudge === true,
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
    checkOut: () =>
      strict
        ? withoutCheckoutFilters(destination, '* -filter\n', () =>
            checkOutClonedHead(destination, gitOptions, STRICT_REMOTE_CONFIG),
          )
        : checkOutClonedHead(destination, gitOptions),
  });
}

async function checkOutClonedHead(
  destination: string,
  gitOptions: {
    nonInteractive?: boolean;
    skipLfsSmudge?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
  config: readonly string[] = [],
): Promise<void> {
  if (await clonedHeadExists(destination, gitOptions.signal))
    await runGit([...config, 'checkout', '-q', '-f'], destination, gitOptions);
}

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

function quietProbeMiss(error: unknown, signal?: AbortSignal): string {
  signal?.throwIfAborted();
  if (Reflect.get(Object(error), 'code') === 1) return '';
  throw error;
}

async function cloneThenCheckOut(
  destination: string,
  steps: {
    signal?: AbortSignal;
    destinationCreatedByRequest?: boolean;
    clone(): Promise<void>;
    checkOut(): Promise<void>;
  },
): Promise<void> {
  const target = resolve(destination);
  const existedBefore =
    steps.destinationCreatedByRequest !== true &&
    (await lstat(target).then(
      () => true,
      () => false,
    ));
  await steps.clone();
  await refuseInvalidClonedHead(target, existedBefore, steps.signal);
  await steps.checkOut();
}

export class InvalidRemoteHeadCloneError extends Error {
  readonly code = 'invalid-remote-default-branch';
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

function revisionArgument(revision: string): string {
  if (revision.startsWith('-'))
    throw new Error('The revision is not a valid revision.');
  return revision;
}

function assertedRef(name: GitRefName): GitRefName {
  assertGitRefName(name);
  return name;
}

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
            if (exited) {
              child.stderr.destroy();
              return;
            }
            const taskkill = systemTaskkill();
            if (!taskkill) child.kill('SIGKILL');
            else
              execFile(
                taskkill,
                ['/PID', String(child.pid), '/T', '/F'],
                { windowsHide: true },
                (): void => undefined,
              );
            return;
          }
          try {
            process.kill(-child.pid, signal);
          } catch {}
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

export async function fetchRepoRevision(
  url: string,
  destination: string,
  revision: { commitSha?: string; ref?: string },
  options: { followRedirects?: boolean } = {},
): Promise<string> {
  if (
    revision.commitSha !== undefined &&
    !/^[a-fA-F0-9]{40}$/.test(revision.commitSha)
  ) {
    throw new Error('A full commit SHA is required for a pinned fetch');
  }
  const strict = options.followRedirects === false;
  const config = strict ? STRICT_REMOTE_CONFIG : [];
  await runGit(['init', '-q', '--', destination]);
  await runGit(['remote', 'add', '--', 'origin', url], destination);
  await runGit(
    [
      ...config,
      'fetch',
      '--depth=1',
      '--no-tags',
      'origin',
      '--end-of-options',
      revision.commitSha ?? revision.ref ?? 'HEAD',
    ],
    destination,
  );
  const checkOut = async (): Promise<void> => {
    await runGit(
      [...config, 'checkout', '-q', '-f', '--detach', 'FETCH_HEAD'],
      destination,
      { skipLfsSmudge: strict },
    );
  };
  await (strict
    ? withoutCheckoutFilters(destination, '* -filter\n', checkOut)
    : checkOut());
  const head = await runGit(
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    destination,
  );
  if (
    revision.commitSha !== undefined &&
    head.toLowerCase() !== revision.commitSha.toLowerCase()
  ) {
    throw new Error('The fetched commit does not match the pinned commit');
  }
  return head;
}

export async function assertCommitReachable(
  url: string,
  scratch: string,
  commitSha: string,
  tip: string,
  options: { followRedirects?: boolean } = {},
): Promise<void> {
  if (!/^[a-fA-F0-9]{40}$/.test(commitSha)) {
    throw new Error('A full commit SHA is required for a reachability check');
  }
  const config = options.followRedirects === false ? STRICT_REMOTE_CONFIG : [];
  try {
    await runGit(['init', '-q', '--', scratch]);
    await runGit(['remote', 'add', '--', 'origin', url], scratch);
    await runGit(
      [
        ...config,
        'fetch',
        '--filter=tree:0',
        '--no-tags',
        'origin',
        '--end-of-options',
        tip,
      ],
      scratch,
    );
    await runGit(['remote', 'remove', 'origin'], scratch);
    await runGit(
      ['config', '--unset-all', 'extensions.partialclone'],
      scratch,
    ).catch(() => undefined);
    await runGit(
      [
        ...config,
        'merge-base',
        '--is-ancestor',
        '--end-of-options',
        commitSha.toLowerCase(),
        'FETCH_HEAD',
      ],
      scratch,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function fetchOrigin(
  repoPath: string,
  options: Parameters<typeof fetchAvailableOrigin>[1] = {},
): Promise<void> {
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
    reportFailure?: boolean;
    dropAskpass?: boolean;
  } = {},
): Promise<void> {
  const prune = options.prune === true;
  const dropAskpass = options.dropAskpass === true;
  const commonDir = await getGitCommonDir(repoPath).catch(() => repoPath);
  const fetchKey = `${prune ? `${commonDir}#prune` : commonDir}${
    dropAskpass ? NO_ASKPASS_FETCH_KEY_SUFFIX : ''
  }`;
  const originUrl = await resolveFetchOriginUrl(commonDir, repoPath);
  const stateKey = fetchOriginStateKey(fetchKey, originUrl);
  const fetchIdentity: GitFetchFreshnessIdentity | null = originUrl
    ? { commonDir, originUrl, prune }
    : null;
  let freshnessIdentity: GitFetchFreshnessIdentity | null = null;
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
        if (options.reportFailure === true) throw error;
        return;
      }
      if (!dropAskpass)
        await invalidateFetchOriginFreshness(commonDir, originUrl);
      throw error;
    }
    return;
  }

  const args = [
    ...(dropAskpass ? ['-c', 'core.askPass='] : []),
    'fetch',
    ...(prune ? ['--prune'] : []),
    'origin',
  ];
  if (options.signal !== undefined) {
    try {
      await runGit(args, repoPath, {
        signal: options.signal,
        backgroundPriority: options.backgroundPriority,
        nonInteractive: options.nonInteractive,
        timeoutMs: options.timeoutMs,
        dropAskpass,
        sshAskpassNever: dropAskpass,
      });
    } catch (error) {
      if (!dropAskpass)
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
    dropAskpass,
    sshAskpassNever: dropAskpass,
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
  if (options.reportFailure === true) await fetchPromise;
  else await fetchPromise.catch(() => undefined);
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
  assertGitRefName(branchName);
  await runGit(['pull', '--ff-only', 'origin', branchName], repoPath);
}

export async function pullBranchRebase(
  repoPath: string,
  branchName: GitRefName,
): Promise<void> {
  await runGit(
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
    const output = await runGitStatusCoalesced(
      ['status', '--porcelain=v1'],
      repoPath,
      { ttlMs: 0, fresh: true },
    );
    return output
      .split('\n')
      .some((line) => /^(U[UADM]|[ADM]U|DD|AA)/.test(line));
  } catch {
    return false;
  }
}

async function abortMerge(repoPath: string): Promise<void> {
  try {
    await runGit(['merge', '--abort'], repoPath);
  } catch {}
}

async function removeOriginRemote(repoPath: string): Promise<void> {
  try {
    await runGit(['remote', 'remove', 'origin'], repoPath);
  } catch {}
}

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

function hasRefConflict(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  return hasGitBranchRefConflict(gitBranchNameReads(repoPath), branchName);
}

function originTrackingBranchNameReads(repoPath: string): GitBranchNameReads {
  return {
    localBranchExists: (branch) => doesRemoteBranchExist(repoPath, branch),
    listLocalBranchesUnder: (name) =>
      runGit(
        ['for-each-ref', '--format=%(refname)', `refs/remotes/origin/${name}/`],
        repoPath,
      ),
  };
}

export function hasOriginBranchRefConflict(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  return hasGitBranchRefConflict(
    originTrackingBranchNameReads(repoPath),
    branchName,
  );
}

export async function validateBranchName(
  repoPath: string,
  branchName: string,
): Promise<boolean> {
  if (branchName.startsWith('-')) return false;
  try {
    await runGit(['check-ref-format', '--branch', branchName], repoPath);
    return true;
  } catch (error) {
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

export async function checkBranchNameForRename(
  repoPath: string,
  name: string,
): Promise<'invalid-branch-name' | 'branch-unavailable' | null> {
  if (name.startsWith('-') || name === 'HEAD' || name.includes('\0'))
    return 'invalid-branch-name';
  try {
    await runGit(['check-ref-format', `refs/heads/${name}`], repoPath);
  } catch (error) {
    if (getErrorExitCode(error) === 1) return 'invalid-branch-name';
    throw error;
  }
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

function safeBranchName(repoPath: string, branchName: string): Promise<string> {
  return selectAvailableGitBranchName(gitBranchNameReads(repoPath), branchName);
}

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
    branchTip: (branch) =>
      resolveExactRefSha(repoPath, `refs/heads/${branch}`).then(
        (tip): string | undefined => tip.trim(),
        (): undefined => undefined,
      ),
    forceDeleteBranchReporting: (branch, hashLength) =>
      runGit(
        ['-c', `core.abbrev=${hashLength}`, 'branch', '-D', '--', branch],
        repoPath,
        { untranslated: true, preserveWhitespace: true },
      ),
    createBranchAt: async (branch, commit) => {
      await runGit(['branch', '--no-track', '--', branch, commit], repoPath);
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

async function readWorktreeStartCommit(
  repoPath: string,
  startPoint: string | null,
): Promise<string | undefined> {
  const revision = (startPoint ?? 'HEAD').replace(/\^\{commit\}$/, '');
  try {
    const commit = await resolveRefSha(repoPath, `${revision}^{commit}`);
    return GIT_OBJECT_ID_RE.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

export async function createWorktree(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  options: {
    backgroundPriority?: boolean;
    onAdded?: (added: GitWorktreeAdded) => void;
  } = {},
): Promise<string> {
  const added = await addGitWorktree(
    {
      fetch: () =>
        fetchOrigin(repoPath, {
          backgroundPriority: options.backgroundPriority,
        }),
      defaultBranch: () =>
        getRemoteDefaultBranch(repoPath, { preferRemote: true }),
      localBranchExists: (branch) => doesLocalBranchExist(repoPath, branch),
      availableBranchName: (branch) => safeBranchName(repoPath, branch),
      startCommit: (startPoint) =>
        readWorktreeStartCommit(repoPath, startPoint),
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
  options.onAdded?.(added);
  return added.branch;
}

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
    exactBranchName?: boolean;
    forceTracking?: boolean;
    onAdded?: (added: GitWorktreeAdded) => void;
  } = {},
): Promise<string> {
  const resolvedName = options.exactBranchName
    ? branchName
    : await safeBranchName(repoPath, branchName);
  const trackingRef = options.trackingRef;
  const made = (commit: string | undefined): string => {
    options.onAdded?.({
      branch: resolvedName,
      created: true,
      ...(commit !== undefined && { commit }),
    });
    return resolvedName;
  };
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
    const commit = await readWorktreeStartCommit(repoPath, startPoint);
    await add();
    return made(commit);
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
  return made(expectedTip);
}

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
    namespace?: 'local' | 'origin';
    onAdded?: (added: GitWorktreeAdded) => void;
  } = {},
): Promise<string> {
  const { namespace, onAdded, ...gitOptions } = options;
  const report = (
    branch: string,
    created: boolean,
    commit?: string,
  ): string => {
    onAdded?.({ branch, created, ...(commit !== undefined && { commit }) });
    return branch;
  };
  await fetchOrigin(repoPath, {
    backgroundPriority: options.backgroundPriority,
  });
  if (namespace === 'origin') {
    const ref = `refs/remotes/origin/${branchName}`;
    const commit = await readGitCatalogBranch(repoPath, ref);
    if (commit === undefined || !GIT_OBJECT_ID_RE.test(commit))
      throw new Error(`Branch "${branchName}" was not found`);
    if (await doesLocalBranchExist(repoPath, branchName))
      throw new Error(`Branch "${branchName}" exists locally`);
    return report(
      await createWorktreeFromStartPoint(
        repoPath,
        worktreePath,
        branchName,
        `${commit}^{commit}`,
        {
          ...gitOptions,
          trackingRef: ref,
          exactBranchName: true,
          forceTracking: true,
        },
      ),
      true,
      commit,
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
    return report(branchName, false);
  }
  if (
    namespace !== 'local' &&
    (await doesRemoteBranchExist(repoPath, branchName))
  ) {
    const startCommit = await readWorktreeStartCommit(
      repoPath,
      `refs/remotes/origin/${branchName}`,
    );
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
    return report(branchName, true, startCommit);
  }
  throw new Error(`Branch "${branchName}" was not found`);
}

async function readGitPointer(checkoutPath: string): Promise<string | null> {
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

async function worktreeAdminDir(
  checkoutPath: string,
  base = checkoutPath,
): Promise<string | null> {
  const pointer = await readGitPointer(checkoutPath);
  return pointer === null ? null : resolve(await realOrSame(base), pointer);
}

async function realOrSame(path: string): Promise<string> {
  return realpath(path).catch(async () =>
    join(
      await realpath(dirname(path)).catch(() => resolve(dirname(path))),
      basename(path),
    ),
  );
}

async function replaceFile(file: string, text: string): Promise<void> {
  const temporary = `${file}.canopy-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporary, text, { flag: 'wx' });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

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

async function repairWorktreeBacklink(
  repoPath: string,
  admin: string,
  checkoutPath: string,
  relativeLinks: boolean,
): Promise<void> {
  const realAdmin = await realOrSame(admin);
  const dotGit = join(await realOrSame(checkoutPath), '.git');
  const linked = async (): Promise<boolean> => {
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
  const commonDir = await runGit(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    repoPath,
    { timeoutMs: WORKTREE_GIT_TIMEOUT_MS },
  ).catch(() => null);
  const ours =
    commonDir !== null &&
    dirname(realAdmin) === (await realOrSame(join(commonDir, 'worktrees')));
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

export async function isMissingPath(path: string): Promise<boolean> {
  return lstat(path).then(
    () => false,
    (error: unknown) => Reflect.get(Object(error), 'code') === 'ENOENT',
  );
}

export async function isLockedWorktree(checkoutPath: string): Promise<boolean> {
  const admin = await worktreeAdminDir(checkoutPath);
  return admin !== null && !(await isMissingPath(join(admin, 'locked')));
}

export function gitStoppedBeforeRemoval(error: unknown): boolean {
  return getErrorExitCode(error) === 128;
}

export async function relocateWorktree(
  repoPath: string,
  from: string,
  to: string,
  move: () => Promise<void> = () => renameWithRetry(from, to),
): Promise<void> {
  const pointer = await readGitPointer(from);
  const admin = await worktreeAdminDir(from);
  await move();
  if (
    pointer !== null &&
    admin !== null &&
    !(await isMissingPath(join(to, '.git')))
  )
    await repairWorktreeBacklink(repoPath, admin, to, !isAbsolute(pointer));
}

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  beforeRemoval?: () => Promise<void>,
  setAsideAt?: string,
): Promise<void> {
  return withWorktreeRemovalLock(repoPath, () =>
    removeWorktreeWithoutLock(
      repoPath,
      worktreePath,
      beforeRemoval,
      setAsideAt,
    ),
  );
}

async function removeWorktreeWithoutLock(
  repoPath: string,
  worktreePath: string,
  beforeRemoval?: () => Promise<void>,
  setAsideAt?: string,
): Promise<void> {
  refuseOptionLikeWorktreePath(worktreePath);
  await terminateProcessesReferencingPath(worktreePath).catch(
    (error: unknown) => {
      if (
        hostOperatingSystem() === 'linux' &&
        error instanceof WorktreeProcessCleanupError
      ) {
        throw error;
      }
      // eslint-disable-next-line no-console
      console.warn('Failed to clean up processes for removed worktree.', {
        worktreePath,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  const removeCheckout = async (): Promise<void> => {
    await beforeRemoval?.();
    const checkoutPath = resolve(repoPath, worktreePath);
    if (setAsideAt !== undefined) {
      await relocateWorktree(repoPath, checkoutPath, setAsideAt);
      return;
    }
    await removeWindowsWorktreeReparsePoints(worktreePath);
    const admin = await worktreeAdminDir(checkoutPath);
    await runGit(
      ['worktree', 'remove', '--force', '--', worktreePath],
      repoPath,
      {
        timeoutMs: getWorktreeDeleteTimeoutMs(),
      },
    ).catch(async (error: unknown) => {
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

export interface UncommittedPath {
  state: string;
  path: string;
}

export function readCommittedText(
  checkoutPath: string,
  file: string,
): Promise<string> {
  return runGit(['cat-file', '--filters', `HEAD:${file}`], checkoutPath, {
    timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
    preserveWhitespace: true,
  });
}

export async function listUncommittedPaths(
  checkoutPath: string,
  options: {
    exceptFolder?: string;
    withIgnored?: boolean;
    skipSubmodules?: boolean;
  } = {},
): Promise<UncommittedPath[]> {
  const topLevel = await getWorktreeTopLevel(checkoutPath);
  if ((await realpath(topLevel)) !== (await realpath(checkoutPath))) {
    throw new Error(`${checkoutPath} is not a Git checkout of its own.`);
  }
  const status = await runGit(
    [
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=normal',
      `--ignore-submodules=${options.skipSubmodules ? 'all' : 'none'}`,
      ...(options.withIgnored ? ['--ignored=traditional'] : []),
      ...(options.exceptFolder
        ? ['--', '.', `:(exclude)${options.exceptFolder}`]
        : []),
    ],
    checkoutPath,
    { timeoutMs: WORKTREE_GIT_TIMEOUT_MS, preserveWhitespace: true },
  );
  return status
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => ({ state: entry.slice(0, 2), path: entry.slice(3) }));
}

export async function moveWorktree(
  repoPath: string,
  oldPath: string,
  newPath: string,
): Promise<void> {
  const from = resolve(repoPath, oldPath);
  const to = resolve(repoPath, newPath);
  const pointer = await readGitPointer(from);
  const admin =
    pointer === null ? null : resolve(await realOrSame(from), pointer);
  const relativeLinks = pointer !== null && !isAbsolute(pointer);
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
  const destinationExisted = !(await isMissingPath(to));
  try {
    await runGit(['worktree', 'move', '--', oldPath, newPath], repoPath, {
      timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
    });
    return;
  } catch (error) {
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

export async function resolveDiffStatsBase(
  worktreePath: string,
  baseBranch?: string,
): Promise<string> {
  if (!baseBranch) return 'HEAD';
  return (await getMergeBaseForBranch(worktreePath, baseBranch)) ?? 'HEAD';
}

export function readDiffShortstat(
  worktreePath: string,
  diffRef: string,
): Promise<string> {
  return runGit(['diff', diffRef, '--shortstat'], worktreePath);
}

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
    return Reflect.get(Object(error), 'code') === 1 ? true : null;
  }
}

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

export { parseDiffOutput } from '@canopy/core-runtime/node/git/git-diff-parser';
import {
  decodeGitPath,
  parseDiffOutput,
} from '@canopy/core-runtime/node/git/git-diff-parser';

export async function getChangedFilesList(
  worktreePath: string,
): Promise<ChangedFileInfo[]> {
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

export interface ChangedFilesListOutputs {
  readonly statusOutput: string;
  readonly numstatOutput: string;
  readonly untrackedOutput: string;
  readonly unmergedOutput: string;
}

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

export async function listedChangePaths(
  worktreePath: string,
  committed: { baseBranch: string | undefined } | null,
  { workingTree = true }: { workingTree?: boolean } = {},
): Promise<{ paths: Set<string>; deleted: Set<string> }> {
  const records = ([command, ...args]: string[]): Promise<string[]> =>
    runGit([command ?? '', '-z', ...args], worktreePath, {
      preserveWhitespace: true,
    }).then(
      (output) => output.split('\0').filter((record) => record !== ''),
      (): string[] => [],
    );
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
    let start = 0;
    let end = lines.length;
    while (start < end && lines[start]?.trim() === '') start += 1;
    while (end > start && lines[end - 1]?.trim() === '') end -= 1;
    return rows
      .slice(start, end)
      .map((row, at, kept) =>
        (at === 0 && lines[start] !== lines[start]?.trimStart()) ||
        (at === kept.length - 1 && lines[end - 1] !== lines[end - 1]?.trimEnd())
          ? []
          : row,
      );
  };
  const deleted = new Set<string>();
  const changed = (fields: string[]): string[] => {
    const rows: string[][] = [];
    for (let index = 0; index < fields.length;) {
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
    workingTree ? records(['diff', 'HEAD', ...renames]) : [],
    workingTree ? records(['ls-files', '--others', '--exclude-standard']) : [],
    workingTree ? records(['ls-files', '--unmerged']) : [],
    committed && getMergeBaseForBranch(worktreePath, committed.baseBranch),
  ]);
  const paths = [
    ...changed(status),
    ...shown(
      untracked.map((path) => [path]),
      0,
    )
      .slice(0, MAX_UNTRACKED_FILES)
      .map(([path]) => path ?? ''),
    ...shown(
      unmerged.map((record) => [
        record.slice(0, record.indexOf('\t')),
        record.slice(record.indexOf('\t') + 1),
      ]),
      1,
    ).map(([, path]) => path ?? ''),
  ];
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
  return {
    paths: new Set(
      paths.filter((path) => path !== '' && !path.includes('\uFFFD')),
    ),
    deleted: new Set([...deleted].filter((path) => !present.has(path))),
  };
}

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

export function buildCommittedFilesList(
  statusOutput: string,
  numstatOutput: string,
): ChangedFileInfo[] {
  const files = parseDiffOutput(statusOutput, numstatOutput);
  return Array.from(files.values()).sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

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

export function gitReviewFingerprintReads({
  refuseIncompletePatch = false,
}: { refuseIncompletePatch?: boolean } = {}): ReviewFingerprintReader {
  return {
    run: async (read, repoPath) => {
      try {
        return await runGit(gitReviewFingerprintReadArgs(read), repoPath, {
          preserveWhitespace: true,
          maxBuffer: REVIEW_PATCH_MAX_BYTES,
          ...(read.kind === 'review-patch'
            ? {
                nonInteractive: true,
                dropAskpass: true,
                allowProtocol: REVIEW_PATCH_GIT_ALLOW_PROTOCOL,
              }
            : {}),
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
  environment?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const read = async (): Promise<string | null> => {
    try {
      return await runGit(['remote', 'get-url', 'origin'], repoPath, {
        signal,
        environment,
      });
    } catch {
      return null;
    }
  };
  return signal || environment ? read() : observeGitOriginUrl(repoPath, read);
}

export async function isOriginAbsent(repoPath: string): Promise<boolean> {
  return (await getRemoteUrlStrict(repoPath).catch(() => '')) === null;
}

export async function getRemoteUrlStrict(
  repoPath: string,
): Promise<string | null> {
  try {
    return await runGit(['remote', 'get-url', 'origin'], repoPath);
  } catch (error) {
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
        await runGitStatusCoalesced(
          ['status', '--porcelain', '--untracked-files=normal'],
          path,
          { ttlMs: 0, fresh: true },
        )
      ).trim().length > 0,
    merge: async (path, source, base) => {
      try {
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
  if (pin && (await outsideOrGitMetadata(root, resolved).catch(() => true)))
    return null;
  const entry = await lstat(resolved);
  if (pin && (entry.dev !== pin.dev || entry.ino !== pin.ino)) return null;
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

export type WorkingTreePin = { dev: number; ino: number } | 'absent';
const workingTreePin = new AsyncLocalStorage<WorkingTreePin>();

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

export async function remoteReadPin(
  repoPath: string,
  filePath: string,
): Promise<WorkingTreePin | 'refused'> {
  const names = filePath.split(/[\\/]/);
  const full = join(repoPath, filePath);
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

export async function readGitStdoutPrefix(
  cwd: string,
  args: string[],
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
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
      ...(signal ? { signal } : {}),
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
  } catch {}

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

    const [defaultBranch, currentBranch, commitCount] = await Promise.all([
      getRemoteDefaultBranch(repoPath),
      getCurrentBranch(repoPath),
      getLocalCommitCount(repoPath),
    ]);

    if (defaultBranch) {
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

      const pushTarget =
        currentBranch === defaultBranch ? 'HEAD' : `HEAD:${defaultBranch}`;
      try {
        await runGit(['push', '-u', 'origin', pushTarget], repoPath);
      } catch {}
      return;
    }

    try {
      await runGit(['push', '-u', 'origin', 'HEAD'], repoPath);
    } catch {}
  } catch (cause) {
    await abortMerge(repoPath);
    await removeOriginRemote(repoPath);
    const detail = cause instanceof Error ? cause.message : 'Unknown git error';
    throw new Error(`Failed to link remote: ${detail}`);
  }
}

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

export async function removePaths(
  worktreePath: string,
  paths: string[],
): Promise<void> {
  if (paths.length === 0) {
    return;
  }
  await runGit(['rm', '-f', '--', ...paths], worktreePath);
}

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

export async function getTreeSha(
  repoPath: string,
  ref: string,
): Promise<string> {
  return runGit(
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{tree}`],
    repoPath,
  );
}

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

export async function resolveExactRefSha(
  repoPath: string,
  ref: string,
): Promise<string> {
  return runGit(['show-ref', '--verify', '--hash', '--', ref], repoPath);
}

export async function resolveRefSha(
  repoPath: string,
  ref: string,
): Promise<string> {
  return runGit(['rev-parse', '--verify', '--end-of-options', ref], repoPath);
}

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

export async function pushNamedBranch(
  repoPath: string,
  branch: string,
): Promise<void> {
  await runGit(
    ['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
    repoPath,
  );
}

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
    if (getErrorExitCode(error) === 1) return [];
    throw error;
  }
}

export async function getOriginPushUrls(repoPath: string): Promise<string[]> {
  const pushUrls = await getConfigValues(repoPath, 'remote.origin.pushurl');
  return pushUrls.length > 0
    ? pushUrls
    : getConfigValues(repoPath, 'remote.origin.url');
}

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

export async function cleanUntrackedFiles(
  worktreePath: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  await runGit(['clean', '-fd'], worktreePath, options);
}

export async function getCheckedOutBranch(
  worktreePath: string,
): Promise<string | null> {
  const name = await getCurrentBranch(worktreePath).catch(() => 'HEAD');
  return name === 'HEAD' ? null : name;
}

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

export async function removeGitWorktree(
  repoPath: string,
  worktreePath: string,
): Promise<void> {
  await runGit(['worktree', 'remove', '--force', '--', worktreePath], repoPath);
}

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
          if (exited) child.stderr.destroy();
          if (process.platform === 'win32') {
            if (exited) return;
            const taskkill = systemTaskkill();
            if (!taskkill) child.kill('SIGKILL');
            else
              execFile(
                taskkill,
                ['/PID', String(child.pid), '/T', '/F'],
                { windowsHide: true },
                (): void => {},
              );
          } else {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {}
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
    checkOut: () =>
      checkoutClonedWorktree(destination, {
        signal: options.signal,
        timeoutMs: Math.max(1, deadline - Date.now()),
      }),
  });
}

async function withoutCheckoutFilters(
  repoPath: string,
  rule: string,
  checkOut: () => Promise<void>,
): Promise<void> {
  const attributes = join(repoPath, '.git', 'info', 'attributes');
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
  await writeFile(attributes, rule, 'utf8');
  try {
    await checkOut();
  } finally {
    if (original === null) await rm(attributes, { force: true });
    else await writeFile(attributes, original);
  }
}

async function checkoutClonedWorktree(
  repoPath: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
  const rule = '* -filter -diff -merge -text\n';
  await withoutCheckoutFilters(repoPath, rule, async () => {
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
      ['-c', `core.hooksPath=${devNull}`, 'checkout', 'HEAD', '--', '.'],
      repoPath,
      {
        nonInteractive: true,
        skipLfsSmudge: true,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      },
    );
  });
}

export function runGitStatusCoalesced(
  args: string[],
  cwd: string,
  options?: {
    ttlMs?: number;
    fresh?: boolean;
    preserveWhitespace?: boolean;
    timeoutMs?: number;
    now?: () => number;
  },
): Promise<string> {
  return runCoalescedGitStatus(cwd, args, {
    ttlMs: options?.ttlMs,
    fresh: options?.fresh,
    trim: options?.preserveWhitespace !== true,
    now: options?.now,
    runnerKey: `lib-git:${String(options?.timeoutMs ?? 'default')}`,
    run: () =>
      runGit(args, cwd, {
        preserveWhitespace: options?.preserveWhitespace,
        timeoutMs: options?.timeoutMs,
      }),
  });
}
