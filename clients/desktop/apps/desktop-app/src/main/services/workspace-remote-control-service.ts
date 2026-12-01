import * as publication from '@canopy/core-runtime/node/w5/worktree-publication';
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
import { readWorkspaceWorktrees } from '../lib/workspace-persistence';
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
import type {
  BranchDisplayMapping,
  WorktreeStatsRequestSource,
} from '@canopy/desktop-shared/types';
import type {
  RemoteControlEntityEnvelope,
  RemoteControlSessionShellState,
  RemoteControlTarget,
  SidebarItem,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { performance } from 'node:perf_hooks';
import {
  getWorktreeRuntimeStatuses,
  type WorktreeRuntimeStatus,
} from './worktree-runtime-status-service';

interface WorktreeDiffStats {
  insertions: number;
  deletions: number;
}

function diffStatsMapKey(workspaceId: string, worktreeId: string): string {
  // Both ids match /^[a-z0-9][a-z0-9-]*$/, so a ':' separator is collision-free.
  return `${workspaceId}:${worktreeId}`;
}

function runtimeStatusMapKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

/**
 * Project only process-lifetime cached diff stats. A miss stays absent rather
 * than becoming a misleading zero; population is scheduled separately and is
 * never awaited by snapshot construction.
 */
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
        // Strip cache metadata (refreshedAt/generation) so only the two
        // protocol-contract integers reach the serialized diffStats payload.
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

/**
 * Map the persisted `WorktreeData.setupPhase` (which is two-state:
 * `'git-pending' | 'git-ready'` or absent) plus the post-create setup
 * runtime projection to the portal's four-state vocabulary. The persisted
 * `git-pending` covers reservation through Git readiness; the runtime
 * projection covers Git readiness until the post-create setup settles, so a
 * desktop-created worktree projects `running-setup` with no idle gap.
 * `running-teardown` is not projected here.
 */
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

/** The server id web and mobile use to read and change this space's
 * notification choice (CAN-3615); omitted until the space is registered. */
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
  /** Sidebar position of this worktree within its workspace. */
  order?: number;
  /**
   * Merged branch-display mappings (user preference + builtins). When set,
   * the entity label carries the same human-friendly branch name the desktop
   * sidebar renders, so the portal does not show raw branch names.
   */
  branchDisplayMappings?: BranchDisplayMapping[];
  /** Latest aggregate diff stats for this worktree, when computed. */
  diffStats?: WorktreeDiffStats;
  /** Main-process chat runtime state for this worktree. */
  runtimeStatus?: WorktreeRuntimeStatus;
}): RemoteControlSessionShellState['worktrees'][number] {
  const worktreeRecord = input.worktree as unknown as Record<string, unknown>;
  const worktreeName = worktreeNameOf(input.worktree);
  const branch =
    readString(worktreeRecord, ['branchName', 'branch']) ?? worktreeName;
  // displayName is the worktree's name, never a label; reading it would hide
  // the user's label and the default-branch and branch-mapping fallbacks.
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
  // Resolved once and used twice: the grouping parent needs it, and clients
  // that render a `branch › base` summary need it projected (CAN-2521) —
  // otherwise the base half only appears once a PR exists.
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
    // Portal exposes membership only; preserve unknown membership by omitting
    // its badge state rather than projecting it as a negative answer.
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
    // TODO: wire isDiscovering when discovery activity becomes observable
    // outside the renderer.
  };
}

function worktreeToRemoteControlEntity(
  input: Parameters<typeof projectWorktreeSnapshot>[0],
  snapshot: RemoteControlSessionShellState['worktrees'][number],
): RemoteControlEntityEnvelope {
  const { localId, workspaceLocalId, branch, ...payload } = snapshot;
  const publishedId = publication.worktreePublishedIdOfRow({
    uuid: localId,
    ...(input.worktree.storageKey === undefined
      ? {}
      : { storageKey: input.worktree.storageKey }),
  });
  return {
    entityType: 'worktree',
    localId: publishedId,
    parentLocalId: workspaceLocalId,
    payload: {
      ...payload,
      ...(payload.branchGroupingParentWorktreeId
        ? {
            branchGroupingParentWorktreeId: publication.worktreePublishedId(
              workspaceLocalId,
              payload.branchGroupingParentWorktreeId,
            ),
          }
        : {}),
      workspaceLocalId,
      branch,
      worktreeLocalId: publishedId,
      branchName: branch,
      // `payload` already carries the RESOLVED `trackedBaseBranch` from
      // `projectWorktreeSnapshot` (which falls back to
      // `trackedRepoBaseBranches` for multi-repo worktrees). Re-assigning the
      // raw record field here overwrote that with `undefined` in exactly the
      // fallback case, stripping the base branch back out of the entity and
      // losing the breadcrumb for worktrees without a PR (CAN-2521).
      trackedRepoBaseBranches: input.worktree.trackedRepoBaseBranches,
    },
  };
}

interface RemoteControlSidebarPreferences {
  branchDisplayMappings: BranchDisplayMapping[];
  hiddenWorkspaceIds: Set<string>;
  groupChildBranchesWithBase: boolean;
}

function workspaceToRemoteControlEntity(
  workspace: RemoteControlSessionShellState['workspaces'][number],
  worktreeIds: ReadonlySet<string>,
): RemoteControlEntityEnvelope {
  const { localId, ...payload } = workspace;
  return {
    entityType: 'workspace',
    localId,
    payload: {
      ...payload,
      ...(workspace.itemGroups
        ? {
            itemGroups: workspace.itemGroups.map((group) => ({
              ...group,
              memberIds: group.memberIds.map((memberId) =>
                worktreeIds.has(memberId)
                  ? publication.worktreePublishedId(localId, memberId)
                  : memberId,
              ),
              ...(group.emptyAnchorId && worktreeIds.has(group.emptyAnchorId)
                ? {
                    emptyAnchorId: publication.worktreePublishedId(
                      localId,
                      group.emptyAnchorId,
                    ),
                  }
                : {}),
            })),
          }
        : {}),
    },
  };
}

/**
 * A worktree whose removal has started is already gone from the surface that
 * started it. Every projection drops it here, before order and grouping are
 * derived, so the remaining rows stay contiguous and never nest under it.
 */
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
  return items.map(
    (item): SidebarItem =>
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
    /** Discovery already captured by the enclosing session snapshot. */
    sidebarSnapshot?: SidebarItemsSnapshot;
    includeDiffStats?: boolean;
    statsSource?: WorktreeStatsRequestSource;
    onTiming?: (section: 'workspaces_list' | 'worktrees', ms: number) => void;
    onWorkspace?: (
      workspace: RemoteControlSessionShellState['workspaces'][number],
    ) => void;
    onWorktree?: (
      worktree: RemoteControlSessionShellState['worktrees'][number],
    ) => void;
  },
): Promise<RemoteControlEntityEnvelope[]> {
  const workspaceListStartedAt = performance.now();
  const sidebarSnapshot =
    options?.sidebarSnapshot ??
    (await runDesktopW5CachedReadView(W5_DISCOVER_REQUEST, (view) => {
      if (view.status === 'uncaptured' && view.error) throw view.error;
      return readAllSidebarItemsSnapshot();
    }));
  if (sidebarSnapshot.indexAuthority === 'unreadable')
    throw workspaceStorageUnavailable(sidebarSnapshot.indexUnserved);
  const { items: persistedItems } = sidebarSnapshot.file;
  // Decided on the persisted rows: a temporary workspace whose last worktree
  // is still being removed is not retired yet.
  const retiredWorkspaceIds = new Set(
    persistedItems.filter(isRetiredTemporaryWorkspace).map((item) => item.id),
  );
  const requestedItems = withoutPendingRemovalRows(persistedItems);
  const entities: RemoteControlEntityEnvelope[] = [];
  const {
    branchDisplayMappings,
    hiddenWorkspaceIds,
    groupChildBranchesWithBase,
  } = await loadRemoteControlSidebarPreferences();
  options?.onTiming?.(
    'workspaces_list',
    performance.now() - workspaceListStartedAt,
  );
  const worktreesStartedAt = performance.now();
  const diffStatsByWorktree =
    options?.includeDiffStats === false
      ? new Map<string, WorktreeDiffStats>()
      : readCachedWorktreeDiffStats(requestedItems, target);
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
  // A removal can start during the reads above. Nothing below awaits, so
  // filtering again here projects every row, its order, and its grouping from
  // one reading of the marks.
  const items = withoutPendingRemovalRows(requestedItems);

  // Every single-repo project this pass projects; an unscoped pass prunes
  // the avatar and repository identity caches to exactly these after the loop.
  const avatarRepoPaths = new Set<string>();
  const repositoryIdentityRepoPaths = new Set<string>();

  for (const item of items) {
    if (target?.workspaceLocalId && target.workspaceLocalId !== item.id) {
      continue;
    }
    // Same rule as the projects IPC: a temporary workspace with no worktree
    // and no retained container is gone from every sidebar list.
    if (retiredWorkspaceIds.has(item.id)) {
      continue;
    }

    // Grouped against the persisted registry rows, as registry writers do,
    // including a worktree whose removal is still pending.
    const persistedItem = persistedItems.find(
      (candidate) => candidate.id === item.id,
    );
    const worktreeIds = new Set(
      persistedItem && persistedItem.type !== 'cowork'
        ? persistedItem.worktrees.map((worktree) => worktree.uuid)
        : [],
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
        // Desktop cowork is repoless AND flat: its chats live in
        // `standaloneChats`, not `worktrees`. Cloud is the repoless-but-tree
        // case, and it is projected in the browser (REG-2819).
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
      entities.push(workspaceToRemoteControlEntity(workspace, worktreeIds));
      continue;
    }

    if (item.type === 'single-repo') {
      // Cached and never awaited: a miss projects no avatar and republishes
      // the snapshot once the origin remote has been read.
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
        // Present, even as '', means this host honors claimed worktree ids.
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
      entities.push(workspaceToRemoteControlEntity(workspace, worktreeIds));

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
        const worktreeSnapshot = projectWorktreeSnapshot(worktreeInput);
        options?.onWorktree?.(worktreeSnapshot);
        entities.push(
          worktreeToRemoteControlEntity(worktreeInput, worktreeSnapshot),
        );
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
        // Present, even as '', means this host honors claimed worktree ids.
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
      entities.push(workspaceToRemoteControlEntity(workspace, worktreeIds));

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
        const worktreeSnapshot = projectWorktreeSnapshot(worktreeInput);
        options?.onWorktree?.(worktreeSnapshot);
        entities.push(
          worktreeToRemoteControlEntity(worktreeInput, worktreeSnapshot),
        );
      }
    }
  }

  // Only a pass over every workspace names every live project; a scoped one
  // would prune the projects it skipped.
  if (!target?.workspaceLocalId) {
    retainProjectAvatarRepoPaths(avatarRepoPaths);
    retainProjectRepositoryRepoPaths(repositoryIdentityRepoPaths);
  }
  options?.onTiming?.('worktrees', performance.now() - worktreesStartedAt);
  return entities;
}

export async function getWorkspaceRemoteControlWorktreeEntity(
  workspaceId: string,
  worktreeId: string,
  runtimeStatus: WorktreeRuntimeStatus,
): Promise<RemoteControlEntityEnvelope | null> {
  if (isWorkspaceTargetRemovalPending(workspaceId, worktreeId)) return null;
  const [persistedWorktrees, preferences] = await Promise.all([
    readWorkspaceWorktrees(workspaceId),
    loadRemoteControlSidebarPreferences(),
  ]);
  // Re-checked after the read: a removal can start while it is in flight.
  // Order and grouping come from the same filtered list the snapshot uses.
  const worktrees = withoutPendingRemovals(workspaceId, persistedWorktrees);
  const order = worktrees.findIndex((worktree) => worktree.uuid === worktreeId);
  if (order < 0) return null;
  const worktree = worktrees[order];
  if (!worktree) return null;

  const cachedDiffStats = getCachedWorktreeDiffStats(workspaceId, worktreeId);
  const diffStats = cachedDiffStats
    ? {
        insertions: cachedDiffStats.insertions,
        deletions: cachedDiffStats.deletions,
      }
    : undefined;

  const worktreeInput: Parameters<typeof projectWorktreeSnapshot>[0] = {
    workspaceLocalId: workspaceId,
    worktree,
    siblingWorktrees: worktrees,
    projectType: worktrees.some(
      (candidate) => candidate.trackedRepoBaseBranches,
    )
      ? 'multi-repo'
      : 'single-repo',
    order,
    branchDisplayMappings: preferences.branchDisplayMappings,
    diffStats,
    runtimeStatus,
  };
  return worktreeToRemoteControlEntity(
    worktreeInput,
    projectWorktreeSnapshot(worktreeInput),
  );
}

export async function getWorkspaceRemoteControlWorktreeRuntimeStatus(
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeRuntimeStatus> {
  const worktrees = await readWorkspaceWorktrees(workspaceId);
  const worktree = worktrees.find((candidate) => candidate.uuid === worktreeId);
  if (!worktree) return {};
  const statuses = await getWorktreeRuntimeStatuses(
    [{ workspaceId, worktree }],
    { workspaceLocalId: workspaceId, worktreeLocalId: worktreeId },
  );
  return statuses.get(runtimeStatusMapKey(workspaceId, worktreeId)) ?? {};
}
