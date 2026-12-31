import { lstat, readlink, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { reverseMovedCheckouts } from './adhoc-combine-core';
import {
  discardSetAside,
  dropCombineJournal,
  putBackSetAside,
  readCombineJournals,
  type CombineJournal,
} from './combine-set-aside';
import { logMainProcessWarn } from './main-process-logging';
import { readWorkspaceWorktreesDetailed } from './workspace-persistence';

type Side = Pick<
  CombineJournal['consumed'][number],
  'workspaceId' | 'worktreeId'
>;

async function readRows(
  workspaceId: string,
  mayBeAbsent: boolean,
): Promise<WorktreeData[]> {
  const { authority, worktrees } = await readWorkspaceWorktreesDetailed(
    workspaceId,
    { persistRemovalCleanup: false, includeRecentlyRemoved: true },
  );
  if (authority === 'ok') return worktrees;
  if (authority === 'absent' && mayBeAbsent) return [];
  throw new Error(`The worktree list is ${authority}`);
}

async function isRecorded({
  destination,
  consumed,
}: CombineJournal): Promise<boolean> {
  const transition = (await readRows(destination.workspaceId, true)).find(
    ({ uuid }) => uuid === destination.worktreeId,
  )?.adhocTransitionSource;
  if (!transition) return false;
  const joined = transition.joinedWorktreeMigration;
  return consumed.every(
    ({ workspaceId, worktreeId }) =>
      (transition.sourceWorkspaceId === workspaceId &&
        transition.sourceWorktreeId === worktreeId) ||
      (joined?.workspaceId === workspaceId && joined.worktreeId === worktreeId),
  );
}

async function howFarItGot(
  journal: CombineJournal,
): Promise<'finished' | 'interrupted' | 'waiting'> {
  if (journal.finished) return 'finished';
  let listed = 0;
  for (const { workspaceId, worktreeId, createdAt } of journal.consumed)
    if (
      (await readRows(workspaceId, false)).some(
        (row) => row.uuid === worktreeId && row.createdAt === createdAt,
      )
    )
      listed += 1;
  if (await isRecorded(journal)) return listed === 0 ? 'finished' : 'waiting';
  return listed === journal.consumed.length ? 'interrupted' : 'waiting';
}

async function removeOwnLink(path: string, target: string): Promise<void> {
  const entry = await lstat(path).catch(() => null);
  if (
    entry?.isSymbolicLink() &&
    resolve(dirname(path), await readlink(path)) === resolve(target)
  )
    await rm(path, { force: true });
}

async function takeBack(journal: CombineJournal): Promise<unknown[]> {
  const { destination, folders, moved } = journal;
  const errors: unknown[] = [];
  const roots = folders.filter(({ isRoot }) => isRoot);
  for (const { path } of roots) await removeOwnLink(path, destination.root);
  for (const { oldPath, newPath } of moved)
    await removeOwnLink(oldPath, newPath);
  for (const root of roots) await putBackSetAside(root, errors);
  await reverseMovedCheckouts(moved, errors);
  for (const folder of folders.filter(({ isRoot }) => !isRoot).reverse())
    await putBackSetAside(folder, errors);
  return errors;
}

export async function settleSetAsides(only?: Side): Promise<{
  restored: Side[];
  waiting: Side[];
}> {
  const restored: Side[] = [];
  const waiting: Side[] = [];
  const journals = await readCombineJournals().catch((error: unknown) => {
    logMainProcessWarn("[combine] Couldn't read the combine records", {
      error,
    });
    return [];
  });
  for (const { id, journal } of journals) {
    const { destination, consumed } = journal;
    if (
      only &&
      (only.workspaceId !== destination.workspaceId ||
        only.worktreeId !== destination.worktreeId)
    )
      continue;
    try {
      const state = await howFarItGot(journal);
      if (state === 'finished') {
        await discardSetAside(id, journal);
        continue;
      }
      if (state === 'waiting' || only) {
        waiting.push(...consumed);
        continue;
      }
      const errors = await takeBack(journal);
      if (errors.length > 0)
        throw new AggregateError(
          errors,
          errors
            .map((error) =>
              error instanceof Error ? error.message : String(error),
            )
            .join('; '),
        );
      await dropCombineJournal(id);
      restored.push(...consumed);
    } catch (error) {
      waiting.push(...consumed);
      logMainProcessWarn('[combine] An interrupted combine was left alone', {
        id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { restored, waiting };
}
