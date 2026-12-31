import type {
  SidebarItem,
  SidebarSortMode,
} from '@canopy/desktop-shared/types';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { hasVisibleWorkspaceContent } from '@canopy/desktop-shared/lib/workspace-visibility';
import {
  computeWorktreeUiStatus,
  type WorktreeUiStatus,
} from '@/lib/worktree-status';
import { orderSidebarWorkspaces } from '@/lib/sidebar-ordering';
import { isWorkspaceInContext } from '@/lib/automationContextScope';

export interface SidebarWorkspacePartition {
  sortedProjects: SidebarItem[];
  visibleProjects: SidebarItem[];
  hiddenProjects: SidebarItem[];
}

export function sortProjectsByOrder(projects: SidebarItem[]): SidebarItem[] {
  return [...projects].sort((left, right) => left.order - right.order);
}

export interface SidebarWorkspaceOrderingOptions {
  sortMode?: SidebarSortMode;
  recencyOverrides?: ReadonlyMap<string, number>;
}

export function sortProjectsForSidebar(
  projects: SidebarItem[],
  options?: SidebarWorkspaceOrderingOptions,
): SidebarItem[] {
  return orderSidebarWorkspaces(
    sortProjectsByOrder(projects),
    options?.sortMode,
    options?.recencyOverrides,
  );
}

export function partitionSidebarWorkspaces(
  projects: SidebarItem[],
  hiddenWorkspaceIds: readonly string[],
  ordering?: SidebarWorkspaceOrderingOptions,
  context?: WorkspaceContext,
  linkedPersonalWorkspaceIds: readonly string[] = [],
): SidebarWorkspacePartition {
  const linkedPersonalIds = new Set(linkedPersonalWorkspaceIds);
  const sortedProjects = sortProjectsForSidebar(
    projects.filter((project) =>
      isWorkspaceInContext(project, context, linkedPersonalIds),
    ),
    ordering,
  );
  const hiddenWorkspaceIdSet = new Set(hiddenWorkspaceIds);

  const visibleProjects = sortedProjects.filter((project) => {
    if (hiddenWorkspaceIdSet.has(project.id)) {
      return false;
    }
    if (project.alwaysShow !== false) {
      return true;
    }
    return hasVisibleWorkspaceContent(project);
  });

  const hiddenProjects = sortedProjects.filter(
    (project) =>
      project.alwaysShow === false &&
      !hasVisibleWorkspaceContent(project) &&
      !hiddenWorkspaceIdSet.has(project.id),
  );

  return { sortedProjects, visibleProjects, hiddenProjects };
}

export interface WorktreeStatusKeySets {
  unreadWorktreeKeys: Set<string>;
  unseenPipelineWorktreeKeys: Set<string>;
  unseenFailedPipelineWorktreeKeys: Set<string>;
  streamingWorktreeKeys: Set<string>;
  pipelineRunningWorktreeKeys: Set<string>;
  awaitingApprovalKeys: Set<string>;
  pipelinePausedWorktreeKeys: Set<string>;
}

export function buildWorktreeStatusMap(
  projects: SidebarItem[],
  keys: WorktreeStatusKeySets,
): Map<string, WorktreeUiStatus> {
  const map = new Map<string, WorktreeUiStatus>();
  for (const project of projects) {
    if (project.type === 'cowork') {
      continue;
    }

    for (const worktree of project.worktrees) {
      const key = `${project.id}/${worktree.uuid}`;
      const isDone = worktree.status === 'done';
      const hasUnread =
        keys.unreadWorktreeKeys.has(key) ||
        keys.unseenPipelineWorktreeKeys.has(key) ||
        keys.unseenFailedPipelineWorktreeKeys.has(key);
      const isWorking =
        keys.streamingWorktreeKeys.has(key) ||
        keys.pipelineRunningWorktreeKeys.has(key);
      const isPlanning =
        keys.awaitingApprovalKeys.has(key) ||
        keys.pipelinePausedWorktreeKeys.has(key);
      map.set(
        key,
        computeWorktreeUiStatus({ isDone, hasUnread, isWorking, isPlanning }),
      );
    }
  }
  return map;
}
