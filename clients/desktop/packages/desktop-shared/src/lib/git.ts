import {
  assertGitRefName,
  parseGitBranchName,
  parseRemoteDefaultBranch,
  type GitRefName,
} from '@canopy/core-runtime/node/git';
import {
  assertWorkingDirectoryAvailable,
  workingDirectoryLaunchError,
} from '../node/lib/working-directory';
import { execFile } from 'node:child_process';
import { open, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { withGitRequestContextEnv } from '../node/git-request-context';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import {
  readMaxBufferPartialStdout,
  rejectGitDiffFailure,
} from './git-diff-failure';
import { getGitExecutableCommand } from './git-executable';
import {
  branchTrackingArgs,
  detachedBranchTracking,
  observeGitBranchTracking,
  parseBranchTracking,
  type GitBranchTracking,
} from './git-branch-tracking';

const execFileAsync = promisify(execFile);
const MAX_BUFFER_BYTES = 1024 * 1024 * 8;
const MAX_UNTRACKED_FILES = 200;
const MAX_UNTRACKED_FILE_BYTES = 512_000;
const MAX_UNCOMMITTED_DIFF_CHARS = 50_000;
const REMOTE_DEFAULT_BRANCH_TIMEOUT_MS = 30_000;
const REMOTE_DEFAULT_BRANCH_CACHE_TTL_MS = 60_000;

interface RemoteDefaultBranchCacheEntry {
  value: GitRefName;
  expiresAt: number;
}

const remoteDefaultBranchCache = new Map<
  string,
  RemoteDefaultBranchCacheEntry
>();
const remoteDefaultBranchInFlight = new Map<
  string,
  Promise<GitRefName | null>
>();

export type GitExecutableResolver = () => Promise<string>;

let gitExecutableResolver: GitExecutableResolver | null = null;

export function setGitExecutableResolver(
  resolver: GitExecutableResolver | null,
): void {
  gitExecutableResolver = resolver;
}

async function resolveGitExecutable(): Promise<string> {
  return gitExecutableResolver
    ? gitExecutableResolver()
    : getGitExecutableCommand(process.env);
}

export function resetRemoteDefaultBranchCacheForTests(): void {
  remoteDefaultBranchCache.clear();
  remoteDefaultBranchInFlight.clear();
}

function awaitRemoteDefaultBranchResolution(
  resolution: Promise<GitRefName | null>,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<GitRefName | null> {
  if (options.signal?.aborted === true) {
    return Promise.reject(
      new DOMException('The operation was aborted', 'AbortError'),
    );
  }
  if (options.signal === undefined && options.timeoutMs === undefined) {
    return resolution;
  }

  return new Promise((resolve, reject) => {
    const abort = (): void =>
      reject(new DOMException('The operation was aborted', 'AbortError'));
    const timeout =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            const error = new Error(
              'Remote default branch resolution timed out',
            );
            Object.assign(error, { code: 'ETIMEDOUT' });
            reject(error);
          }, options.timeoutMs);

    options.signal?.addEventListener('abort', abort, { once: true });
    const cleanup = (): void => {
      options.signal?.removeEventListener('abort', abort);
      if (timeout !== undefined) clearTimeout(timeout);
    };
    resolution.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function runGit(
  args: string[],
  cwd?: string,
  options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    preserveWhitespace?: boolean;
  },
): Promise<string> {
  await assertWorkingDirectoryAvailable(cwd);
  const { stdout } = await execFileAsync(await resolveGitExecutable(), args, {
    cwd,
    env: withGitRequestContextEnv(
      getEnhancedEnv({ environment: { runtime: 'canopy' } }),
    ),
    maxBuffer: MAX_BUFFER_BYTES,
    signal: options?.signal,
    timeout: options?.timeoutMs,
    windowsHide: process.platform === 'win32',
  }).catch(async (error: unknown) => {
    throw await workingDirectoryLaunchError(error, cwd);
  });

  return options?.preserveWhitespace ? stdout : stdout.trim();
}

async function runGitRaw(args: string[], cwd?: string): Promise<string> {
  await assertWorkingDirectoryAvailable(cwd);
  const { stdout } = await execFileAsync(await resolveGitExecutable(), args, {
    cwd,
    env: withGitRequestContextEnv(
      getEnhancedEnv({ environment: { runtime: 'canopy' } }),
    ),
    maxBuffer: MAX_BUFFER_BYTES,
    windowsHide: process.platform === 'win32',
  }).catch(async (error: unknown) => {
    throw await workingDirectoryLaunchError(error, cwd);
  });
  return stdout;
}

function resolveGitPath(repoPath: string, gitPath: string): string {
  return isAbsolute(gitPath) ? gitPath : join(repoPath, gitPath);
}

async function getGitPath(repoPath: string, gitPath: string): Promise<string> {
  return resolveGitPath(
    repoPath,
    await runGit(['rev-parse', '--git-path', gitPath], repoPath),
  );
}

export async function getRemoteHeadBranch(
  repoPath: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<GitRefName | null> {
  const output = await runGit(
    ['ls-remote', '--symref', 'origin', 'HEAD'],
    repoPath,
    {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? REMOTE_DEFAULT_BRANCH_TIMEOUT_MS,
    },
  );
  return parseRemoteHeadOutput(output);
}

function parseRemoteHeadOutput(output: string): GitRefName | null {
  const name = output.match(/^ref: refs\/heads\/([^\t\r\n]+)\tHEAD\r?$/m)?.[1];
  return name === undefined
    ? null
    : parseRemoteDefaultBranch(name, 'remote-head');
}

function parseOriginHeadRef(ref: string): GitRefName | null {
  const name = ref.replace(/\r?\n$/, '').replace('refs/remotes/origin/', '');
  return name === '' ? null : parseRemoteDefaultBranch(name, 'origin-head');
}

export async function getLocalRemoteHeadBranch(
  repoPath: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<GitRefName | null> {
  try {
    const ref = await runGit(
      ['symbolic-ref', 'refs/remotes/origin/HEAD'],
      repoPath,
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? REMOTE_DEFAULT_BRANCH_TIMEOUT_MS,
        preserveWhitespace: true,
      },
    );
    return parseOriginHeadRef(ref);
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    return null;
  }
}

export async function setLocalRemoteHeadBranch(
  repoPath: string,
  branch: GitRefName,
): Promise<void> {
  assertGitRefName(branch);
  await runGit(['remote', 'set-head', 'origin', '--', branch], repoPath);
}

export async function getRemoteDefaultBranch(
  repoPath: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    allowNetwork?: boolean;
    preferRemote?: boolean;
  } = {},
): Promise<GitRefName | null> {
  const gitOptions = {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? REMOTE_DEFAULT_BRANCH_TIMEOUT_MS,
  };
  if (options.allowNetwork === false && options.signal) {
    return resolveRemoteDefaultBranch(repoPath, options, gitOptions);
  }
  let commonDir = repoPath;
  try {
    commonDir =
      (await runGit(
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        repoPath,
        gitOptions,
      )) || repoPath;
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
  }
  const resolutionPolicy =
    options.allowNetwork !== false && options.preferRemote === true
      ? 'remote-first'
      : options.allowNetwork === false
        ? 'local'
        : 'local-first';
  const cacheKey = `${commonDir}\0${resolutionPolicy}`;
  const now = Date.now();
  remoteDefaultBranchCache.forEach((entry, key) => {
    if (entry.expiresAt <= now) remoteDefaultBranchCache.delete(key);
  });
  const cached = remoteDefaultBranchCache.get(cacheKey);
  if (cached) return cached.value;

  const existing = remoteDefaultBranchInFlight.get(cacheKey);
  if (existing) return awaitRemoteDefaultBranchResolution(existing, options);

  const resolution = resolveRemoteDefaultBranch(
    repoPath,
    {
      allowNetwork: options.allowNetwork,
      preferRemote: options.preferRemote,
    },
    { timeoutMs: REMOTE_DEFAULT_BRANCH_TIMEOUT_MS },
  )
    .then((value) => {
      if (value !== null) {
        remoteDefaultBranchCache.set(cacheKey, {
          value,
          expiresAt: Date.now() + REMOTE_DEFAULT_BRANCH_CACHE_TTL_MS,
        });
      }
      return value;
    })
    .finally(() => remoteDefaultBranchInFlight.delete(cacheKey));
  remoteDefaultBranchInFlight.set(cacheKey, resolution);
  return awaitRemoteDefaultBranchResolution(resolution, options);
}

async function resolveRemoteDefaultBranch(
  repoPath: string,
  options: {
    signal?: AbortSignal;
    allowNetwork?: boolean;
    preferRemote?: boolean;
  },
  gitOptions: { signal?: AbortSignal; timeoutMs: number },
): Promise<GitRefName | null> {
  if (options.allowNetwork !== false && options.preferRemote === true) {
    try {
      const remoteHead = await getRemoteHeadBranch(repoPath, gitOptions);
      if (remoteHead) return remoteHead;
    } catch (error) {
      if (options.signal?.aborted === true) throw error;
    }
  }

  try {
    const ref = await runGit(
      ['symbolic-ref', 'refs/remotes/origin/HEAD'],
      repoPath,
      { ...gitOptions, preserveWhitespace: true },
    );
    const branch = parseOriginHeadRef(ref);
    if (branch) return branch;
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
  }

  if (options.allowNetwork !== false && options.preferRemote !== true) {
    try {
      const output = await runGit(
        ['ls-remote', '--symref', 'origin', 'HEAD'],
        repoPath,
        gitOptions,
      );
      const remoteHead = parseRemoteHeadOutput(output);
      if (remoteHead) return remoteHead;
    } catch (error) {
      if (options.signal?.aborted === true) throw error;
    }
  }

  for (const name of ['main', 'master', 'develop']) {
    const candidate = parseGitBranchName(name);
    if (!candidate) continue;
    try {
      await runGit(
        ['rev-parse', '--verify', `refs/remotes/origin/${candidate}`],
        repoPath,
        gitOptions,
      );
      return candidate;
    } catch (error) {
      if (options.signal?.aborted === true) throw error;
    }
  }

  return null;
}

async function readBranchTracking(
  repoPath: string,
): Promise<GitBranchTracking | null> {
  const branch = await readCurrentBranch(repoPath);
  if (branch === 'HEAD') return detachedBranchTracking();
  return parseBranchTracking(
    branch,
    await runGitRaw(branchTrackingArgs(branch), repoPath),
  );
}

function branchTracking(repoPath: string): Promise<GitBranchTracking | null> {
  return observeGitBranchTracking(repoPath, () => readBranchTracking(repoPath));
}

export async function getCurrentBranch(worktreePath: string): Promise<string> {
  const tracking = await branchTracking(worktreePath);
  return tracking ? tracking.branch : readCurrentBranch(worktreePath);
}

async function readCurrentBranch(worktreePath: string): Promise<string> {
  const prefix = 'refs/heads/';
  try {
    const ref = (
      await runGitRaw(['symbolic-ref', '--quiet', 'HEAD'], worktreePath)
    ).replace(/\r?\n$/, '');
    return ref.startsWith(prefix) ? ref.slice(prefix.length) : 'HEAD';
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 1
    )
      return 'HEAD';
    throw error;
  }
}

async function getRebaseHeadBranch(
  worktreePath: string,
): Promise<string | null> {
  for (const path of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    try {
      const value = (
        await readFile(await getGitPath(worktreePath, path), 'utf8')
      ).replace(/\r?\n$/, '');
      const branch = value.startsWith('refs/heads/')
        ? value.slice('refs/heads/'.length)
        : value;
      if (branch && branch !== 'HEAD') {
        return branch;
      }
    } catch {}
  }
  return null;
}

export async function getCurrentBranchDisplayName(
  worktreePath: string,
): Promise<string> {
  const branch = await getCurrentBranch(worktreePath);
  if (branch !== 'HEAD') {
    return branch;
  }
  return (await getRebaseHeadBranch(worktreePath)) ?? branch;
}

export async function getRepoRootFromWorktree(
  worktreePath: string,
  options?: { signal?: AbortSignal },
): Promise<string> {
  const gitCommonDir = await runGit(
    ['rev-parse', '--git-common-dir'],
    worktreePath,
    options,
  );
  const resolved = isAbsolute(gitCommonDir)
    ? gitCommonDir
    : join(worktreePath, gitCommonDir);
  const gitDir = resolved.replace(/[/\\]worktrees[/\\][^/\\]+$/, '');
  return dirname(gitDir);
}

export async function getFullDiff(
  repoPath: string,
  baseBranch: string,
): Promise<string> {
  try {
    const output = await runGit(
      [
        '-c',
        'core.warnAmbiguousRefs=false',
        'diff',
        `refs/remotes/origin/${baseBranch}...HEAD`,
      ],
      repoPath,
    );
    return output.length > 50_000 ? output.slice(0, 50_000) : output;
  } catch {
    return '';
  }
}

export async function getCommitLog(
  repoPath: string,
  baseBranch: string,
): Promise<string> {
  try {
    return await runGit(
      [
        '-c',
        'core.warnAmbiguousRefs=false',
        'log',
        `refs/remotes/origin/${baseBranch}..HEAD`,
        '--oneline',
      ],
      repoPath,
    );
  } catch {
    return '';
  }
}

export async function pushBranch(repoPath: string): Promise<void> {
  await runGit(['push', '-u', 'origin', 'HEAD'], repoPath);
}

export async function pushCommitToBranch(
  repoPath: string,
  branch: string,
  headSha: string,
): Promise<void> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha))
    throw new Error('Not a commit to push.');
  if (branch.startsWith('-') || branch.includes('\0'))
    throw new Error('Not a branch to push to.');
  await runGit(['push', 'origin', `${headSha}:refs/heads/${branch}`], repoPath);
  try {
    await runGit(
      ['branch', `--set-upstream-to=refs/remotes/origin/${branch}`, branch],
      repoPath,
    );
  } catch {}
}

export async function hasUncommittedChanges(
  repoPath: string,
): Promise<boolean> {
  const status = await runGit(
    ['status', '--porcelain', '--untracked-files=normal'],
    repoPath,
  );
  return status.length > 0;
}

export async function hasRemoteTrackingBranch(
  repoPath: string,
): Promise<boolean> {
  const tracking = await branchTracking(repoPath);
  if (tracking) return tracking.hasUpstream;
  try {
    await runGit(['rev-parse', '--abbrev-ref', '@{upstream}'], repoPath);
    return true;
  } catch {
    return false;
  }
}

export async function hasBranchBeenPushedToRemote(
  repoPath: string,
): Promise<boolean> {
  return (await readBranchPublication(repoPath)) === true;
}

export async function readBranchPublication(
  repoPath: string,
): Promise<boolean | null> {
  try {
    const tracking = await branchTracking(repoPath);
    if (tracking) return tracking.branch === 'HEAD' ? null : tracking.published;
    const branch = await getCurrentBranch(repoPath);
    if (!branch || branch === 'HEAD') return null;
    try {
      await runGit(
        ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`],
        repoPath,
      );
      return true;
    } catch (error) {
      return typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 1
        ? false
        : null;
    }
  } catch {
    return null;
  }
}

export async function hasUnpushedCommits(repoPath: string): Promise<boolean> {
  const tracking = await branchTracking(repoPath);
  if (tracking) return tracking.aheadOfUpstream;
  try {
    const output = await runGit(
      ['rev-list', '@{u}..HEAD', '--count'],
      repoPath,
    );
    return Number.parseInt(output.trim(), 10) > 0;
  } catch {
    return false;
  }
}

export async function hasUnpulledCommits(repoPath: string): Promise<boolean> {
  const tracking = await branchTracking(repoPath);
  if (tracking && tracking.behindPublished !== null)
    return tracking.behindPublished;
  try {
    const branch = await getCurrentBranch(repoPath);
    if (!branch || branch === 'HEAD') return false;

    const remoteRef = `refs/remotes/origin/${branch}`;
    try {
      await runGit(['show-ref', '--verify', '--quiet', remoteRef], repoPath);
    } catch {
      return false;
    }

    const output = await runGit(
      ['rev-list', '--count', `HEAD..${remoteRef}`],
      repoPath,
    );
    return Number.parseInt(output.trim(), 10) > 0;
  } catch {
    return false;
  }
}

export async function stageAllChanges(repoPath: string): Promise<void> {
  await runGit(['add', '-A'], repoPath);
}

export async function commitWithMessage(
  repoPath: string,
  message: string,
): Promise<string> {
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('Commit message must not be empty');
  }
  await runGit(['commit', '-m', trimmed], repoPath);
  return runGit(['rev-parse', 'HEAD'], repoPath);
}

export async function getCanopyJsonHash(
  repoPath: string,
): Promise<string | null> {
  try {
    return await runGit(
      ['hash-object', join(repoPath, 'canopy.json')],
      repoPath,
    );
  } catch {
    return null;
  }
}

async function isHeadUnborn(repoPath: string): Promise<boolean> {
  try {
    await runGitRaw(['rev-parse', '--verify', '--quiet', 'HEAD'], repoPath);
    return false;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 1
    ) {
      return true;
    }
    throw error;
  }
}

async function readBoundedOutput(
  read: () => Promise<string>,
  usePartial: (partial: string) => string | null,
): Promise<string> {
  try {
    return await read();
  } catch (error) {
    const partial = readMaxBufferPartialStdout(error);
    const usable = partial === null ? null : usePartial(partial);
    if (usable !== null) {
      return usable;
    }
    throw error;
  }
}

function usableDiffPrefix(partial: string): string | null {
  return partial.length >= MAX_UNCOMMITTED_DIFF_CHARS
    ? partial.slice(0, MAX_UNCOMMITTED_DIFF_CHARS)
    : null;
}

function usableUntrackedListing(partial: string): string | null {
  const complete = partial.slice(0, partial.lastIndexOf('\n') + 1);
  return complete.split('\n').filter(Boolean).length >= MAX_UNTRACKED_FILES
    ? complete
    : null;
}

export async function getUncommittedDiff(repoPath: string): Promise<string> {
  const [trackedDiff, untrackedOutput] = await rejectGitDiffFailure(() =>
    Promise.all([
      isHeadUnborn(repoPath).then((unborn) =>
        unborn
          ? ''
          : readBoundedOutput(
              () => runGitRaw(['diff', 'HEAD'], repoPath),
              usableDiffPrefix,
            ),
      ),
      readBoundedOutput(
        () => runGit(['ls-files', '--others', '--exclude-standard'], repoPath),
        usableUntrackedListing,
      ),
    ]),
  );

  let result = trackedDiff;

  if (result.length >= MAX_UNCOMMITTED_DIFF_CHARS) {
    return result.slice(0, MAX_UNCOMMITTED_DIFF_CHARS);
  }

  const untrackedFiles = untrackedOutput
    .split('\n')
    .filter(Boolean)
    .slice(0, MAX_UNTRACKED_FILES);

  for (const file of untrackedFiles) {
    if (result.length >= MAX_UNCOMMITTED_DIFF_CHARS) {
      break;
    }

    try {
      const filePath = join(repoPath, file);
      const st = await stat(filePath);
      if (st.size > MAX_UNTRACKED_FILE_BYTES) {
        continue;
      }

      const fh = await open(filePath, 'r');
      let isBinary = false;
      try {
        const buf = Buffer.alloc(8192);
        const { bytesRead } = await fh.read(buf, 0, 8192, 0);
        isBinary = buf.subarray(0, bytesRead).includes(0);
      } finally {
        await fh.close();
      }
      if (isBinary) {
        continue;
      }

      const content = await readFile(filePath, 'utf-8');
      result += `\ndiff --git a/${file} b/${file}\n`;
      result += 'new file mode 100644\n';
      result += '--- /dev/null\n';
      result += `+++ b/${file}\n`;
      for (const line of content.split('\n')) {
        result += `+${line}\n`;
        if (result.length >= MAX_UNCOMMITTED_DIFF_CHARS) {
          return result.slice(0, MAX_UNCOMMITTED_DIFF_CHARS);
        }
      }
    } catch {}
  }

  return result;
}
