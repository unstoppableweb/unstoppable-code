import { isAbsolute, join, resolve } from 'node:path';
import type { WorkerGitWorktreeHealthCode } from '@canopy/protocol/canopy-core';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import { isUnreadablePathError } from '../filesystem/unreadable-path-error';
import {
  memberCheckoutDirName,
  presentMemberCheckoutDirName,
  readRecordedCheckouts,
} from '../workspace/member-checkouts';

export interface WorktreeHealthRepoIssue {
  repoId: string;
  repoName: string;
  repoPath: string;
  code: WorkerGitWorktreeHealthCode;
  message: string;
  gitError?: string;
}

export interface WorktreeHealthIssue {
  status: 'broken';
  code: WorkerGitWorktreeHealthCode;
  message: string;
  checkedAt: string;
  worktreePath: string;
  gitError?: string;
  repoIssues?: WorktreeHealthRepoIssue[];
}

export interface WorktreeHealthRepoEntry {
  repoId: string;
  repoName: string;
  repoPath: string;
}

export interface WorktreeHealthPathKind {
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface WorktreeHealthWorkspace {
  readonly type: string;
  readonly repos: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly repoPath: string | null;
  }>;
  readonly hasSourceRepository: boolean;
}

export interface WorktreeHealthSources {
  readonly worktreePath: string;
  readWorkspace(): Promise<WorktreeHealthWorkspace>;
  listRepositoryEntries(): Promise<readonly WorktreeHealthRepoEntry[]>;
  readWorktreeRow(): Promise<WorktreeHealthRow | undefined>;
  stat(path: string): Promise<WorktreeHealthPathKind>;
  lstat(path: string): Promise<WorktreeHealthPathKind>;
  readText(path: string): Promise<string>;
  confirmWorkTree(path: string): Promise<string>;
  now(): Date;
}

export interface WorktreeHealthRow {
  readonly includedRepoIds?: unknown;
  readonly creation?: unknown;
}

interface RepoHealthFailure {
  ok: false;
  code: WorkerGitWorktreeHealthCode;
  message: string;
  gitError?: string;
  shouldConfirmWithGit?: boolean;
}

type RepoHealthResult = { ok: true } | RepoHealthFailure;

const MESSAGES: Record<WorkerGitWorktreeHealthCode, string> = {
  'missing-worktree-path': 'Worktree directory does not exist.',
  'missing-git-metadata': 'Git metadata is missing for this worktree.',
  'invalid-git-worktree':
    'Git metadata for this worktree is incomplete or points to a missing location.',
  'missing-repository': 'One or more repositories in this project are missing.',
  'git-error': 'Git could not validate this worktree.',
  unreadable: 'This worktree could not be read.',
};

function failure(
  code: WorkerGitWorktreeHealthCode,
  details: { gitError?: string; shouldConfirmWithGit?: boolean } = {},
): RepoHealthFailure {
  return { ok: false, code, message: MESSAGES[code], ...details };
}

export function parseGitDirectoryFile(
  raw: string,
  repoPath: string,
): string | null {
  const value = /^gitdir:\s*(.+)\s*$/m.exec(raw)?.[1];
  return value ? (isAbsolute(value) ? value : resolve(repoPath, value)) : null;
}

type Probe<T> =
  | { kind: 'present'; value: T }
  | { kind: 'absent' }
  | { kind: 'unreadable' };

async function probe<T>(read: Promise<T>): Promise<Probe<T>> {
  try {
    return { kind: 'present', value: await read };
  } catch (error) {
    return { kind: isUnreadablePathError(error) ? 'unreadable' : 'absent' };
  }
}

async function inspectGitMetadata(
  sources: WorktreeHealthSources,
  repoPath: string,
): Promise<RepoHealthResult> {
  const dirStat = await probe(sources.stat(repoPath));
  if (dirStat.kind === 'unreadable') return failure('unreadable');
  if (dirStat.kind === 'absent' || !dirStat.value.isDirectory())
    return failure('missing-worktree-path');

  const dotGitPath = join(repoPath, '.git');
  const dotGitStat = await probe(sources.lstat(dotGitPath));
  if (dotGitStat.kind === 'unreadable') return failure('unreadable');
  if (dotGitStat.kind === 'absent') return failure('missing-git-metadata');
  if (!dotGitStat.value.isFile())
    return failure('invalid-git-worktree', { shouldConfirmWithGit: true });

  const rawRead = await probe(sources.readText(dotGitPath));
  if (rawRead.kind === 'unreadable') return failure('unreadable');
  const raw = rawRead.kind === 'present' ? rawRead.value : '';
  const gitDir = parseGitDirectoryFile(raw, repoPath);
  if (!gitDir) return failure('invalid-git-worktree');
  const gitDirStat = await probe(sources.stat(gitDir));
  if (gitDirStat.kind === 'unreadable') return failure('unreadable');
  if (gitDirStat.kind === 'absent')
    return failure('invalid-git-worktree', {
      gitError: `Missing gitdir target: ${gitDir}`,
    });
  if (!gitDirStat.value.isDirectory())
    return failure('invalid-git-worktree', {
      gitError: `Invalid gitdir target: ${gitDir}`,
      shouldConfirmWithGit: true,
    });
  return failure('invalid-git-worktree', { shouldConfirmWithGit: true });
}

async function confirmWithGit(
  sources: WorktreeHealthSources,
  repoPath: string,
): Promise<RepoHealthResult> {
  try {
    const stdout = await sources.confirmWorkTree(repoPath);
    return stdout.trim() === 'true'
      ? { ok: true }
      : failure('invalid-git-worktree');
  } catch (error) {
    return failure('git-error', {
      gitError: error instanceof Error ? error.message : String(error),
    });
  }
}

async function validateRepoPath(
  sources: WorktreeHealthSources,
  repoPath: string,
): Promise<RepoHealthResult> {
  const result = await inspectGitMetadata(sources, repoPath);
  if (result.ok || !result.shouldConfirmWithGit) return result;
  return confirmWithGit(sources, repoPath);
}

function toRepoIssue(
  entry: WorktreeHealthRepoEntry,
  result: RepoHealthFailure,
): WorktreeHealthRepoIssue {
  return {
    repoId: entry.repoId,
    repoName: entry.repoName,
    repoPath: entry.repoPath,
    code: result.code,
    message: result.message,
    gitError: result.gitError,
  };
}

function createIssue(
  sources: WorktreeHealthSources,
  params: {
    code: WorkerGitWorktreeHealthCode;
    gitError?: string;
    repoIssues?: WorktreeHealthRepoIssue[];
  },
): WorktreeHealthIssue {
  return {
    status: 'broken',
    code: params.code,
    message: MESSAGES[params.code],
    checkedAt: sources.now().toISOString(),
    worktreePath: sources.worktreePath,
    gitError: params.gitError,
    repoIssues: params.repoIssues,
  };
}

function aggregateRepoIssues(
  sources: WorktreeHealthSources,
  repoIssues: WorktreeHealthRepoIssue[],
): WorktreeHealthIssue | null {
  if (repoIssues.length === 0) return null;
  const firstIssue = repoIssues[0];
  const code = repoIssues.some((issue) => issue.code === 'missing-repository')
    ? 'missing-repository'
    : (firstIssue?.code ?? 'git-error');
  const onlyIssue = repoIssues.length === 1 ? firstIssue : undefined;
  return createIssue(sources, {
    code,
    gitError: onlyIssue?.gitError,
    repoIssues,
  });
}

async function collectRepoIssues(
  sources: WorktreeHealthSources,
  workspace: WorktreeHealthWorkspace,
): Promise<WorktreeHealthRepoIssue[]> {
  const { worktreePath } = sources;
  const repoIssues: WorktreeHealthRepoIssue[] = [];
  let entries: readonly WorktreeHealthRepoEntry[] = [];
  let listingUnreadable = false;
  try {
    entries = await sources.listRepositoryEntries();
  } catch (error) {
    if (!isUnreadablePathError(error)) throw error;
    listingUnreadable = true;
  }
  const presentRepoIds = new Set(entries.map((entry) => entry.repoId));
  const row = await sources.readWorktreeRow().catch(() => undefined);
  const includedRepoIds =
    Array.isArray(row?.includedRepoIds) &&
    row.includedRepoIds.every((id) => typeof id === 'string')
      ? new Set<string>(row.includedRepoIds)
      : null;
  const isExpected = (repoId: string): boolean =>
    !includedRepoIds || includedRepoIds.has(repoId);
  const recorded = readRecordedCheckouts(row?.creation);
  const groupable = workspace.repos.flatMap(({ id, repoPath }) =>
    repoPath === null ? [] : [{ id, repoPath }],
  );
  const recordedDirs = new Map<string, string>();
  if (recorded !== undefined) {
    const found = new Map<string, Promise<boolean>>();
    const exists = (dirName: string): Promise<boolean> => {
      let present = found.get(dirName);
      if (present === undefined) {
        present = sources.lstat(join(worktreePath, 'repos', dirName)).then(
          () => true,
          () => false,
        );
        found.set(dirName, present);
      }
      return present;
    };
    for (const { id } of workspace.repos)
      recordedDirs.set(
        id,
        await presentMemberCheckoutDirName(
          workspace.repos,
          id,
          recorded,
          exists,
        ),
      );
  }
  const checkoutDirOf = (repoId: string): string =>
    recordedDirs.get(repoId) ?? memberCheckoutDirName(groupable, repoId);
  const acceptedDirsOf = (repoId: string): string[] =>
    recorded === undefined
      ? [repoId, checkoutDirOf(repoId)]
      : [checkoutDirOf(repoId)];
  const expectedCheckoutDirs = new Set(
    workspace.repos
      .filter((configured) => isExpected(configured.id))
      .flatMap((configured) => acceptedDirsOf(configured.id)),
  );

  for (const configured of workspace.repos) {
    const checkoutDir = checkoutDirOf(configured.id);
    if (
      isExpected(configured.id) &&
      !acceptedDirsOf(configured.id).some((dir) => presentRepoIds.has(dir))
    )
      repoIssues.push({
        repoId: configured.id,
        repoName: configured.name || configured.id,
        repoPath: join(worktreePath, 'repos', checkoutDir),
        code: listingUnreadable ? 'unreadable' : 'missing-repository',
        message: listingUnreadable
          ? 'Repository directory could not be read.'
          : 'Repository directory is missing from this worktree.',
      });
  }

  for (const entry of entries) {
    if (
      entry.repoId === WORKSPACE_ROOT_REPO_ID ||
      !(isExpected(entry.repoId) || expectedCheckoutDirs.has(entry.repoId))
    )
      continue;
    const result = await validateRepoPath(sources, entry.repoPath);
    if (!result.ok) repoIssues.push(toRepoIssue(entry, result));
  }

  if (workspace.hasSourceRepository) {
    const result = await validateRepoPath(sources, worktreePath);
    if (!result.ok)
      repoIssues.push(
        toRepoIssue(
          {
            repoId: WORKSPACE_ROOT_REPO_ID,
            repoName: WORKSPACE_ROOT_REPO_NAME,
            repoPath: worktreePath,
          },
          result,
        ),
      );
  }
  return repoIssues;
}

export async function inspectWorktreeHealth(
  sources: WorktreeHealthSources,
): Promise<WorktreeHealthIssue | null> {
  const workspace = await sources.readWorkspace();

  if (workspace.type === 'single-repo') {
    const result = await validateRepoPath(sources, sources.worktreePath);
    if (result.ok) return null;
    return createIssue(sources, {
      code: result.code,
      gitError: result.gitError,
    });
  }

  const rootStat = await probe(sources.stat(sources.worktreePath));
  if (rootStat.kind === 'unreadable')
    return createIssue(sources, { code: 'unreadable' });
  if (rootStat.kind === 'absent' || !rootStat.value.isDirectory())
    return createIssue(sources, { code: 'missing-worktree-path' });

  return aggregateRepoIssues(
    sources,
    await collectRepoIssues(sources, workspace),
  );
}
