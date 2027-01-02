import { projectSidebarItemGroups } from './sidebar-item-groups-service';
import { isRetiredTemporaryWorkspace } from '@canopy/desktop-shared/lib/workspace-visibility';
import { getPrMergeProgress } from './pr-merge-progress';
import {
  readAllSidebarItemsSnapshot,
  type SidebarItemsSnapshot,
} from '../lib/sidebar-items';
import {
  runDesktopW5CachedReadView,
  W5_DISCOVER_REQUEST,
} from '../canopy-runtime/w5-read-cache-server';
import { workspaceStorageUnavailable } from '../lib/workspace-storage-availability';
import { isWorkspaceTargetRemovalPending } from '../lib/workspace-target-exclusion';
import { readPreferencesFile } from '../lib/preferences-store';
import { notificationSpaceIdFor } from '../lib/space-notification-gate';
import { getCachedWorktreeDiffStats } from './worktree-diff-stats-cache';
import {
  readProjectAvatarUrl,
  retainProjectAvatarRepoPaths,
} from './project-avatar-cache';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  readProjectRepositoryIdentity,
  retainProjectRepositoryRepoPaths,
} from './project-repository-identity-cache';
import { getSplitPrRuntimeProjection } from './split-pr-runtime-projection';
import { isWorktreePostCreateSetupActive } from './worktree-setup-runtime-projection';
import { getWorktreeIdClaimPrefix } from '../lib/animals';
import { isSplitLocked } from './split-lock-service';
import {
  applyBranchDisplayMappings,
  mergeMappingsWithBuiltins,
} from '@canopy/desktop-shared/lib/branch-display-mapping';
import {
  NEW_WORKTREE_DISPLAY_NAME,
  isDefaultWorktreeBranchName,
} from '@canopy/desktop-shared/lib/default-worktree-branch';
import {
  resolveTrackedBaseBranchFallback,
  resolveWorktreeGroupingParentId,
} from '@canopy/desktop-shared/lib/worktree-grouping';
import {
  resolveArchiveRetentionDays,
  resolveAutoArchiveDays,
} from '@canopy/desktop-shared/lib/archive-retention';
import type { BranchDisplayMapping } from '@canopy/desktop-shared/types';
import type {
  RemoteControlSessionShellState,
  RemoteControlTarget,
  SidebarItem,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  getWorktreeRuntimeStatuses,
  type WorktreeRuntimeStatus,
} from './worktree-runtime-status-service';

interface WorktreeDiffStats {
  insertions: number;
  deletions: number;
}

function diffStatsMapKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}:${worktreeId}`;
}

function runtimeStatusMapKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

function readCachedWorktreeDiffStats(
  items: SidebarItem[],
  target?: RemoteControlTarget,
): Map<string, WorktreeDiffStats> {
  const map = new Map<string, WorktreeDiffStats>();
  for (const item of items) {
    if (item.type !== 'single-repo' && item.type !== 'multi-repo') continue;
    if (target?.workspaceLocalId && target.workspaceLocalId !== item.id) {
      continue;
    }
    for (const worktree of item.worktrees) {
      if (target?.worktreeLocalId && target.worktreeLocalId !== worktree.uuid) {
        continue;
      }
      const stats = getCachedWorktreeDiffStats(item.id, worktree.uuid);
      if (stats) {
        map.set(diffStatsMapKey(item.id, worktree.uuid), {
          insertions: stats.insertions,
          deletions: stats.deletions,
        });
      }
    }
  }

  return map;
}

function readString(
  record: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function projectSetupPhase(
  setupPhase: WorktreeData['setupPhase'],
  postCreateSetupActive: boolean,
): 'idle' | 'git-pending' | 'running-setup' | 'running-teardown' | undefined {
  if (setupPhase === 'git-pending') return 'git-pending';
  if (postCreateSetupActive) return 'running-setup';
  return undefined;
}

function withSetupPhase(setupPhase: ReturnType<typeof projectSetupPhase>): {
  setupPhase?: NonNullable<ReturnType<typeof projectSetupPhase>>;
} {
  return setupPhase === undefined ? {} : { setupPhase };
}

function projectHealthIssue(
  healthIssue: WorktreeData['healthIssue'],
): { status: 'broken'; reason?: string } | undefined {
  if (!healthIssue) return undefined;
  return { status: 'broken', reason: healthIssue.message };
}

function projectWorktreeActivityAt(
  worktree: WorktreeData,
  runtimeStatus: WorktreeRuntimeStatus | undefined,
): string | undefined {
  const durableActivityAt =
    worktree.lastTouchedAt &&
    Number.isFinite(Date.parse(worktree.lastTouchedAt))
      ? worktree.lastTouchedAt
      : worktree.createdAt;
  let latest: string | undefined;
  let latestMs: number | undefined;
  for (const timestamp of [durableActivityAt, runtimeStatus?.lastActivityAt]) {
    if (!timestamp) continue;
    const parsed = Date.parse(timestamp);
    if (
      Number.isFinite(parsed) &&
      (latestMs === undefined || parsed > latestMs)
    ) {
      latest = timestamp;
      latestMs = parsed;
    }
  }
  return latest;
}

export function notificationSpaceProjection(scope: {
  projectId: string;
  worktreeId: string;
}): { notificationSpaceId?: string } {
  const notificationSpaceId = notificationSpaceIdFor(scope);
  return notificationSpaceId ? { notificationSpaceId } : {};
}

export function projectWorktreeSnapshot(input: {
  workspaceLocalId: string;
  worktree: WorktreeData;
  siblingWorktrees: WorktreeData[];
  projectType: 'single-repo' | 'multi-repo';
  order?: number;
  branchDisplayMappings?: BranchDisplayMapping[];
  diffStats?: WorktreeDiffStats;
  runtimeStatus?: WorktreeRuntimeStatus;
}): RemoteControlSessionShellState['worktrees'][number] {
  const worktreeRecord = input.worktree as unknown as Record<string, unknown>;
  const worktreeName = worktreeNameOf(input.worktree);
  const branch =
    readString(worktreeRecord, ['branchName', 'branch']) ?? worktreeName;
  const explicitLabel = readString(worktreeRecord, ['name', 'label', 'title']);
  const mappedLabel =
    input.branchDisplayMappings && branch !== worktreeName
      ? applyBranchDisplayMappings(branch, input.branchDisplayMappings)
      : undefined;
  const label =
    explicitLabel ??
    (isDefaultWorktreeBranchName(branch, worktreeName)
      ? NEW_WORKTREE_DISPLAY_NAME
      : mappedLabel !== branch
        ? mappedLabel
        : undefined);
  const trackedBaseBranch = resolveTrackedBaseBranchFallback(
    input.projectType,
    input.worktree,
  );
  const branchGroupingParentWorktreeId = resolveWorktreeGroupingParentId(
    input.worktree,
    input.siblingWorktrees,
    trackedBaseBranch,
  );

  return {
    localId: input.worktree.uuid,
    workspaceLocalId: input.workspaceLocalId,
    displayName: worktreeName,
    branch,
    ...(label && label !== branch && label !== worktreeName ? { label } : {}),
    ...(typeof input.order === 'number' ? { order: input.order } : {}),
    status: input.worktree.status,
    createdAt: input.worktree.createdAt,
    hidden: input.worktree.hidden,
    ...(input.worktree.pinned === true ? { pinned: true } : {}),
    ...(branchGroupingParentWorktreeId
      ? { branchGroupingParentWorktreeId }
      : {}),
    ...(trackedBaseBranch ? { trackedBaseBranch } : {}),
    healthIssue: projectHealthIssue(input.worktree.healthIssue),
    pausedHookKeys: input.worktree.pausedHookKeys,
    ...notificationSpaceProjection({
      projectId: input.workspaceLocalId,
      worktreeId: input.worktree.uuid,
    }),
    lastKnownPrStatus: input.worktree.lastKnownPrStatus
      ? {
          ...input.worktree.lastKnownPrStatus,
          repos: input.worktree.lastKnownPrStatus.repos.map((repo) => {
            if (!repo.status) return { ...repo, status: null };
            const { mergeQueue, ...status } = repo.status;
            return {
              ...repo,
              status: {
                ...status,
                ...(mergeQueue && typeof mergeQueue.inQueue === 'boolean'
                  ? {
                      mergeQueue: {
                        inQueue: mergeQueue.inQueue,
                        ...(mergeQueue.position !== undefined
                          ? { position: mergeQueue.position }
                          : {}),
                        ...(mergeQueue.phase !== undefined
                          ? { phase: mergeQueue.phase }
                          : {}),
                      },
                    }
                  : {}),
              },
            };
          }),
        }
      : null,
    ...getPrMergeProgress(input.workspaceLocalId, input.worktree.uuid),
    ...(input.diffStats ? { diffStats: input.diffStats } : {}),
    ...input.runtimeStatus,
    lastActivityAt: projectWorktreeActivityAt(
      input.worktree,
      input.runtimeStatus,
    ),
    ...getSplitPrRuntimeProjection(input.workspaceLocalId, input.worktree.uuid),
    splitPrLocked: isSplitLocked(input.workspaceLocalId, input.worktree.uuid),
    ...withSetupPhase(
      projectSetupPhase(
        input.worktree.setupPhase,
        isWorktreePostCreateSetupActive(
          input.workspaceLocalId,
          input.worktree.uuid,
        ),
      ),
    ),
  };
}

interface RemoteControlSidebarPreferences {
  branchDisplayMappings: BranchDisplayMapping[];
  hiddenWorkspaceIds: Set<string>;
  groupChildBranchesWithBase: boolean;
}

function withoutPendingRemovals(
  workspaceId: string,
  worktrees: WorktreeData[],
): WorktreeData[] {
  return worktrees.filter(
    (worktree) => !isWorkspaceTargetRemovalPending(workspaceId, worktree.uuid),
  );
}

function withoutPendingRemovalRows(
  items: readonly SidebarItem[],
): SidebarItem[] {
  return items.map((item): SidebarItem =>
    item.type === 'cowork'
      ? item
      : {
          ...item,
          worktrees: withoutPendingRemovals(item.id, item.worktrees),
        },
  );
}

async function loadRemoteControlSidebarPreferences(): Promise<RemoteControlSidebarPreferences> {
  try {
    const preferences = await readPreferencesFile();
    return {
      branchDisplayMappings: mergeMappingsWithBuiltins(
        preferences.branchDisplayMappings ?? [],
      ),
      hiddenWorkspaceIds: new Set(
        preferences.worktreeFilterHiddenWorkspaceIds ?? [],
      ),
      groupChildBranchesWithBase: preferences.groupChildBranchesWithBase,
    };
  } catch {
    return {
      branchDisplayMappings: mergeMappingsWithBuiltins([]),
      hiddenWorkspaceIds: new Set(),
      groupChildBranchesWithBase: true,
    };
  }
}

export async function listWorkspaceRemoteControlEntities(
  target?: RemoteControlTarget,
  options?: {
    sidebarSnapshot?: SidebarItemsSnapshot;
    onWorkspace?: (
      workspace: RemoteControlSessionShellState['workspaces'][number],
    ) => void;
    onWorktree?: (
      worktree: RemoteControlSessionShellState['worktrees'][number],
    ) => void;
  },
): Promise<void> {
  const sidebarSnapshot =
    options?.sidebarSnapshot ??
    (await runDesktopW5CachedReadView(W5_DISCOVER_REQUEST, (view) => {
      if (view.status === 'uncaptured' && view.error) throw view.error;
      return readAllSidebarItemsSnapshot();
    }));
  if (sidebarSnapshot.indexAuthority === 'unreadable')
    throw workspaceStorageUnavailable(sidebarSnapshot.indexUnserved);
  const { items: persistedItems } = sidebarSnapshot.file;
  const retiredWorkspaceIds = new Set(
    persistedItems.filter(isRetiredTemporaryWorkspace).map((item) => item.id),
  );
  const requestedItems = withoutPendingRemovalRows(persistedItems);
  const {
    branchDisplayMappings,
    hiddenWorkspaceIds,
    groupChildBranchesWithBase,
  } = await loadRemoteControlSidebarPreferences();
  const diffStatsByWorktree = readCachedWorktreeDiffStats(
    requestedItems,
    target,
  );
  const runtimeStatuses = await getWorktreeRuntimeStatuses(
    requestedItems.flatMap((item) =>
      item.type === 'single-repo' || item.type === 'multi-repo'
        ? item.worktrees.map((worktree) => ({
            workspaceId: item.id,
            worktree,
          }))
        : [],
    ),
    target,
  );
  const items = withoutPendingRemovalRows(requestedItems);

  const avatarRepoPaths = new Set<string>();
  const repositoryIdentityRepoPaths = new Set<string>();

  for (const item of items) {
    if (target?.workspaceLocalId && target.workspaceLocalId !== item.id) {
      continue;
    }
    if (retiredWorkspaceIds.has(item.id)) {
      continue;
    }

    const persistedItem = persistedItems.find(
      (candidate) => candidate.id === item.id,
    );
    const itemGroups = await projectSidebarItemGroups(
      { workspaceLocalId: item.id },
      persistedItem && persistedItem.type !== 'cowork'
        ? {
            worktrees: persistedItem.worktrees,
            groupChildBranchesWithBase,
          }
        : undefined,
    );
    if (item.type === 'cowork') {
      const workspace: RemoteControlSessionShellState['workspaces'][number] = {
        localId: item.id,
        ...(itemGroups === undefined ? {} : { itemGroups }),
        name: item.name,
        type: 'cowork',
        layout: 'flat',
        color: item.color,
        order: item.order,
        collapsed: item.collapsed,
        itemSortMode:
          item.itemSortMode === 'last-updated' ? 'last-updated' : 'manual',
        ...(hiddenWorkspaceIds.has(item.id) ? { hidden: true } : {}),
        ...(item.alwaysShow === false ? { alwaysShow: false } : {}),
        ...(item.owner
          ? {
              owner: {
                type: 'organization' as const,
                organizationId: item.owner.organizationId,
                projectId: item.owner.projectId,
              },
            }
          : {}),
        repos: [],
        ...(item.archivedContainerCount === undefined
          ? {}
          : { archivedContainerCount: item.archivedContainerCount }),
        archiveRetentionDays: resolveArchiveRetentionDays(
          'cowork',
          item.archiveRetentionDays,
        ),
        ...(item.autoArchiveDays !== undefined
          ? {
              autoArchiveDays: resolveAutoArchiveDays(
                'cowork',
                item.archiveRetentionDays,
                item.autoArchiveDays,
              ),
            }
          : {}),
      };
      options?.onWorkspace?.(workspace);
      continue;
    }

    if (item.type === 'single-repo') {
      const avatarUrl = readProjectAvatarUrl(item.repoPath);
      const repositoryIdentity = readProjectRepositoryIdentity(
        item.id,
        item.repoPath,
      );
      avatarRepoPaths.add(item.repoPath);
      repositoryIdentityRepoPaths.add(item.repoPath);
      const workspace: RemoteControlSessionShellState['workspaces'][number] = {
        localId: item.id,
        ...(itemGroups === undefined ? {} : { itemGroups }),
        name: item.name,
        rootPath: item.repoPath,
        type: 'single-repo',
        layout: 'tree',
        worktreeIdClaimPrefix: getWorktreeIdClaimPrefix(),
        color: item.color,
        ...(avatarUrl === undefined ? {} : { avatarUrl }),
        ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
        order: item.order,
        collapsed: item.collapsed,
        itemSortMode:
          item.itemSortMode === 'last-updated' ? 'last-updated' : 'manual',
        ...(hiddenWorkspaceIds.has(item.id) ? { hidden: true } : {}),
        ...(item.alwaysShow === false ? { alwaysShow: false } : {}),
        ...(item.owner
          ? {
              owner: {
                type: 'organization' as const,
                organizationId: item.owner.organizationId,
                projectId: item.owner.projectId,
              },
            }
          : {}),
        repos: [],
        archiveRetentionDays: resolveArchiveRetentionDays(
          'single-repo',
          item.archiveRetentionDays,
        ),
        autoArchiveDays: resolveAutoArchiveDays(
          'single-repo',
          item.archiveRetentionDays,
          item.autoArchiveDays,
        ),
        ...(item.activitySectionOrder
          ? { activitySectionOrder: item.activitySectionOrder }
          : {}),
      };
      options?.onWorkspace?.(workspace);

      for (let index = 0; index < item.worktrees.length; index += 1) {
        const worktree = item.worktrees[index];
        if (
          target?.worktreeLocalId &&
          target.worktreeLocalId !== worktree.uuid
        ) {
          continue;
        }
        const worktreeInput = {
          workspaceLocalId: item.id,
          worktree,
          siblingWorktrees: item.worktrees,
          projectType: item.type,
          order: index,
          branchDisplayMappings,
          diffStats: diffStatsByWorktree.get(
            diffStatsMapKey(item.id, worktree.uuid),
          ),
          runtimeStatus: runtimeStatuses.get(
            runtimeStatusMapKey(item.id, worktree.uuid),
          ),
        };
        options?.onWorktree?.(projectWorktreeSnapshot(worktreeInput));
      }
      continue;
    }

    if (item.type === 'multi-repo') {
      const repositoryPath = item.sourceRepoPath;
      const repositoryIdentity = repositoryPath
        ? readProjectRepositoryIdentity(item.id, repositoryPath)
        : undefined;
      if (repositoryPath) repositoryIdentityRepoPaths.add(repositoryPath);
      const workspace: RemoteControlSessionShellState['workspaces'][number] = {
        localId: item.id,
        ...(itemGroups === undefined ? {} : { itemGroups }),
        name: item.name,
        rootPath:
          'rootPath' in item && typeof item.rootPath === 'string'
            ? item.rootPath
            : undefined,
        type: 'multi-repo',
        layout: 'tree',
        worktreeIdClaimPrefix: getWorktreeIdClaimPrefix(),
        color: item.color,
        ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
        order: item.order,
        collapsed: item.collapsed,
        itemSortMode:
          item.itemSortMode === 'last-updated' ? 'last-updated' : 'manual',
        ...(item.temporary === true ? { temporary: true } : {}),
        ...(hiddenWorkspaceIds.has(item.id) ? { hidden: true } : {}),
        ...(item.alwaysShow === false ? { alwaysShow: false } : {}),
        ...(item.owner
          ? {
              owner: {
                type: 'organization' as const,
                organizationId: item.owner.organizationId,
                projectId: item.owner.projectId,
              },
            }
          : {}),
        repos: item.repos.map((repo) => ({
          id: repo.id,
          name: repo.name,
          repoPath: repo.repoPath,
        })),
        archiveRetentionDays: resolveArchiveRetentionDays(
          'multi-repo',
          item.archiveRetentionDays,
        ),
        autoArchiveDays: resolveAutoArchiveDays(
          'multi-repo',
          item.archiveRetentionDays,
          item.autoArchiveDays,
        ),
        ...(item.activitySectionOrder
          ? { activitySectionOrder: item.activitySectionOrder }
          : {}),
      };
      options?.onWorkspace?.(workspace);

      for (let index = 0; index < item.worktrees.length; index += 1) {
        const worktree = item.worktrees[index];
        if (
          target?.worktreeLocalId &&
          target.worktreeLocalId !== worktree.uuid
        ) {
          continue;
        }
        const worktreeInput = {
          workspaceLocalId: item.id,
          worktree,
          siblingWorktrees: item.worktrees,
          projectType: item.type,
          order: index,
          branchDisplayMappings,
          diffStats: diffStatsByWorktree.get(
            diffStatsMapKey(item.id, worktree.uuid),
          ),
          runtimeStatus: runtimeStatuses.get(
            runtimeStatusMapKey(item.id, worktree.uuid),
          ),
        };
        options?.onWorktree?.(projectWorktreeSnapshot(worktreeInput));
      }
    }
  }

  if (!target?.workspaceLocalId) {
    retainProjectAvatarRepoPaths(avatarRepoPaths);
    retainProjectRepositoryRepoPaths(repositoryIdentityRepoPaths);
  }
}
