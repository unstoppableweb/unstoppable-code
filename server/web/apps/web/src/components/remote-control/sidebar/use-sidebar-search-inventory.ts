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
  readonly snapshot: SidebarSurfaceProps['snapshot'];
  readonly context: SidebarSurfaceProps['context'];
  readonly candidates: readonly SidebarChatSearchResult[];
  readonly contextWorkspaces: SidebarSurfaceProps['snapshot']['workspaces'];
}

export function useSidebarSearchInventory(
  value: SidebarValue,
): SidebarSearchInventory {
  const { context, catalog } = useRemoteControlOrgProjectCatalog();
  const { enabled: contextEnabled } = useWorkspaceContextOrganizations();
  const baseSnapshot = value.snapshot ?? EMPTY_SNAPSHOT;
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
