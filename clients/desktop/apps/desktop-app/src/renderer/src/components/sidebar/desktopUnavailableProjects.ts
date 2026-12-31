import { useMemo } from 'react';
import type {
  SidebarItem,
  SidebarItemsLoadWarning,
  WorkspaceContext,
} from '@canopy/desktop-shared/types';
import { isDefaultCoworkWorkspaceId } from '@canopy/desktop-shared/types';
import type { SidebarUnavailableProject } from '@canopy/ui-app';
import { useProjectsStore } from '@/stores/projectsStore';
import { useSidebarProjects } from './sidebar-projects';

const NO_UNAVAILABLE_PROJECTS: readonly SidebarUnavailableProject[] = [];

const reloadProjects = (): Promise<void> =>
  useProjectsStore.getState().loadProjects({ silent: true });

export function unavailableProjectsFromWarnings(
  warnings: readonly SidebarItemsLoadWarning[],
  projects: readonly SidebarItem[],
  hiddenWorkspaceIds: readonly string[],
  context: WorkspaceContext | undefined,
  onReload: () => Promise<void>,
): readonly SidebarUnavailableProject[] {
  if (context !== undefined || warnings.length === 0) {
    return NO_UNAVAILABLE_PROJECTS;
  }
  const excluded = new Set<string>(hiddenWorkspaceIds);
  for (const project of projects) excluded.add(project.id);
  const rows: SidebarUnavailableProject[] = [];
  for (const warning of warnings) {
    if (warning.code !== 'workspace-load-failed') continue;
    if (excluded.has(warning.workspaceId)) continue;
    if (isDefaultCoworkWorkspaceId(warning.workspaceId)) continue;
    excluded.add(warning.workspaceId);
    rows.push({
      id: warning.workspaceId,
      name: warning.workspaceName,
      onReload,
    });
  }
  return rows.length === 0 ? NO_UNAVAILABLE_PROJECTS : rows;
}

export function useDesktopUnavailableProjects(
  context: WorkspaceContext | undefined,
  hiddenWorkspaceIds: readonly string[],
): readonly SidebarUnavailableProject[] {
  const warnings = useProjectsStore((state) => state.projectLoadWarnings);
  const projects = useSidebarProjects();
  return useMemo(
    () =>
      unavailableProjectsFromWarnings(
        warnings,
        projects,
        hiddenWorkspaceIds,
        context,
        reloadProjects,
      ),
    [warnings, projects, hiddenWorkspaceIds, context],
  );
}
