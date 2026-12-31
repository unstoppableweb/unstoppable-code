import { useCallback, useEffect, useMemo } from 'react';
import { create, useStore } from 'zustand';
import { useShallow } from 'zustand/shallow';
import {
  coreCoworkSidebarRows,
  type CoreCoworkProject,
  type CoreCoworkProjectPatch,
  type CoreCoworkProjectSaved,
  type CoreCoworkSidebarRows,
  type CoreCoworkState,
  type CoreCoworkTask,
} from '@canopy/app-state/core-cowork';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { snapshotWorkspaceMatchesContext } from '@canopy/ui-app';
import { useCanopyDesktopCloudChatsEnabled } from '@/hooks/useCanopyDesktopCloudChatsEnabled';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { WorktreeCreateResult } from '@canopy/app-core';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { webCoreLocalId, webCoreScopeId } from '@/lib/chat-authority';
import { openCoworkWorkEntryFromSidebar } from '@/lib/openCoworkWorkEntryFromSidebar';
import { cloudCoworkStore } from './cloud-cowork-store';
import { createRelayCoreCoworkInvoker } from './relay-invoker';
import { refreshChatScopeRevisioned } from '@/stores/chat/slices/revisioned';
import {
  readWebCoreServedOperationsOnline,
  useWebCoreServesTaskDelete,
} from '@/lib/web-core-served-operations';
import {
  isTaskBeingCreated,
  markTaskCreated,
  trackTaskCreation,
} from '@/stores/chat/web-core/task-creations';
import {
  markCloudTaskClick,
  markCloudTaskCreateSettled,
} from './task-creation-timing';

export { cloudCoworkStore };

const CLOUD_PROJECT_COLLAPSE_STORAGE_KEY =
  'canopy.cloudSidebar.collapsedProjects';
const CLOUD_PROJECT_COLLAPSE_LIMIT = 500;

type CollapsedProjects = Readonly<Record<string, true>>;

function readCollapsedProjects(): CollapsedProjects {
  try {
    const raw = window.localStorage.getItem(CLOUD_PROJECT_COLLAPSE_STORAGE_KEY);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const collapsed: Record<string, true> = {};
    for (const id of parsed) {
      if (typeof id === 'string') collapsed[id] = true;
    }
    return collapsed;
  } catch (error) {
    reportClientAppError(error);
    return {};
  }
}

function writeCollapsedProjects(collapsed: CollapsedProjects): void {
  try {
    window.localStorage.setItem(
      CLOUD_PROJECT_COLLAPSE_STORAGE_KEY,
      JSON.stringify(
        Object.keys(collapsed).slice(-CLOUD_PROJECT_COLLAPSE_LIMIT),
      ),
    );
  } catch (error) {
    reportClientAppError(error);
  }
}

export const useCloudProjectCollapse = create<{
  collapsed: CollapsedProjects;
  setCollapsed: (projectId: string, collapsed: boolean) => void;
}>()((set) => ({
  collapsed: readCollapsedProjects(),
  setCollapsed: (projectId, collapsed): void =>
    set(({ collapsed: current }) => {
      const rest: Record<string, true> = Object.fromEntries(
        Object.entries(current).filter(([id]) => id !== projectId),
      );
      const next = collapsed ? { ...rest, [projectId]: true as const } : rest;
      writeCollapsedProjects(next);
      return { collapsed: next };
    }),
}));

export interface CloudCoworkSidebarEntry {
  readonly key: string;
  readonly worktreeId: string;
  readonly chatKey: string;
  readonly title: string;
  readonly working: boolean;
  readonly hasPendingQuestion: boolean;
  readonly updatedAt: string;
}

export interface CloudCoworkSidebarProject {
  readonly key: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly kind: 'cowork' | 'git';
  readonly color?: string;
  readonly cloud: true;
  readonly collapsed: boolean;
  readonly entries: readonly CloudCoworkSidebarEntry[];
}

export type CloudCoworkSidebarModel =
  | { readonly status: 'disabled' }
  | {
      readonly status: 'offline';
      readonly reconnect: () => void;
      readonly rows: CoreCoworkSidebarRows;
      readonly setCollapsed: (projectId: string, collapsed: boolean) => void;
    }
  | {
      readonly status: 'online';
      readonly rows: CoreCoworkSidebarRows;
      readonly setCollapsed: (projectId: string, collapsed: boolean) => void;
      readonly createTask: (projectId: string) => Promise<WorktreeCreateResult>;
      readonly reorder: (
        activeId: string,
        overId: string,
        visibleIds: readonly string[],
      ) => void;
      readonly updateProject: (
        projectId: string,
        patch: CoreCoworkProjectPatch,
        options?: { readonly expectedRevision?: number },
      ) => Promise<CoreCoworkProjectSaved>;
      readonly deleteProject: (projectId: string) => Promise<void>;
      readonly taskDelete: boolean;
    };

export function cloudProjectsForContext(
  projects: readonly CoreCoworkProject[],
  tasksByProject: Readonly<Record<string, readonly CoreCoworkTask[]>>,
  context: WorkspaceContext | undefined,
  collapsed: Readonly<Record<string, true>> = {},
): CloudCoworkSidebarProject[] {
  return projects
    .filter((project) =>
      snapshotWorkspaceMatchesContext(
        {
          owner:
            project.ownerOrganizationId === null
              ? undefined
              : {
                  type: 'cloud-organization',
                  organizationId: project.ownerOrganizationId.toLowerCase(),
                },
        },
        context,
      ),
    )
    .map((project) => ({
      key: project.key,
      workspaceId: project.workspaceId,
      name: project.name,
      kind: project.kind,
      ...(project.color === undefined ? {} : { color: project.color }),
      cloud: true,
      collapsed: collapsed[project.key] === true,
      entries: (tasksByProject[project.key] ?? [])
        .filter((task) => task.state !== 'archived')
        .map((task) => ({
          key: task.key,
          worktreeId: task.worktreeId,
          chatKey: webCoreScopeId(task.worktreeId),
          title: task.title,
          working: task.state === 'running' || task.state === 'queued',
          hasPendingQuestion: task.state === 'awaiting_user',
          updatedAt: task.updatedAt,
        })),
    }));
}

function connectCloudCowork(): void {
  if (typeof window === 'undefined' || !window.canopyCore) {
    cloudCoworkStore.getState().disconnect('offline');
    return;
  }
  void cloudCoworkStore
    .getState()
    .connect(createRelayCoreCoworkInvoker(window.canopyCore));
}

let mountedHosts = 0;
let connectedFor: string | null = null;

const connectionKey = (enabled: boolean, accountEpoch: number): string =>
  enabled ? `on:${accountEpoch}` : 'off';

let lastListed: (CoreCoworkState['listed'] & { readonly key: string }) | null =
  null;
cloudCoworkStore.subscribe((state) => {
  if (state.status === 'online' && connectedFor !== null)
    lastListed = { key: connectedFor, ...state.listed };
  else if (
    state.status === 'disabled' ||
    state.offlineReason === 'unauthenticated' ||
    state.offlineReason === 'permission_denied'
  )
    lastListed = null;
});
const NOT_LISTED: Pick<CoreCoworkState, 'projects' | 'tasksByProject'> = {
  projects: [],
  tasksByProject: {},
};

export function cloudProjectsLastListed(): readonly CoreCoworkProject[] {
  const state = cloudCoworkStore.getState();
  return state.status === 'offline' &&
    lastListed !== null &&
    lastListed.key === connectedFor
    ? lastListed.projects
    : state.projects;
}

function syncConnection(enabled: boolean, accountEpoch: number): void {
  const key = connectionKey(enabled, accountEpoch);
  if (connectedFor === key) return;
  connectedFor = key;
  lastListed = null;
  if (enabled) connectCloudCowork();
  else cloudCoworkStore.getState().disconnect('disabled');
}

function followTaskCreation(
  scope: { readonly projectId: string; readonly worktreeId: string },
  attempt: Promise<unknown>,
): void {
  trackTaskCreation(scope, attempt);
  followTaskListing(scope);
  const taskId = webCoreLocalId(scope.worktreeId) ?? scope.worktreeId;
  void attempt.then(
    () => {
      markCloudTaskCreateSettled(taskId, true);
      refreshChatScopeRevisioned(scope.projectId, scope.worktreeId);
    },
    () => {
      markCloudTaskCreateSettled(taskId, false);
    },
  );
}

const followedListings = new Set<string>();

function followTaskListing(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): void {
  const key = `${scope.projectId}/${scope.worktreeId}`;
  const workspaceId = webCoreLocalId(scope.projectId);
  const taskId = webCoreLocalId(scope.worktreeId);
  if (followedListings.has(key) || workspaceId === null || taskId === null)
    return;
  followedListings.add(key);
  const unsubscribe = cloudCoworkStore.subscribe((state) => {
    if (!isTaskBeingCreated(scope)) {
      followedListings.delete(key);
      unsubscribe();
      return;
    }
    const listed = state.tasksByProject[`web-core:${workspaceId}`]?.some(
      (task) => task.worktreeId === taskId && task.creation === undefined,
    );
    if (listed !== true) return;
    followedListings.delete(key);
    unsubscribe();
    markTaskCreated(scope);
    refreshChatScopeRevisioned(scope.projectId, scope.worktreeId);
  });
}

export function createCloudSidebarTask(
  projectId: string,
): Promise<WorktreeCreateResult> {
  try {
    const { worktreeId } = beginCloudTask(projectId);
    return Promise.resolve({ status: 'completed', worktreeId });
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error('Not a cloud project.'),
    );
  }
}

export function beginCloudTask(
  projectId: string,
  beforeOpen?: (target: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => void,
): { readonly worktreeId: string; readonly created: Promise<unknown> } {
  const workspaceId = webCoreLocalId(projectId);
  if (workspaceId === null) throw new Error('Not a cloud project.');
  const { task, created } = cloudCoworkStore.getState().beginTask(workspaceId);
  markCloudTaskClick(task.worktreeId);
  const worktreeId = webCoreScopeId(task.worktreeId);
  followTaskCreation({ projectId, worktreeId }, created);
  beforeOpen?.({ projectId, worktreeId });
  openCoworkWorkEntryFromSidebar(projectId, worktreeId);
  return { worktreeId, created };
}

export function retryCloudTask(projectId: string, worktreeId: string): void {
  const workspaceId = webCoreLocalId(projectId);
  const taskId = webCoreLocalId(worktreeId);
  if (workspaceId === null || taskId === null) return;
  followTaskCreation(
    { projectId, worktreeId },
    cloudCoworkStore.getState().retryTask(workspaceId, taskId),
  );
}

export function useCloudCoworkSidebar(): CloudCoworkSidebarModel {
  const enabled = useCanopyDesktopCloudChatsEnabled();
  const accountEpoch = useWorkspaceContextStore((s) => s.accountEpoch);
  const context = useSidebarScopingContext();
  const collapsed = useCloudProjectCollapse((s) => s.collapsed);
  const setCollapsed = useCloudProjectCollapse((s) => s.setCollapsed);
  const { status, projects, tasksByProject } = useStore(
    cloudCoworkStore,
    useShallow((s) => ({
      status: s.status,
      generation: s.generation,
      offlineReason: s.offlineReason,
      projects: s.projects,
      tasksByProject: s.tasksByProject,
    })),
  );

  useEffect(() => {
    mountedHosts += 1;
    syncConnection(enabled, accountEpoch);
    return (): void => {
      mountedHosts -= 1;
      if (mountedHosts === 0) {
        connectedFor = null;
        cloudCoworkStore.getState().disconnect('disabled');
      }
    };
  }, [enabled, accountEpoch]);

  const reconnect = useCallback((): void => {
    void window.api.cloudChats
      .reconnect()
      .then((result) => {
        if (result.ok) connectCloudCowork();
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }, []);
  const reorder = useCallback(
    (activeId: string, overId: string, visibleIds: readonly string[]): void => {
      const active = webCoreLocalId(activeId);
      const over = webCoreLocalId(overId);
      if (active === null || over === null) return;
      const visible = visibleIds.flatMap((id) => {
        const workspaceId = webCoreLocalId(id);
        return workspaceId === null ? [] : [workspaceId];
      });
      void cloudCoworkStore
        .getState()
        .reorderProjects(active, over, visible)
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    },
    [],
  );
  const updateProject = useCallback(
    async (
      projectId: string,
      patch: CoreCoworkProjectPatch,
      options?: { readonly expectedRevision?: number },
    ): Promise<CoreCoworkProjectSaved> => {
      const workspaceId = webCoreLocalId(projectId);
      if (workspaceId === null) throw new Error('Not a cloud project.');
      return cloudCoworkStore
        .getState()
        .updateProject(workspaceId, patch, options);
    },
    [],
  );
  const deleteProject = useCallback(
    async (projectId: string): Promise<void> => {
      const workspaceId = webCoreLocalId(projectId);
      if (workspaceId === null) throw new Error('Not a cloud project.');
      await cloudCoworkStore.getState().deleteProject(workspaceId);
    },
    [],
  );
  const online = enabled && status === 'online';
  useEffect(() => {
    if (online) readWebCoreServedOperationsOnline();
  }, [online]);
  const taskDelete = useWebCoreServesTaskDelete();
  const key = connectionKey(enabled, accountEpoch);
  const listed =
    connectedFor !== key
      ? NOT_LISTED
      : (status === 'offline' && lastListed?.key === key && lastListed) || {
          projects,
          tasksByProject,
        };
  const rows = useMemo(() => {
    const shown = new Set(
      cloudProjectsForContext(listed.projects, {}, context).map((p) => p.key),
    );
    return coreCoworkSidebarRows(
      listed.projects.filter((project) => shown.has(project.key)),
      listed.tasksByProject,
      { scopeId: webCoreScopeId, collapsed },
    );
  }, [listed.projects, listed.tasksByProject, collapsed, context]);

  if (!enabled || status === 'disabled') return { status: 'disabled' };
  if (status === 'offline')
    return { status: 'offline', reconnect, rows, setCollapsed };
  return {
    status: 'online',
    rows,
    setCollapsed,
    createTask: createCloudSidebarTask,
    reorder,
    updateProject,
    deleteProject,
    taskDelete,
  };
}
