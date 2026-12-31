import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { CorePullRequestSplitInputs } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorktreeRootLookup } from '../filesystem/worktree-fence-key';
import {
  GitRepositoryReadError,
  type GitRepositoryRead,
} from '../git/repository-reads';
import type { GitRepositoryWritePort } from '../git/repository-writes';
import { isReviewBranchName } from '../git/review-fingerprint-reads';
import { readWorktreeBaseBranchFromDataRoot } from '../worktree/base-branch-read';
import { githubRepositoryOfRemote } from './daemon-pull-request-host';
import type { PrTrackingReader } from './pr-tracking-snapshot';

const MAX_CONTEXT_CHARS = 4000;

function isInsidePath(parentPath: string, childPath: string): boolean {
  const childRelativePath = relative(parentPath, childPath);
  return (
    childRelativePath === '' ||
    (!childRelativePath.startsWith('..') && !isAbsolute(childRelativePath))
  );
}

async function readSafeRepoFile(
  repoPath: string,
  relativePath: string,
): Promise<string | null> {
  const absolutePath = resolve(repoPath, relativePath);
  try {
    const [repoRealPath, candidateStats] = await Promise.all([
      realpath(repoPath),
      lstat(absolutePath),
    ]);
    if (candidateStats.isSymbolicLink() || !candidateStats.isFile()) {
      return null;
    }

    const candidateRealPath = await realpath(absolutePath);
    if (!isInsidePath(repoRealPath, candidateRealPath)) {
      return null;
    }

    if (candidateStats.size > 1024 * 1024) return null;
    const handle = await open(candidateRealPath, 'r');
    try {
      const current = await handle.stat();
      if (
        !current.isFile() ||
        current.ino !== candidateStats.ino ||
        current.dev !== candidateStats.dev
      )
        return null;
      const buffer = Buffer.alloc(1024 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function readOptionalRepoFile(
  repoPath: string,
  relativePaths: string[],
): Promise<string | null> {
  for (const relativePath of relativePaths) {
    const text = await readSafeRepoFile(repoPath, relativePath);
    if (text !== null) {
      return text.length > MAX_CONTEXT_CHARS
        ? `${text.slice(0, MAX_CONTEXT_CHARS)}\n… (truncated)`
        : text;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function gatherBuildTestHint(repoPath: string): Promise<string | null> {
  const hints: string[] = [];
  try {
    const raw = await readSafeRepoFile(repoPath, 'package.json');
    if (raw === null) {
      throw new Error('package.json unavailable');
    }
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && isRecord(parsed.scripts)) {
      const scriptNames = Object.keys(parsed.scripts);
      if (scriptNames.length > 0) {
        hints.push(`package.json scripts: ${scriptNames.join(', ')}`);
      }
    }
  } catch {}

  for (const manifest of ['pyproject.toml', 'Cargo.toml', 'go.mod']) {
    const text = await readSafeRepoFile(repoPath, manifest);
    if (text !== null) {
      hints.push(`${manifest} present`);
    }
  }

  return hints.length > 0 ? hints.join('\n').slice(0, MAX_CONTEXT_CHARS) : null;
}

async function gatherRepoContext(
  repoPath: string,
): Promise<
  Extract<CorePullRequestSplitInputs, { status: 'ok' }>['repoContext']
> {
  const [codeowners, prTemplate, contributing, claudeMd, buildTestHint] =
    await Promise.all([
      readOptionalRepoFile(repoPath, [
        '.github/CODEOWNERS',
        'CODEOWNERS',
        'docs/CODEOWNERS',
      ]),
      readOptionalRepoFile(repoPath, [
        '.github/PULL_REQUEST_TEMPLATE.md',
        '.github/pull_request_template.md',
      ]),
      readOptionalRepoFile(repoPath, ['CONTRIBUTING.md']),
      readOptionalRepoFile(repoPath, ['CLAUDE.md']),
      gatherBuildTestHint(repoPath),
    ]);
  return { codeowners, prTemplate, contributing, claudeMd, buildTestHint };
}

export interface SplitPlanningHost {
  dataRoot: string;
  root: WorktreeRootLookup;
  read: (
    read: GitRepositoryRead,
    cwd: string,
    signal: AbortSignal,
  ) => Promise<string>;
  writes: () => GitRepositoryWritePort | undefined;
  reader: () => PrTrackingReader | undefined;
}

export async function prepareSplitInputs(
  host: SplitPlanningHost,
  projectId: string,
  worktreeId: string,
  signal: AbortSignal,
): Promise<CorePullRequestSplitInputs> {
  const tracked = await readWorktreeBaseBranchFromDataRoot(
    host.dataRoot,
    projectId,
    worktreeId,
  );
  if (tracked.isMultiRepo)
    return {
      status: 'refused',
      code: 'multi_repo_unsupported',
      message:
        'Split PR is not supported for multi-repo projects yet. Open the PR from a single-repo worktree to split it.',
    };
  const repo =
    !isBotProjectId(projectId) && (await host.root(projectId, worktreeId));
  const writes = host.writes();
  const reader = host.reader();
  if (!repo || !writes || !reader)
    throw new Error('The Split PR inputs are unavailable.');
  const read = (command: GitRepositoryRead): Promise<string> => {
    signal.throwIfAborted();
    return host.read(command, repo, signal);
  };
  const missingRef = (error: unknown): string => {
    signal.throwIfAborted();
    if (
      error instanceof GitRepositoryReadError &&
      error.code === 'exit_status' &&
      error.exitCode === 1
    )
      return '';
    throw error;
  };
  const branch = (await read({ kind: 'symbolic-head' }).catch(missingRef))
    .trim()
    .replace(/^refs\/heads\//, '');
  if (!branch)
    return {
      status: 'refused',
      code: 'no_open_pr',
      message:
        'Check out a branch with an open pull request before splitting it.',
    };
  const remote = githubRepositoryOfRemote(await read({ kind: 'origin-url' }));
  const snapshot =
    remote &&
    (
      await reader.fetchRepoPrTrackingDataForRemote(remote, branch, {
        priority: 'high',
        signal,
      })
    ).snapshot;
  if (
    !snapshot ||
    (snapshot.pr.state !== 'open' && snapshot.pr.state !== 'draft')
  )
    return {
      status: 'refused',
      code: 'no_open_pr',
      message: `No open pull request was found for branch "${branch}". Open a PR before splitting it.`,
    };
  if (snapshot.pr.isCrossRepository)
    return {
      status: 'refused',
      code: 'fork_pr_unsupported',
      message:
        'The open PR is a fork/cross-repository PR. Split PR only supports PRs whose head branch lives in the same repository as the base.',
    };
  const baseBranch =
    snapshot.branch.baseRefName || tracked.resolvedTrackedBranch;
  if (!baseBranch || !isReviewBranchName(baseBranch))
    return {
      status: 'refused',
      code: 'no_open_pr',
      message: 'Could not determine the base branch of the open pull request.',
    };
  signal.throwIfAborted();
  const refreshed = await writes
    .run({ kind: 'fetch-origin-bounded', prune: true }, repo, undefined, signal)
    .then(
      (output) => output.exitCode === 0,
      () => false,
    );
  const localBaseSha = (
    await read({
      kind: 'origin-ref-object',
      branchRef: `refs/heads/${baseBranch}`,
    })
  ).trim();
  const headSha = (await read({ kind: 'head-commit' })).trim();
  if (headSha !== snapshot.branch.headSha)
    return {
      status: 'refused',
      code: 'head_out_of_sync',
      message: `Local HEAD (${headSha.slice(0, 12)}) does not match the PR head (${snapshot.branch.headSha.slice(0, 12)}). Sync your worktree and push the branch first.`,
    };
  type Containment = 'yes' | 'no' | 'unreadable';
  const containment = (
    ancestor: string,
    descendant: string,
  ): Promise<Containment> =>
    read({ kind: 'split-base-contains', ancestor, descendant }).then(
      (): Containment => 'yes',
      (error: unknown): Containment => {
        signal.throwIfAborted();
        if (
          error instanceof GitRepositoryReadError &&
          error.code === 'exit_status'
        ) {
          if (error.exitCode === 1) return 'no';
          if (error.exitCode === 128) return 'unreadable';
        }
        throw error;
      },
    );
  const recordedBaseSha: unknown = snapshot.branch.baseSha;
  let baseSha = localBaseSha;
  if (
    !refreshed &&
    typeof recordedBaseSha === 'string' &&
    recordedBaseSha !== localBaseSha
  ) {
    const inLocalBase = await containment(recordedBaseSha, localBaseSha);
    if (inLocalBase !== 'yes') {
      if (
        inLocalBase === 'unreadable' ||
        (await containment(recordedBaseSha, headSha)) !== 'yes'
      )
        return {
          status: 'refused',
          code: 'base_not_ancestor',
          message: `origin/${baseBranch} is not an ancestor of the PR head. Rebase onto or merge the base branch first.`,
        };
      baseSha = recordedBaseSha;
    }
  }
  if (
    (
      await read({ kind: 'merge-base', ref: baseSha }).catch(missingRef)
    ).trim() !== baseSha
  )
    return {
      status: 'refused',
      code: 'base_not_ancestor',
      message: `origin/${baseBranch} is not an ancestor of the PR head. Rebase onto or merge the base branch first.`,
    };
  const patch = await read({
    kind: 'split-patch',
    base: baseSha,
    head: headSha,
  });
  const repoContext = await gatherRepoContext(repo);
  if (
    (await read({ kind: 'head-commit' })).trim() !== headSha ||
    (await read({ kind: 'symbolic-head' }).catch(missingRef)).trim() !==
      `refs/heads/${branch}`
  )
    return {
      status: 'refused',
      code: 'head_out_of_sync',
      message: 'The worktree changed while preparing the split. Try again.',
    };
  return {
    status: 'ok',
    originalPr: {
      prNumber: snapshot.pr.number,
      prUrl: snapshot.pr.htmlUrl,
      baseBranch,
      headBranch: snapshot.branch.headRefName,
      headSha,
    },
    baseSha,
    patch,
    repoContext,
    prTitle: snapshot.pr.title,
    prBody: snapshot.pr.body,
  };
}
