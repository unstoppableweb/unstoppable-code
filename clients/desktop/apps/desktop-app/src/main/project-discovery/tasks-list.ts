import {
  incompatibleTaskFilter,
  type ProjectTaskRow,
  type ProjectType,
  type ProjectsListTasksAction,
} from '@canopy/desktop-shared/lib/project-discovery';
import type {
  CoworkWorkEntryData,
  TaskCreator,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { readTaskCreator } from '@canopy/desktop-shared/lib/task-creator';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/desktop-shared/types';
import type { ProjectDiscoveryCaller } from './index';
import { DiscoveryError } from './errors';
import { requireAuthorizedProject } from './owner-policy';
import { readProjectEntries, readProjectWorktrees } from './sources';
import { readTasksRunningChats, type TaskRunningChats } from './runtime-state';

export async function listTaskRows(
  action: ProjectsListTasksAction,
  caller: ProjectDiscoveryCaller,
): Promise<{ projectType: ProjectType; items: ProjectTaskRow[] }> {
  const project = await requireAuthorizedProject(action.projectId, caller);
  const projectType: ProjectType = project.type;
  assertSupportedFilters(action, projectType);
  assertProjectAvailable(project.readiness);

  if (projectType === 'cowork') {
    const entries = (await readProjectEntries(project.projectId)).entries;
    const candidates = entries
      .filter((entry) => entry.id !== COWORK_HOME_WORKTREE_ID)
      .map((entry) => ({ entry, row: workEntryBase(project.projectId, entry) }))
      .filter(({ entry, row }) =>
        matchesTaskFilters(action, row, projectType, entry.id),
      );
    return {
      projectType,
      items: await withRunningChats(
        action,
        project.projectId,
        candidates.map(({ entry, row }) => ({ taskId: entry.id, row })),
      ),
    };
  }

  const worktrees = await readProjectWorktrees(project.projectId);
  const candidates = worktrees
    .filter(isDiscoverableWorktree)
    .map((worktree) => ({
      worktree,
      row: worktreeBase(project.projectId, worktree),
    }))
    .filter(({ worktree, row }) =>
      matchesTaskFilters(action, row, projectType, worktree.branchName),
    );
  return {
    projectType,
    items: await withRunningChats(
      action,
      project.projectId,
      candidates.map(({ worktree, row }) => ({ taskId: worktree.uuid, row })),
    ),
  };
}

/**
 * CAN-10115: add each row's chat count and running state, read through the
 * route that serves chat state, and apply the `hasRunningChats` filter.
 */
export async function withRunningChats<Row extends object>(
  action: { readonly hasRunningChats?: boolean },
  projectId: string,
  rows: ReadonlyArray<{ readonly taskId: string; readonly row: Row }>,
): Promise<Array<Row & TaskRunningChats>> {
  const chats = await readTasksRunningChats(
    projectId,
    rows.map(({ taskId }) => taskId),
  );
  const items: Array<Row & TaskRunningChats> = [];
  for (const [index, { row }] of rows.entries()) {
    const facts = chats[index];
    // One answer per row, in order; a missing one is never shown as unknown.
    if (!facts)
      throw new DiscoveryError(
        'execution_failed',
        'Chat state could not be read.',
      );
    if (
      action.hasRunningChats !== undefined &&
      action.hasRunningChats !== facts.hasRunningChats
    )
      continue;
    items.push({ ...row, ...facts });
  }
  return items;
}

function assertSupportedFilters(
  action: ProjectsListTasksAction,
  projectType: ProjectType,
): void {
  if (action.retentionStates.includes('archived'))
    throw new DiscoveryError(
      'unsupported_filter',
      'Archived task listing is not supported.',
    );
  const incompatible = incompatibleTaskFilter(action, projectType);
  if (incompatible) throw new DiscoveryError('invalid_payload', incompatible);
}

function assertProjectAvailable(
  readiness: 'ready' | 'pending' | 'unavailable',
): void {
  if (readiness === 'unavailable')
    throw new DiscoveryError(
      'execution_failed',
      'Project inventory could not be read.',
    );
}

/** BOTS-21: only a well-formed stored creator reaches a task row. */
function creatorField(value: unknown): { createdBy?: TaskCreator } {
  const createdBy = readTaskCreator(value);
  return createdBy ? { createdBy } : {};
}

function worktreeBase(
  projectId: string,
  worktree: WorktreeData,
): ProjectTaskRow {
  return {
    projectId,
    taskId: worktree.uuid,
    ...(worktree.uuid !== undefined ? { uuid: worktree.uuid } : {}),
    ...(worktree.displayName !== undefined
      ? { displayName: worktree.displayName }
      : {}),
    title: worktree.label ?? worktree.branchName,
    status: worktree.status ?? 'active',
    retentionState: 'retained',
    createdAt: worktree.createdAt,
    ...(worktree.lastTouchedAt
      ? { lastActivityAt: worktree.lastTouchedAt }
      : {}),
    chatCount: 0,
    hasRunningChats: null,
    ...creatorField(worktree.createdBy),
    kind: 'worktree',
    details: {
      kind: 'worktree',
      branchName: worktree.branchName,
      hidden: worktree.hidden ?? false,
      setupPhase: worktree.setupPhase ?? 'git-ready',
      pausedHookKeys: worktree.pausedHookKeys ?? [],
      trackedBaseBranch: worktree.trackedBaseBranch ?? null,
      trackedRepoBaseBranches: worktree.trackedRepoBaseBranches ?? {},
      healthIssue: worktree.healthIssue
        ? {
            code: worktree.healthIssue.code,
            message: worktree.healthIssue.message,
            checkedAt: worktree.healthIssue.checkedAt,
          }
        : null,
    },
  };
}

export function workEntryBase(
  projectId: string,
  entry: CoworkWorkEntryData,
): Extract<ProjectTaskRow, { kind: 'work_entry' }> {
  const title = entry.title ?? entry.summary?.title ?? entry.id;
  const lastActivityAt = entry.lastTouchedAt ?? entry.summary?.lastMessageAt;
  return {
    projectId,
    taskId: entry.id,
    title,
    status: entry.status ?? 'active',
    retentionState: 'retained',
    createdAt: entry.createdAt,
    ...(lastActivityAt ? { lastActivityAt } : {}),
    chatCount: 0,
    hasRunningChats: null,
    ...creatorField(entry.createdBy),
    kind: 'work_entry',
    details: {
      kind: 'work_entry',
      pinned: entry.pinned ?? false,
      hasUserChanges: entry.hasUserChanges ?? false,
      titleOverride: entry.title ?? null,
      ...(entry.lastTouchedAt ? { lastTouchedAt: entry.lastTouchedAt } : {}),
      ...(entry.summary?.lastMessageAt
        ? { lastMessageAt: entry.summary.lastMessageAt }
        : {}),
      ...(entry.summary?.providerType
        ? { providerType: entry.summary.providerType }
        : {}),
    },
  };
}

export function matchesTaskFilters(
  action: Omit<ProjectsListTasksAction, 'type' | 'projectId'>,
  row: ProjectTaskRow,
  projectType: ProjectType,
  queryTarget: string,
): boolean {
  if (action.statuses && !action.statuses.includes(row.status)) return false;
  if (
    action.name !== undefined &&
    row.title.toLowerCase() !== action.name.toLowerCase()
  )
    return false;
  const query = action.query?.toLowerCase();
  if (
    query !== undefined &&
    ![row.taskId, row.title, queryTarget].some((value) =>
      value.toLowerCase().includes(query),
    )
  )
    return false;
  if (
    action.pinned !== undefined &&
    (projectType !== 'cowork' ||
      row.details.kind !== 'work_entry' ||
      row.details.pinned !== action.pinned)
  )
    return false;
  if (
    action.branchName !== undefined &&
    (projectType !== 'code' ||
      row.details.kind !== 'worktree' ||
      row.details.branchName !== action.branchName)
  )
    return false;
  return true;
}

function isDiscoverableWorktree(worktree: WorktreeData): boolean {
  return worktree.hidden !== true && worktree.uuid !== COWORK_HOME_WORKTREE_ID;
}
