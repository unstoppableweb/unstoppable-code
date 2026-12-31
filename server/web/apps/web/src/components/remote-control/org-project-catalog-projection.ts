import type { SidebarSurfaceProps } from '@canopy/ui-app';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import { orgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';

export function scopeSnapshotToOrgCatalog(
  snapshot: SidebarSurfaceProps['snapshot'],
  organizationId: string,
  projects: readonly OrgProjectSummary[],
): SidebarSurfaceProps['snapshot'] {
  const authorized = new Set(
    projects
      .filter(
        (project) =>
          project.organizationId === organizationId &&
          project.state === 'ACTIVE' &&
          project.capabilities.use,
      )
      .map((project) => project.id),
  );
  const workspaces = snapshot.workspaces.filter((row) => {
    if (row.placeholder !== undefined) return false;
    if (row.backend === 'cloud') {
      return (
        row.owner?.type === 'cloud-organization' &&
        row.owner.organizationId === organizationId
      );
    }
    if (row.localId === orgDefaultCoworkWorkspaceId(organizationId)) {
      return (
        row.owner?.type === 'organization' &&
        row.owner.organizationId === organizationId
      );
    }
    return (
      row.owner?.type === 'organization' &&
      row.owner.organizationId === organizationId &&
      authorized.has(row.owner.projectId)
    );
  });
  const localIds = new Set(workspaces.map((row) => row.localId));
  return {
    ...snapshot,
    workspaces,
    worktrees: snapshot.worktrees.filter((row) =>
      localIds.has(row.workspaceLocalId),
    ),
    standaloneChats: snapshot.standaloneChats.filter(
      (chat) =>
        chat.projectLocalId !== undefined && localIds.has(chat.projectLocalId),
    ),
  };
}
