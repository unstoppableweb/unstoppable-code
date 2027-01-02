import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  memberCheckoutFolder,
  memberFolderExists,
  readRecordedCheckouts,
  sharedFolderRepoRemovalMessage,
  type MemberCheckoutRepo,
  type RecordedCheckout,
} from '@canopy/core-runtime/node/workspace/member-checkouts';

export {
  memberCheckoutRepairTargets,
  type MemberCheckoutRepairTarget,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
export { memberFolderExists, sharedFolderRepoRemovalMessage };
import { anotherWorktreeHasCheckout } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { getWorkspaceWorktreeReposDir } from './paths';
import { isErrnoException } from './type-guards';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';

export function memberCheckoutRowReader(
  workspaceId: string,
  worktreeId: string,
): () => Promise<WorktreeData | undefined> {
  let row: Promise<WorktreeData | undefined> | undefined;
  return () =>
    (row ??= readWorkspaceWorktrees(workspaceId, {
      persistRemovalCleanup: false,
    })
      .then((rows) => rows.find((worktree) => worktree.uuid === worktreeId))
      .catch(() => undefined));
}

export async function resolveMemberCheckoutPath(
  workspaceId: string,
  worktreeId: string,
  repoId: string,
  readConfiguredRepos: () => Promise<readonly MemberCheckoutRepo[]>,
  readRow: () => Promise<WorktreeData | undefined> = memberCheckoutRowReader(
    workspaceId,
    worktreeId,
  ),
): Promise<string> {
  const configuredRepos = await readConfiguredRepos().catch(
    (): readonly MemberCheckoutRepo[] => [],
  );
  const reposDir = getWorkspaceWorktreeReposDir(workspaceId, worktreeId);
  return join(
    reposDir,
    await memberCheckoutFolder(
      configuredRepos,
      repoId,
      async () => readRecordedCheckouts((await readRow())?.creation),
      memberFolderExists(() => reposDir),
    ),
  );
}

export type StaleCheckoutUse =
  | { kind: 'unused' }
  | { kind: 'shared' }
  | { kind: 'used'; memberName: string }
  | { kind: 'unknown'; reason: string; cause: unknown };

export async function staleCheckoutUse(
  workspaceId: string,
  worktreeId: string,
  dirName: string,
): Promise<StaleCheckoutUse> {
  try {
    const { worktrees, complete } = await readRowsStrictly(workspaceId);
    if (anotherWorktreeHasCheckout(worktrees, worktreeId))
      return { kind: 'shared' };
    if (!complete)
      throw new UnreadForCheckoutUse(
        'a row of the worktree list is unreadable',
      );
    const member = await memberReadingStaleCheckout(
      workspaceId,
      worktreeId,
      dirName,
      worktrees,
    );
    return member
      ? { kind: 'used', memberName: member.name }
      : { kind: 'unused' };
  } catch (error) {
    return {
      kind: 'unknown',
      reason: error instanceof Error ? error.message : String(error),
      cause: error instanceof UnreadForCheckoutUse ? error.detail : error,
    };
  }
}

class UnreadForCheckoutUse extends Error {
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

async function memberReadingStaleCheckout(
  workspaceId: string,
  worktreeId: string,
  dirName: string,
  worktrees: readonly WorktreeData[],
): Promise<{ name: string } | undefined> {
  const settings = await readWorkspaceConfigDetailed(workspaceId).catch(
    (cause: unknown) => {
      throw new UnreadForCheckoutUse('project settings are unreadable', cause);
    },
  );
  if (settings.authority === 'unreadable')
    throw new UnreadForCheckoutUse(
      'project settings are unreadable',
      settings.unserved,
    );
  const configured = settings.config.repos;
  const creation = worktrees.find(({ uuid }) => uuid === worktreeId)?.creation;
  const recorded = readRecordedCheckouts(creation);
  const readRecorded = (): Promise<RecordedCheckout[] | undefined> =>
    recorded === undefined && creation !== undefined
      ? Promise.reject(
          new UnreadForCheckoutUse(
            "the worktree's creation record is unreadable",
          ),
        )
      : Promise.resolve(recorded);
  const reposDir = getWorkspaceWorktreeReposDir(workspaceId, worktreeId);
  const exists = (name: string): Promise<boolean> =>
    lstat(join(reposDir, name)).then(
      () => true,
      (error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return false;
        throw error;
      },
    );
  for (const member of configured) {
    if (member.id === dirName) continue;
    const memberDirName = await memberCheckoutFolder(
      configured,
      member.id,
      readRecorded,
      exists,
    );
    if (memberDirName === dirName) return member;
  }
  return undefined;
}

async function readRowsStrictly(
  workspaceId: string,
): Promise<{ worktrees: readonly WorktreeData[]; complete: boolean }> {
  const list = await readWorkspaceWorktreesDetailed(workspaceId, {
    persistRemovalCleanup: false,
  }).catch((cause: unknown) => {
    throw new UnreadForCheckoutUse('the worktree list is unreadable', cause);
  });
  if (list.authority === 'unreadable')
    throw new UnreadForCheckoutUse(
      'the worktree list is unreadable',
      list.unserved,
    );
  return {
    worktrees: list.worktrees,
    complete: list.authority !== 'partial',
  };
}
