import { useEffect, useMemo } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/shallow';
import type { CoreCoworkProject } from '@canopy/app-state/core-cowork';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  defaultCoworkWorkspaceIdForContext,
  isDefaultCoworkWorkspaceId,
  type SidebarItem,
  type WorkspaceContext,
} from '@canopy/desktop-shared/types';
import { isWorkspaceInContext } from '@/lib/automationContextScope';
import {
  getSidebarScopingContext,
  useSidebarScopingContext,
} from '@/components/sidebar/useSidebarScopingContext';
import { useProjectsStore } from '@/stores/projectsStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useCanopyDesktopCloudChatsEnabled } from '@/hooks/useCanopyDesktopCloudChatsEnabled';
import {
  cloudCoworkStore,
  cloudProjectsForContext,
} from '@/cloud-chats/useCloudCoworkSidebar';
import { isWebCoreScope, webCoreScopeId } from '@/lib/chat-authority';
import {
  linkedPersonalWorkspaceIdsForContext,
  useLinkedPersonalWorkspacesStore,
} from '@/stores/linkedPersonalWorkspacesStore';
import { hasWorkspaceChoice } from './homeGating';

export interface HomeCloudProject {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
}

export interface HomeCloudSource {
  readonly online: boolean;
  readonly projects: readonly CoreCoworkProject[];
}

const NO_CLOUD: HomeCloudSource = { online: false, projects: [] };

export function isHomeCloudTarget(workspaceId: string | null): boolean {
  return workspaceId !== null && isWebCoreScope(workspaceId);
}

export interface HomeScope {
  defaultCoworkId: string;
  projects: SidebarItem[];
  cloudProjects: readonly HomeCloudProject[];
  isInScope(workspaceId: string): boolean;
  isOutOfScope(workspaceId: string): boolean;
  fallbackWorkspaceId: string | null;
  onlyDefaultChats: boolean;
}

export function resolveHomeScope(
  context: WorkspaceContext | undefined,
  projects: SidebarItem[],
  linkedPersonalIds: readonly string[],
  cloud: HomeCloudSource = NO_CLOUD,
): HomeScope {
  const defaultCoworkId = defaultCoworkWorkspaceIdForContext(context);
  const linked = new Set(linkedPersonalIds);
  const scoped =
    context === undefined
      ? projects
      : projects.filter((project) =>
          isWorkspaceInContext(project, context, linked),
        );
  const cloudProjects: HomeCloudProject[] = cloud.online
    ? cloudProjectsForContext(
        cloud.projects.filter((project) => project.kind === 'cowork'),
        {},
        context,
      ).map((project) => ({
        id: webCoreScopeId(project.workspaceId),
        name: project.name,
        ...(project.color === undefined ? {} : { color: project.color }),
      }))
    : [];
  const scopedIds = new Set([
    ...scoped.map((project) => project.id),
    ...cloudProjects.map((project) => project.id),
  ]);
  const listedCloudIds = new Set(
    cloud.online
      ? cloud.projects.map((project) => webCoreScopeId(project.workspaceId))
      : [],
  );
  const knownIds = new Set([
    ...projects.map((project) => project.id),
    ...listedCloudIds,
  ]);
  const isInScope = (workspaceId: string): boolean =>
    isWebCoreScope(workspaceId)
      ? scopedIds.has(workspaceId) || !listedCloudIds.has(workspaceId)
      : context === undefined ||
        workspaceId === defaultCoworkId ||
        scopedIds.has(workspaceId);
  return {
    defaultCoworkId,
    projects: scoped,
    cloudProjects,
    isInScope,
    isOutOfScope: (workspaceId): boolean =>
      !isInScope(workspaceId) &&
      (knownIds.has(workspaceId) || isDefaultCoworkWorkspaceId(workspaceId)),
    fallbackWorkspaceId:
      scoped[0]?.id ?? (context === undefined ? null : defaultCoworkId),
    onlyDefaultChats:
      cloudProjects.length === 0 &&
      scoped.every((project) => isDefaultCoworkWorkspaceId(project.id)),
  };
}

export interface HomeContextRebind {
  workspaceId: string | null;
}

export function resolveHomeContextRebind(
  scope: Pick<HomeScope, 'projects' | 'fallbackWorkspaceId'>,
): HomeContextRebind {
  const project = scope.projects
    .filter((candidate) => !isDefaultCoworkWorkspaceId(candidate.id))
    .sort((left, right) => left.order - right.order)[0];
  if (project) {
    return {
      workspaceId: project.id,
    };
  }
  return scope.fallbackWorkspaceId !== null
    ? {
        workspaceId: scope.fallbackWorkspaceId,
      }
    : {
        workspaceId: null,
      };
}

export interface HomeContextRebindInput {
  previousContextKey: string | null;
  contextKey: string;
  workspaceId: string | null;
  stillVisible: boolean;
  enteredOrganizationWithPersonalSelection: boolean;
  hasDraft: boolean;
  draftBelongsToOtherContext: boolean;
}

export function shouldRebindHomeToContext(
  input: HomeContextRebindInput,
): boolean {
  const contextUnchanged =
    input.previousContextKey === null ||
    input.previousContextKey === input.contextKey;
  if (
    contextUnchanged &&
    (input.stillVisible || input.workspaceId === null) &&
    !input.draftBelongsToOtherContext
  )
    return false;
  return (
    input.draftBelongsToOtherContext ||
    !input.stillVisible ||
    input.enteredOrganizationWithPersonalSelection
  );
}

export function shouldShowHomeWorkspacePicker(
  scope: Pick<HomeScope, 'projects' | 'cloudProjects' | 'onlyDefaultChats'>,
  workspaceId: string | null,
  seedFallbackActive = false,
): boolean {
  return (
    seedFallbackActive ||
    scope.cloudProjects.length > 0 ||
    hasWorkspaceChoice(scope.projects, workspaceId) ||
    scope.onlyDefaultChats
  );
}

function useHomeCloudSource(): HomeCloudSource {
  const enabled = useCanopyDesktopCloudChatsEnabled();
  const { status, projects } = useStore(
    cloudCoworkStore,
    useShallow((state) => ({
      status: state.status,
      projects: state.projects,
    })),
  );
  return useMemo(
    () =>
      enabled && status === 'online' ? { online: true, projects } : NO_CLOUD,
    [enabled, status, projects],
  );
}

export function getHomeCloudSource(): HomeCloudSource {
  const enabled = useFeatureFlagsStore
    .getState()
    .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key);
  const { status, projects } = cloudCoworkStore.getState();
  return enabled && status === 'online' ? { online: true, projects } : NO_CLOUD;
}

export function useHomeScope(): HomeScope {
  const context = useSidebarScopingContext();
  const projects = useProjectsStore((state) => state.projects);
  const linkedIds = useLinkedPersonalWorkspacesStore((state) =>
    linkedPersonalWorkspaceIdsForContext(state, context),
  );
  const cloud = useHomeCloudSource();
  return useMemo(
    () => resolveHomeScope(context, projects, linkedIds, cloud),
    [context, projects, linkedIds, cloud],
  );
}

export function useKeepHomeSelectionInScope(
  workspaceId: string | null,
  rebindSelection: (rebind: HomeContextRebind) => void,
  readCurrentWorkspaceId?: () => string | null,
): void {
  const scope = useHomeScope();
  useEffect(() => {
    const currentWorkspaceId = readCurrentWorkspaceId
      ? readCurrentWorkspaceId()
      : workspaceId;
    if (currentWorkspaceId === null || !scope.isOutOfScope(currentWorkspaceId))
      return;
    const rebind = resolveHomeContextRebind(scope);
    if (rebind.workspaceId !== null) {
      rebindSelection(rebind);
    }
  }, [workspaceId, scope, rebindSelection, readCurrentWorkspaceId]);
}

export function getHomeScope(): HomeScope {
  const context = getSidebarScopingContext();
  return resolveHomeScope(
    context,
    useProjectsStore.getState().projects,
    linkedPersonalWorkspaceIdsForContext(
      useLinkedPersonalWorkspacesStore.getState(),
      context,
    ),
    getHomeCloudSource(),
  );
}
