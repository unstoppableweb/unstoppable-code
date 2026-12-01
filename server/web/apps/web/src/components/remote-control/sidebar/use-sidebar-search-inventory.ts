'use client';

import { useMemo } from 'react';
import type { SidebarSurfaceProps } from '@canopy/ui-app';
import {
  buildSidebarChatSearchCandidates,
  snapshotWorkspaceMatchesContext,
  type SidebarChatSearchResult,
} from '@canopy/ui-app/sidebar';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import { useRemoteControlOrgProjectCatalog } from '../org-project-catalog-context';
import { scopeSnapshotToOrgCatalog } from '../org-project-catalog-projection';
import type { SidebarValue } from './sidebar-store';

const EMPTY_SNAPSHOT: SidebarSurfaceProps['snapshot'] = {
  workspaces: [],
  worktrees: [],
  standaloneChats: [],
};

export interface SidebarSearchInventory {
  /** The rows the rail paints: in an organization, its projects only. */
  readonly snapshot: SidebarSurfaceProps['snapshot'];
  /** The selected context, when contexts are on. */
  readonly context: SidebarSurfaceProps['context'];
  /**
   * Every chat in the active context, including projects beyond the rail's
   * page: what the sidebar search and the search palette list.
   */
  readonly candidates: readonly SidebarChatSearchResult[];
  /**
   * The workspaces the active context shows, so search lists only their
   * worktrees: in Personal, the rail hides organization-owned projects.
   */
  readonly contextWorkspaces: SidebarSurfaceProps['snapshot']['workspaces'];
}

/**
 * The rail's rows and searchable chats for the selected context, read the
 * same way by the rail (`AppSidebar`) and the search palette.
 */
export function useSidebarSearchInventory(
  value: SidebarValue,
): SidebarSearchInventory {
  const { context, catalog } = useRemoteControlOrgProjectCatalog();
  const { enabled: contextEnabled } = useWorkspaceContextOrganizations();
  const baseSnapshot = value.snapshot ?? EMPTY_SNAPSHOT;
  // The organization sidebar lists the same rows desktop does (CAN-3537):
  // the real projects, never the catalog. Catalog projects are added from the
  // Add project dialog, which renders the shared catalog list.
  const snapshot = useMemo(
    () =>
      context === null
        ? baseSnapshot
        : scopeSnapshotToOrgCatalog(
            baseSnapshot,
            context.organizationId,
            catalog.projects,
          ),
    [baseSnapshot, context, catalog.projects],
  );
  const sidebarContext = useMemo(
    (): SidebarSurfaceProps['context'] =>
      contextEnabled ? (context ?? { kind: 'personal' }) : undefined,
    [contextEnabled, context],
  );
  const linkedPersonalWorkspaceIds =
    value.surfaceProps.linkedPersonalWorkspaceIds;
  // Search the complete active context, including projects beyond the page.
  const contextWorkspaces = useMemo(
    () =>
      snapshot.workspaces.filter((workspace) =>
        snapshotWorkspaceMatchesContext(
          workspace,
          sidebarContext,
          linkedPersonalWorkspaceIds,
        ),
      ),
    [snapshot.workspaces, sidebarContext, linkedPersonalWorkspaceIds],
  );
  const candidates = useMemo(() => {
    const workspaces = contextWorkspaces;
    const workspaceIds = new Set(
      workspaces.map((workspace) => workspace.localId),
    );
    return buildSidebarChatSearchCandidates({
      workspaces,
      worktrees: snapshot.worktrees,
      standaloneChats:
        sidebarContext === undefined
          ? snapshot.standaloneChats
          : snapshot.standaloneChats.filter((chat) =>
              chat.projectLocalId === undefined
                ? sidebarContext.kind === 'personal'
                : workspaceIds.has(chat.projectLocalId),
            ),
      worktreeChats: value.worktreeChats,
    });
  }, [snapshot, contextWorkspaces, sidebarContext, value.worktreeChats]);
  return useMemo(
    () => ({
      snapshot,
      context: sidebarContext,
      candidates,
      contextWorkspaces,
    }),
    [snapshot, sidebarContext, candidates, contextWorkspaces],
  );
}
