import { useCallback, useMemo } from 'react';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import {
  linkedPersonalWorkspaceIdsForContext,
  useLinkedPersonalWorkspacesStore,
} from '@/stores/linkedPersonalWorkspacesStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  isWorkspaceIdInContext,
  scopeWorkspacesToContext,
} from '@/lib/contextScope';

export interface ContextScopedWorkspaces {
  context: WorkspaceContext | undefined;
  workspaces: SidebarItem[];
  linkedPersonalWorkspaceIds: readonly string[];
  isInContext: (workspaceId: string) => boolean;
}

export function useContextScopedWorkspaces(): ContextScopedWorkspaces {
  const context = useSidebarScopingContext();
  const projects = useProjectsStore((state) => state.projects);
  const linkedIds = useLinkedPersonalWorkspacesStore((state) =>
    linkedPersonalWorkspaceIdsForContext(state, context),
  );
  const workspaces = useMemo(
    () => scopeWorkspacesToContext(projects, context, linkedIds),
    [projects, context, linkedIds],
  );
  const isInContext = useCallback(
    (workspaceId: string): boolean =>
      isWorkspaceIdInContext(workspaceId, projects, context, linkedIds),
    [projects, context, linkedIds],
  );
  return {
    context,
    workspaces,
    linkedPersonalWorkspaceIds: linkedIds,
    isInContext,
  };
}
