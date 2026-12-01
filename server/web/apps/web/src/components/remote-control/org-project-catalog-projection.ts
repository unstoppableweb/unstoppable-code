import type { SidebarSurfaceProps } from '@canopy/ui-app';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import { orgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';

/**
 * The organization sidebar's rows: the real projects in this organization the
 * member can use, from the paired desktop and the cloud.
 *
 * Desktop lists only projects on the computer and adds catalog projects from
 * the Add project dialog (CAN-3386); the portal lists the same rows
 * (CAN-3537). A catalog project nobody set up has no row, so the desktop's
 * published placeholders are dropped rather than painted.
 */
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
    // Org-owned cloud workspaces (CAN-3458), including shared-with-me rows
    // for chats shared into this organization, have no org project behind
    // them: membership in the context is the whole rule.
    if (row.backend === 'cloud') {
      return (
        row.owner?.type === 'cloud-organization' &&
        row.owner.organizationId === organizationId
      );
    }
    // The organization's own Chats (CAN-3537): the catalog lists projects
    // only, so it is kept by its id, as desktop lists it for every member.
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
    // The organization's Chats lists its own chats, as on desktop (CAN-3537);
    // a chat with no project is Personal.
    standaloneChats: snapshot.standaloneChats.filter(
      (chat) =>
        chat.projectLocalId !== undefined && localIds.has(chat.projectLocalId),
    ),
  };
}
