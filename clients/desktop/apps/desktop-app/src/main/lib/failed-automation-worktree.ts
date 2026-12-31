import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';
import { isAutoArchiveRuntimeBusy } from './auto-archive';
import { getHeadCommitSha } from './git';
import { getWorktreeDir, getWorkspaceWorktreeReposDir } from './paths';
import { isErrnoException } from './type-guards';
import { readWorkspaceWorktreesDetailed } from './workspace-persistence';
import { WorktreeArchiveRefusedError } from './worktree-archive-refusal';
import { isWorktreeGitSetupPending } from './worktree-git-setup';
import { isUntouchedCheckout } from './worktree-source-classification';

function keepWorktree(): never {
  throw new WorktreeArchiveRefusedError(
    'busy',
    'Cannot rule out personal work in the scheduled worktree.',
  );
}

async function directoryPresent(path: string): Promise<boolean> {
  const stat = await lstat(path).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && !stat.isDirectory()) keepWorktree();
  return stat !== null;
}

async function assertCleanCheckouts(
  workspaceId: string,
  row: WorktreeData,
  multi: boolean,
  startCommits: ReadonlyMap<string, string>,
): Promise<void> {
  const root = getWorktreeDir(workspaceId, row.uuid);
  if (!(await directoryPresent(root))) return;
  const paths = new Set(
    row.creation?.checkouts.map(({ checkoutPath }) => checkoutPath),
  );
  if (paths.has(root)) {
    if (!(await isUntouchedCheckout(root, startCommits.get(root), multi)))
      keepWorktree();
  } else if (!multi || (await readdir(root)).some((name) => name !== 'repos')) {
    keepWorktree();
  }
  if (!multi) return;
  const repos = getWorkspaceWorktreeReposDir(workspaceId, row.uuid);
  if (!(await directoryPresent(repos))) return;
  for (const entry of await readdir(repos, { withFileTypes: true })) {
    const path = join(repos, entry.name);
    if (
      !entry.isDirectory() ||
      !paths.has(path) ||
      !(await isUntouchedCheckout(path, startCommits.get(path), false))
    )
      keepWorktree();
  }
}

export async function readWorktreeStart(
  workspaceId: string,
  worktreeId: string,
  createdAt: ReadonlyMap<string, string>,
  reusesBranch: boolean,
): Promise<{
  expectedCreatedAt?: string;
  checkoutStartCommits?: ReadonlyMap<string, string>;
}> {
  const { worktrees } = await readWorkspaceWorktreesDetailed(workspaceId, {
    persistRemovalCleanup: false,
  });
  const row = worktrees.find((entry) => entry.uuid === worktreeId);
  if (!row) return {};
  const checkoutStartCommits = new Map(createdAt);
  if (reusesBranch)
    for (const { checkoutPath } of row.creation?.checkouts ?? []) {
      const commit = await getHeadCommitSha(checkoutPath);
      if (commit) checkoutStartCommits.set(checkoutPath, commit);
    }
  return { expectedCreatedAt: row.createdAt, checkoutStartCommits };
}

export async function assertUntouchedAutomationWorktree(
  {
    workspaceId,
    worktreeId,
    expectedCreatedAt,
    checkoutStartCommits,
  }: {
    workspaceId: string;
    worktreeId: string;
    expectedCreatedAt?: string;
    checkoutStartCommits?: ReadonlyMap<string, string>;
  },
  kind: 'single-repo' | 'multi-repo',
): Promise<() => Promise<void>> {
  const list = await readWorkspaceWorktreesDetailed(workspaceId, {
    persistRemovalCleanup: false,
  });
  const row = list.worktrees.find((entry) => entry.uuid === worktreeId);
  if (
    list.authority !== 'ok' ||
    !row ||
    row.createdAt !== expectedCreatedAt ||
    !row.creation ||
    !checkoutStartCommits ||
    isWorktreeGitSetupPending(workspaceId, worktreeId)
  )
    keepWorktree();

  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime) keepWorktree();
  const state = (
    await Promise.race([
      runtime.queryChatStateForLegacyIpc(
        { scope: { workspaceId, worktreeId } },
        { caller: desktopChatReader('failed-automation-worktree') },
      ),
      new Promise<undefined>((resolve) => {
        AbortSignal.timeout(5_000).addEventListener(
          'abort',
          () => resolve(undefined),
          { once: true },
        );
      }),
    ])
  )?.legacyResult;
  if (
    !state ||
    state.recoveryError !== undefined ||
    state.tabsFile.tabs.length ||
    state.archives.length ||
    state.tabsFile.pendingQuestions?.length ||
    state.queue.some(({ queue }) => queue.length) ||
    Object.keys(state.runtimeByChatId).length
  )
    keepWorktree();

  if (
    await isAutoArchiveRuntimeBusy({
      surface: kind,
      workspaceId,
      workspaceName: workspaceId,
      targetId: worktreeId,
      targetName: row.displayName,
      createdAt: row.createdAt,
      inactivityDays: 0,
      worktree: row,
    })
  )
    keepWorktree();
  const recheck = (): Promise<void> =>
    assertCleanCheckouts(
      workspaceId,
      row,
      kind === 'multi-repo',
      checkoutStartCommits,
    );
  await recheck();
  return recheck;
}
