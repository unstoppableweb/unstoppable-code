import { randomUUID } from 'node:crypto';
import {
  getGitRequestContext,
  runWithGitRequestContext,
} from '@canopy/desktop-shared/node/git-request-context';
import type {
  ChangedFileInfo,
  TurnDiffData,
  TurnDiffTreeRef,
} from '@canopy/desktop-shared/types';
import { resolveWorktreeCwd } from './resolve-worktree';
import { isMultiRepoWorkspace } from './workspace-registry';
import { listWorkspaceWorktreeRepoEntries } from './worktree-repo-entries';
import {
  captureHeadCommitSha,
  captureWorkingTreeSha,
  diffTreeObjects,
  setGitTreeSnapshotRuntime,
} from './desktop-git-tree-snapshot';
import {
  WORKER_GIT_TURN_REF_MAX_PAIR_START_TREES,
  WorkerGitCheckoutScopeSchema,
  WorkerGitObjectIdSchema,
} from '@canopy/protocol/canopy-core';
import { routeCoreTurnRefPersist } from '../canopy-runtime/daemon-checkout-write-route';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { getResolvedGitExecutableForSpawn } from './git-executable';
import { mapWithConcurrency } from './concurrency';

const REPO_CAPTURE_CONCURRENCY = 4;

export const TURN_START_REF_WAIT_MS = 2_000;

async function mapReposBounded<T, R>(
  repos: readonly T[],
  mapper: (repo: T) => Promise<R>,
): Promise<R[]> {
  const state: { failure?: { reason: unknown } } = {};
  const outcomes = await mapWithConcurrency(
    repos,
    REPO_CAPTURE_CONCURRENCY,
    async (repo): Promise<{ value: R } | undefined> => {
      if (state.failure) {
        return undefined;
      }
      try {
        return { value: await mapper(repo) };
      } catch (reason: unknown) {
        state.failure ??= { reason };
        return undefined;
      }
    },
  );
  if (state.failure) {
    throw state.failure.reason;
  }
  return outcomes.map((outcome): R => {
    if (!outcome) {
      throw new Error('repo capture skipped without a failure');
    }
    return outcome.value;
  });
}

setGitTreeSnapshotRuntime({
  resolveExecutable: () => getResolvedGitExecutableForSpawn(process.env),
  environment: () => process.env,
});

function withTurnDiffGitRequest<T>(callback: () => Promise<T>): Promise<T> {
  return runWithGitRequestContext(
    {
      source: 'turn-diff-capture',
      requestId: getGitRequestContext()?.requestId ?? randomUUID(),
    },
    callback,
  );
}

interface RepoTreeSnapshot {
  repoPath: string;
  treeSha: string;
  repoId?: string;
  repoName?: string;
  headCommitSha?: string;
}

interface TurnStartSnapshot {
  projectId: string;
  worktreeId: string;
  repos: RepoTreeSnapshot[];
  refsRecorded: Promise<boolean>;
}

const turnStartSnapshots = new Map<string, TurnStartSnapshot>();

function summarizeTurnDiff(
  files: ChangedFileInfo[],
  treeRefs: TurnDiffTreeRef[],
): TurnDiffData {
  let totalInsertions = 0;
  let totalDeletions = 0;

  for (const file of files) {
    totalInsertions += file.insertions;
    totalDeletions += file.deletions;
  }

  return {
    files,
    totalInsertions,
    totalDeletions,
    capturedAt: Date.now(),
    treeRefs,
  };
}

function sortChangedFiles(files: ChangedFileInfo[]): ChangedFileInfo[] {
  return [...files].sort((left, right) => {
    const repoComparison = (left.repoName ?? '').localeCompare(
      right.repoName ?? '',
    );
    if (repoComparison !== 0) {
      return repoComparison;
    }
    return left.path.localeCompare(right.path);
  });
}

async function persistTurnRef(
  treeSha: string,
  projectId: string,
  worktreeId: string,
  pairStartTrees?: readonly string[],
  repoId?: string,
): Promise<void> {
  const refused = new CanopyOperationError({
    kind: 'unavailable',
    message: "This turn's snapshot wasn't recorded by the background service.",
    retry: { kind: 'never' },
  });
  const parsedScope = WorkerGitCheckoutScopeSchema.safeParse({
    workspaceId: projectId,
    worktreeId,
    ...(repoId ? { repoId } : {}),
  });
  const treeOk = WorkerGitObjectIdSchema.safeParse(treeSha).success;
  const pairsOk =
    pairStartTrees === undefined ||
    (pairStartTrees.length <= WORKER_GIT_TURN_REF_MAX_PAIR_START_TREES &&
      pairStartTrees.every(
        (tree) => WorkerGitObjectIdSchema.safeParse(tree).success,
      ));
  try {
    if (!(parsedScope.success && treeOk && pairsOk)) throw refused;
    await routeCoreTurnRefPersist(
      {
        scope: parsedScope.data,
        treeSha,
        ...(pairStartTrees?.length
          ? { pairStartTrees: [...pairStartTrees] }
          : {}),
      },
      () => Promise.reject(refused),
    );
  } catch (error) {
    if (error !== refused) throw error;
    // eslint-disable-next-line no-console
    console.warn('[turn-diff-capture] turn ref not written', {
      workspaceId: projectId,
      worktreeId,
      ...(repoId && { repoId }),
      error,
    });
  }
}

class TurnStartRefs {
  private readonly writes: Promise<void>[] = [];
  private deadline: number | undefined;

  async record(write: Promise<void>): Promise<void> {
    this.writes.push(write);
    this.deadline ??= performance.now() + TURN_START_REF_WAIT_MS;
    const remaining = this.deadline - performance.now();
    if (remaining <= 0) {
      write.catch(() => undefined);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, remaining);
    });
    try {
      await Promise.race([write, waited]);
    } finally {
      clearTimeout(timer);
    }
  }

  recorded(): Promise<boolean> {
    return Promise.all(this.writes).then(
      () => true,
      (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error(
          '[turn-diff-capture] failed to record turn start snapshot:',
          error,
        );
        return false;
      },
    );
  }
}

async function captureRepoSnapshot(
  repoPath: string,
  projectId: string,
  worktreeId: string,
  refs: TurnStartRefs,
  repoId?: string,
): Promise<{ treeSha: string; headCommitSha?: string }> {
  const [treeSha, headCommitSha] = await Promise.all([
    captureWorkingTreeSha(repoPath).then(async (tree): Promise<string> => {
      await refs.record(
        persistTurnRef(tree, projectId, worktreeId, undefined, repoId),
      );
      return tree;
    }),
    captureHeadCommitSha(repoPath),
  ]);
  return {
    treeSha,
    ...(headCommitSha ? { headCommitSha } : {}),
  };
}

export function captureTurnStart(
  sessionKey: string,
  projectId: string,
  worktreeId: string,
): Promise<void> {
  return withTurnDiffGitRequest(() =>
    captureTurnStartInContext(sessionKey, projectId, worktreeId),
  );
}

async function captureTurnStartInContext(
  sessionKey: string,
  projectId: string,
  worktreeId: string,
): Promise<void> {
  turnStartSnapshots.delete(sessionKey);
  const refs = new TurnStartRefs();

  try {
    const worktreePath = resolveWorktreeCwd(projectId, worktreeId);
    if (!isMultiRepoWorkspace(projectId)) {
      const snapshot = await captureRepoSnapshot(
        worktreePath,
        projectId,
        worktreeId,
        refs,
      );
      turnStartSnapshots.set(sessionKey, {
        projectId,
        worktreeId,
        repos: [{ repoPath: worktreePath, ...snapshot }],
        refsRecorded: refs.recorded(),
      });
      return;
    }

    const repoEntries = await listWorkspaceWorktreeRepoEntries(
      projectId,
      worktreePath,
    );
    const repos = await mapReposBounded(
      repoEntries,
      async (entry): Promise<RepoTreeSnapshot> => {
        const snapshot = await captureRepoSnapshot(
          entry.repoPath,
          projectId,
          worktreeId,
          refs,
          entry.repoId,
        );
        return {
          repoPath: entry.repoPath,
          repoId: entry.repoId,
          repoName: entry.repoName,
          ...snapshot,
        };
      },
    );

    turnStartSnapshots.set(sessionKey, {
      projectId,
      worktreeId,
      repos,
      refsRecorded: refs.recorded(),
    });
  } catch (error: unknown) {
    turnStartSnapshots.delete(sessionKey);
    // eslint-disable-next-line no-console
    console.error(
      '[turn-diff-capture] failed to capture turn start snapshot:',
      error,
    );
  }
}

const endCaptureTails = new Map<string, Promise<TurnEndDiffs | null>>();
const lastEndTrees = new WeakMap<TurnStartSnapshot, Map<string, string>>();

export interface EndedTurn {
  userMessageId: string;
  wakeTurnId?: string;
}

interface TurnEndDiffs {
  turn: TurnDiffData;
  sinceLastEnd?: TurnDiffData;
}

function captureTurnEndAndDiffs(
  sessionKey: string,
  endedTurn?: EndedTurn,
): Promise<TurnEndDiffs | null> {
  const startSnapshot = turnStartSnapshots.get(sessionKey);
  const previous = endCaptureTails.get(sessionKey) ?? Promise.resolve(null);
  const endTrees = startSnapshot
    ? withTurnDiffGitRequest(() =>
        mapReposBounded(startSnapshot.repos, (repo) =>
          captureWorkingTreeSha(repo.repoPath),
        ),
      )
    : Promise.resolve([]);
  endTrees.catch(() => undefined);
  const capture = previous.then(() =>
    startSnapshot
      ? withTurnDiffGitRequest(() =>
          diffAgainstTurnStart(startSnapshot, endTrees, endedTurn),
        )
      : null,
  );
  endCaptureTails.set(sessionKey, capture);
  void capture.then(() => {
    if (endCaptureTails.get(sessionKey) === capture)
      endCaptureTails.delete(sessionKey);
  });
  return capture;
}

export async function captureTurnEndAndDiff(
  sessionKey: string,
  endedTurn?: EndedTurn,
): Promise<TurnDiffData | null> {
  return (await captureTurnEndAndDiffs(sessionKey, endedTurn))?.turn ?? null;
}

async function diffAgainstTurnStart(
  startSnapshot: TurnStartSnapshot,
  capturedEndTrees: Promise<readonly string[]>,
  endedTurn: EndedTurn | undefined,
): Promise<TurnEndDiffs | null> {
  const previousEnds = lastEndTrees.get(startSnapshot);
  try {
    const endTrees = await capturedEndTrees;
    if (!(await startSnapshot.refsRecorded))
      throw new Error('the turn start snapshot was not recorded');
    const ends = startSnapshot.repos.map((repo, index) => {
      const endTree = endTrees[index];
      if (endTree === undefined)
        throw new Error('a repo has no turn end snapshot');
      return { repo, endTree };
    });
    const results = await mapReposBounded(
      ends,
      async ({
        repo,
        endTree,
      }): Promise<{
        files: ChangedFileInfo[];
        treeRef: TurnDiffTreeRef;
        since?: { files: ChangedFileInfo[]; treeRef: TurnDiffTreeRef };
      }> => {
        const previousEnd = previousEnds?.get(repo.repoPath);
        await persistTurnRef(
          endTree,
          startSnapshot.projectId,
          startSnapshot.worktreeId,
          previousEnd === undefined
            ? [repo.treeSha]
            : [repo.treeSha, previousEnd],
          repo.repoId,
        );
        const label = (file: ChangedFileInfo): ChangedFileInfo => ({
          ...file,
          ...(repo.repoId ? { repoId: repo.repoId } : {}),
          ...(repo.repoName ? { repoName: repo.repoName } : {}),
        });
        const treeRef: TurnDiffTreeRef = {
          startTree: repo.treeSha,
          endTree,
          ...(repo.repoId ? { repoId: repo.repoId } : {}),
          ...(repo.headCommitSha
            ? { startHeadCommitSha: repo.headCommitSha }
            : {}),
        };
        const files = await diffTreeObjects(
          repo.repoPath,
          repo.treeSha,
          endTree,
        );
        const since =
          previousEnd === undefined
            ? undefined
            : {
                files: (
                  await diffTreeObjects(repo.repoPath, previousEnd, endTree)
                ).map(label),
                treeRef: {
                  startTree: previousEnd,
                  endTree,
                  ...(repo.repoId ? { repoId: repo.repoId } : {}),
                },
              };
        return {
          files: files.map(label),
          treeRef,
          ...(since === undefined ? {} : { since }),
        };
      },
    );

    lastEndTrees.set(
      startSnapshot,
      new Map(
        startSnapshot.repos.map((repo, index): [string, string] => [
          repo.repoPath,
          results[index]?.treeRef.endTree ?? repo.treeSha,
        ]),
      ),
    );
    const treeRefs = results.map((r) => r.treeRef);
    const files = sortChangedFiles(results.flatMap((r) => r.files));
    const since = results.flatMap((r) => (r.since ? [r.since] : []));
    return {
      turn: summarizeTurnDiff(files, treeRefs),
      ...(since.length === 0
        ? {}
        : {
            sinceLastEnd: summarizeTurnDiff(
              sortChangedFiles(since.flatMap((r) => r.files)),
              since.map((r) => r.treeRef),
            ),
          }),
    };
  } catch (error: unknown) {
    lastEndTrees.delete(startSnapshot);
    // eslint-disable-next-line no-console
    console.error(
      '[turn-diff-capture] failed to capture turn end diff:',
      endedTurn ?? 'unattributed turn',
      error,
    );
    return null;
  }
}
