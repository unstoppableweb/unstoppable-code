import { useMemo } from 'react';
import type {
  SidebarItem,
  SidebarItemsLoadWarning,
  WorkspaceContext,
} from '@canopy/desktop-shared/types';
import { isDefaultCoworkWorkspaceId } from '@canopy/desktop-shared/types';
import type { SidebarUnavailableProject } from '@canopy/ui-app';
import { useProjectsStore } from '@/stores/projectsStore';

const NO_UNAVAILABLE_PROJECTS: readonly SidebarUnavailableProject[] = [];

const reloadProjects = (): Promise<void> =>
  useProjectsStore.getState().loadProjects({ silent: true });

/**
 * One placeholder per `workspace-load-failed` warning whose project has no
 * row (CAN-7883). A project with a last-good row shows the warning in that
 * row instead, so it gets no placeholder.
 *
 * The warning carries only the indexed ID and name, not the project's owner,
 * so a placeholder renders only in the unscoped list. Under Personal or
 * organization scoping its title could otherwise leak into a context that
 * does not own it; there, Home's notice still names the project. The default
 * Chats projects render in their own section, never as Projects rows.
 */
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
  const projects = useProjectsStore((state) => state.projects);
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
