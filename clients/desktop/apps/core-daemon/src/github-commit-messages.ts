import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  canopyInvalidArgumentError,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import { GIT_CHANGE_SET_MAX_UNTRACKED_FILES } from '@canopy/core-runtime/node/git/change-set';
import {
  GitRepositoryReadError,
  type GitRepositoryRead,
} from '@canopy/core-runtime/node/git/repository-reads';
import type { GitRepositoryWritePort } from '@canopy/core-runtime/node/git/repository-writes';
import {
  createCorePullRequestCommitMessagesModule,
  MAX_UNCOMMITTED_DIFF_CHARS,
  type CommitMessageRepoEntry,
  type CorePullRequestCommitMessagesHost,
} from '@canopy/core-runtime/node/github/commit-messages-generate';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutName,
  worktreeCheckoutNameOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { WorktreeRepoEntriesLister } from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import { CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS } from '@canopy/protocol/canopy-core';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import { isOllamaModel } from './preference-model-facts';

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_PULL_REQUEST_COMMIT_MESSAGES_CALLER_GRANTS = [
  CORE_PULL_REQUEST_COMMIT_MESSAGES_GRANTS.generate,
] as const;

const MAX_UNTRACKED_FILE_BYTES = 16 * 1024;
const UNTRACKED_PREFIX_PROBE_BYTES = 8 * 1024;
const MAX_UNTRACKED_FILES = GIT_CHANGE_SET_MAX_UNTRACKED_FILES;

export interface DaemonGitHubCommitMessagesOptions {
  readonly dataRoot: string;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly listRepoEntries: WorktreeRepoEntriesLister;
  readonly readGit: (
    read: GitRepositoryRead,
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly writeGit: () => GitRepositoryWritePort | undefined;
  readonly helperService: () => StructuredHelperService | undefined;
  readonly attemptTimeoutMs?: number;
}

function isInsideDirectory(candidate: string, root: string): boolean {
  const normalizedRoot =
    root.endsWith('/') || root.endsWith('\\')
      ? root
      : `${root}${root.includes('\\') ? '\\' : '/'}`;
  return candidate.startsWith(normalizedRoot);
}

function readPartialStdout(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const stdout: unknown = Reflect.get(error, 'stdout');
  if (typeof stdout === 'string') return stdout;
  if (Buffer.isBuffer(stdout)) return stdout.toString('utf8');
  return null;
}

function isMissingHeadExit1(error: unknown): boolean {
  if (error instanceof GitRepositoryReadError) {
    return error.code === 'exit_status' && error.exitCode === 1;
  }
  if (typeof error === 'object' && error !== null) {
    const code: unknown = Reflect.get(error, 'code');
    const exitCode: unknown = Reflect.get(error, 'exitCode');
    if (code === 'exit_status' && exitCode === 1) return true;
  }
  return false;
}

/** Parses `git config --local --null --get-regexp ^branch\..*\.(remote|merge)$` for one branch. */
export function parseBranchUpstreamConfig(
  configOutput: string,
  branchName: string,
): { readonly remote: string; readonly merge: string } | null {
  const remoteKey = `branch.${branchName}.remote`;
  const mergeKey = `branch.${branchName}.merge`;
  let remote = '';
  let merge = '';

  for (const record of configOutput.split('\0')) {
    if (record.length === 0) continue;
    const newline = record.indexOf('\n');
    if (newline < 0) continue;
    const key = record.slice(0, newline);
    const value = record.slice(newline + 1).trim();
    if (key === remoteKey) remote = value;
    else if (key === mergeKey) merge = value;
  }

  if (remote.length === 0 || merge.length === 0) return null;
  return { remote, merge };
}

/** Parses `git ls-files --others --exclude-standard -z` without trimming filenames. */
export function parseNulUntrackedFiles(output: string): string[] {
  return output
    .split('\0')
    .filter((entry) => entry.length > 0)
    .slice(0, MAX_UNTRACKED_FILES);
}

async function resolveWorktreeCheckoutDir(
  workspacesRoot: string,
  workspaceId: string,
  worktreeId: string,
  manifestDocument: unknown,
): Promise<string> {
  const worktreesDir = worktreeCheckoutRootOfManifest(manifestDocument);
  let folderName = worktreeCheckoutName(workspaceId, worktreeId);
  try {
    const file = await readNodeW5File(
      join(workspacesRoot, workspaceId, 'worktrees.json'),
    );
    const list = readWorktreeList(file, workspaceId);
    if (list.authority === 'ok') {
      const row = list.worktrees.find((item) => item.uuid === worktreeId);
      if (row) {
        folderName = worktreeCheckoutNameOfRow(row);
      }
    }
  } catch {
    // Fall back to the default storage key when the worktree list is absent.
  }
  return join(workspacesRoot, workspaceId, worktreesDir, folderName);
}

async function readUntrackedFileSnippet(
  repoPath: string,
  canonicalRepoPath: string,
  relativePath: string,
  remainingChars: number,
): Promise<string> {
  if (remainingChars <= 0) return '';
  if (relativePath.length === 0 || relativePath.includes('\0')) return '';
  const resolvedRoot = resolve(repoPath);
  const absolutePath = resolve(resolvedRoot, relativePath);
  if (!isInsideDirectory(absolutePath, resolvedRoot)) return '';
  try {
    const info = await lstat(absolutePath);
    if (info.isSymbolicLink() || !info.isFile()) return '';
    const canonicalParent = await realpath(dirname(absolutePath));
    if (
      canonicalParent !== canonicalRepoPath &&
      !isInsideDirectory(canonicalParent, canonicalRepoPath)
    ) {
      return '';
    }
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    const handle = await open(absolutePath, flags);
    try {
      const openedStat = await handle.stat();
      if (
        !openedStat.isFile() ||
        openedStat.dev !== info.dev ||
        openedStat.ino !== info.ino
      ) {
        return '';
      }
      const bytesToRead = Math.min(openedStat.size, MAX_UNTRACKED_FILE_BYTES);
      const buffer = Buffer.alloc(bytesToRead);
      const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
      const slice = buffer.subarray(0, bytesRead);
      // Skip binary files containing NUL bytes in the leading probe window.
      const probeLength = Math.min(bytesRead, UNTRACKED_PREFIX_PROBE_BYTES);
      if (slice.subarray(0, probeLength).includes(0)) {
        return `\n--- /dev/null\n+++ b/${relativePath}\n[binary file]\n`;
      }
      const text = slice.toString('utf8');
      const lines = text.split('\n').map((line) => `+${line}`);
      const block = `\n--- /dev/null\n+++ b/${relativePath}\n${lines.join('\n')}\n`;
      return block.slice(0, remainingChars);
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}

async function readSymbolicHeadBranch(
  options: DaemonGitHubCommitMessagesOptions,
  repoPath: string,
  signal: AbortSignal,
): Promise<string | null> {
  const writes = options.writeGit();
  if (writes) {
    const out = await writes.run(
      { kind: 'symbolic-head' },
      repoPath,
      undefined,
      signal,
    );
    if (out.exitCode !== 0) return null;
    const trimmed = out.stdout.trim();
    return trimmed.startsWith('refs/heads/')
      ? trimmed.slice('refs/heads/'.length)
      : null;
  }
  try {
    const ref = (
      await options.readGit({ kind: 'symbolic-head' }, repoPath, signal)
    ).trim();
    return ref.startsWith('refs/heads/')
      ? ref.slice('refs/heads/'.length)
      : null;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

async function hasCurrentBranchRemoteTracking(
  options: DaemonGitHubCommitMessagesOptions,
  repoPath: string,
  signal: AbortSignal,
): Promise<boolean> {
  const writes = options.writeGit();
  if (!writes) return false;

  const branchName = await readSymbolicHeadBranch(options, repoPath, signal);
  if (!branchName) return false;

  const configOut = await writes.run(
    { kind: 'branch-tracking-config' },
    repoPath,
    undefined,
    signal,
  );
  if (configOut.exitCode === 1) return false;
  if (configOut.exitCode !== 0) {
    throw new Error(
      `git config branch tracking check exited with status ${configOut.exitCode}.`,
    );
  }

  const upstream = parseBranchUpstreamConfig(configOut.stdout, branchName);
  if (!upstream) return false;

  const upstreamBranch = upstream.merge.startsWith('refs/heads/')
    ? upstream.merge.slice('refs/heads/'.length)
    : upstream.merge;
  if (upstreamBranch.length === 0) return false;

  if (upstream.remote === '.') {
    const local = await writes.run(
      { kind: 'local-branch', branch: upstreamBranch },
      repoPath,
      undefined,
      signal,
    );
    return local.exitCode === 0;
  }
  if (upstream.remote === 'origin') {
    const remote = await writes.run(
      { kind: 'remote-branch', branch: upstreamBranch },
      repoPath,
      undefined,
      signal,
    );
    return remote.exitCode === 0;
  }
  try {
    await options.readGit(
      {
        kind: 'ref-object',
        ref: `refs/remotes/${upstream.remote}/${upstreamBranch}`,
      },
      repoPath,
      signal,
    );
    return true;
  } catch (error) {
    if (signal.aborted) throw error;
    return false;
  }
}

/**
 * `core.pullRequest.commitMessages.generate` daemon host (CAN-9912 L6):
 * inspects worktree Git checkouts via the daemon Git runners and runs
 * commit-message helper generation through the daemon's structured helper host.
 */
export function createDaemonGitHubCommitMessagesModule(
  options: DaemonGitHubCommitMessagesOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();

  const host: CorePullRequestCommitMessagesHost = {
    dataRoot: options.dataRoot,
    ...(options.attemptTimeoutMs !== undefined && {
      attemptTimeoutMs: options.attemptTimeoutMs,
    }),
    helperService: options.helperService,
    isOnDeviceModel: isOllamaModel,
    resolveRepoEntries: async (workspaceId, worktreeId, repoIds, signal) => {
      if (signal.aborted) {
        return { multiRepo: false, entries: [] };
      }
      let document: unknown = null;
      let multiRepo = false;
      let sourceRepoPath = '';
      try {
        const manifest = await manifests.read(workspaceId);
        const normalized =
          options.normalizer.normalizeWorkspaceConfig(manifest).config;
        multiRepo = normalized.type === 'multi-repo';
        if (normalized.type === 'single-repo' && normalized.repoPath) {
          sourceRepoPath = normalized.repoPath;
        }
        if (manifest.authority === 'ok') document = manifest.document;
      } catch {
        multiRepo = false;
      }

      // Resolve canonical worktree entries BEFORE applying any requested repoIds filter.
      let canonicalEntries: CommitMessageRepoEntry[];
      if (multiRepo) {
        const listed = await options
          .listRepoEntries(workspaceId, worktreeId)
          .catch(() => []);
        if (listed.length === 0) {
          throw canopyInvalidArgumentError(
            'Could not read project repos. Ensure the project has been set up correctly.',
          );
        }
        canonicalEntries = listed.map((entry) => ({
          repoId: entry.repoId,
          repoName: entry.repoName,
          repoPath: entry.repoPath,
        }));
      } else {
        const listed = await options
          .listRepoEntries(workspaceId, worktreeId)
          .catch(() => []);
        if (listed.length > 0) {
          canonicalEntries = listed.map((entry) => ({
            repoId: entry.repoId,
            repoName: entry.repoName,
            repoPath: entry.repoPath,
          }));
        } else {
          const checkoutDir = await resolveWorktreeCheckoutDir(
            workspacesRoot,
            workspaceId,
            worktreeId,
            document,
          );
          canonicalEntries = [
            {
              repoId: SINGLE_REPO_USAGE_REPO_ID,
              repoName: sourceRepoPath
                ? basename(sourceRepoPath)
                : basename(checkoutDir),
              repoPath: checkoutDir,
            },
          ];
        }
      }

      if (!repoIds || repoIds.length === 0) {
        return { multiRepo, entries: canonicalEntries };
      }

      const filterSet = new Set(repoIds);
      const filtered = canonicalEntries.filter(
        (entry) => entry.repoId !== undefined && filterSet.has(entry.repoId),
      );
      if (
        repoIds.some(
          (repoId) => !filtered.some((entry) => entry.repoId === repoId),
        )
      ) {
        throw canopyInvalidArgumentError(
          'The repository changed. Start a new action.',
        );
      }

      return { multiRepo, entries: filtered };
    },
    inspectRepo: async (repoPath, signal) => {
      const writes = options.writeGit();
      const [hasOriginRemote, hasRemoteTracking, hasUncommittedChanges] =
        await Promise.all([
          options
            .readGit({ kind: 'origin-url' }, repoPath, signal)
            .then((url) => url.trim().length > 0)
            .catch((error: unknown) => {
              if (signal.aborted) throw error;
              return false;
            }),
          hasCurrentBranchRemoteTracking(options, repoPath, signal),
          writes
            ? writes
                .run({ kind: 'status' }, repoPath, undefined, signal)
                .then((out) => {
                  if (out.exitCode !== 0) {
                    throw new Error(
                      `git status exited with status ${out.exitCode}.`,
                    );
                  }
                  return out.stdout.trim().length > 0;
                })
            : options
                .readGit({ kind: 'untracked-files' }, repoPath, signal)
                .then((out) => parseNulUntrackedFiles(out).length > 0),
        ]);
      return { hasOriginRemote, hasRemoteTracking, hasUncommittedChanges };
    },
    readCurrentBranch: async (repoPath, signal) => {
      const writes = options.writeGit();
      if (writes) {
        const out = await writes.run(
          { kind: 'current-branch' },
          repoPath,
          undefined,
          signal,
        );
        if (out.exitCode === 0 && out.stdout.trim().length > 0) {
          return out.stdout.trim();
        }
      }
      const branchName = await readSymbolicHeadBranch(
        options,
        repoPath,
        signal,
      );
      return branchName ?? 'HEAD';
    },
    readUncommittedDiff: async (repoPath, signal) => {
      let hasHead = false;
      try {
        const sha = await options.readGit(
          { kind: 'head-commit' },
          repoPath,
          signal,
        );
        hasHead = sha.trim().length > 0;
      } catch (error) {
        if (signal.aborted) throw error;
        if (!isMissingHeadExit1(error)) {
          throw error;
        }
        // Only treat exit 1 as unborn when HEAD is a valid symbolic branch ref.
        const unbornBranch = await readSymbolicHeadBranch(
          options,
          repoPath,
          signal,
        );
        if (!unbornBranch) {
          throw error;
        }
        hasHead = false;
      }

      const [trackedDiff, untrackedOutput] = await Promise.all([
        hasHead
          ? options
              .readGit({ kind: 'review-patch', base: 'HEAD' }, repoPath, signal)
              .catch((error: unknown) => {
                if (signal.aborted) throw error;
                const partial = readPartialStdout(error);
                if (
                  partial !== null &&
                  partial.length >= MAX_UNCOMMITTED_DIFF_CHARS
                ) {
                  return partial.slice(0, MAX_UNCOMMITTED_DIFF_CHARS);
                }
                throw error;
              })
          : Promise.resolve(''),
        options
          .readGit({ kind: 'untracked-files' }, repoPath, signal)
          .catch((error: unknown) => {
            if (signal.aborted) throw error;
            const partial = readPartialStdout(error);
            if (partial !== null) {
              const lastNul = partial.lastIndexOf('\0');
              if (lastNul >= 0) {
                const complete = partial.slice(0, lastNul + 1);
                if (
                  parseNulUntrackedFiles(complete).length >= MAX_UNTRACKED_FILES
                ) {
                  return complete;
                }
              }
            }
            throw error;
          }),
      ]);

      let result = trackedDiff;
      if (result.length >= MAX_UNCOMMITTED_DIFF_CHARS) {
        return result.slice(0, MAX_UNCOMMITTED_DIFF_CHARS);
      }

      const untrackedFiles = parseNulUntrackedFiles(untrackedOutput);
      if (untrackedFiles.length === 0) {
        return result.slice(0, MAX_UNCOMMITTED_DIFF_CHARS);
      }

      const canonicalRepoPath = await realpath(repoPath).catch(() => null);
      if (!canonicalRepoPath) {
        return result.slice(0, MAX_UNCOMMITTED_DIFF_CHARS);
      }

      for (const relativePath of untrackedFiles) {
        if (signal.aborted) break;
        const remaining = MAX_UNCOMMITTED_DIFF_CHARS - result.length;
        if (remaining <= 0) break;
        const snippet = await readUntrackedFileSnippet(
          repoPath,
          canonicalRepoPath,
          relativePath,
          remaining,
        );
        result += snippet;
      }

      return result.slice(0, MAX_UNCOMMITTED_DIFF_CHARS);
    },
  };

  return createCorePullRequestCommitMessagesModule(host);
}
