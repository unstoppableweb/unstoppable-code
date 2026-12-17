import { useEffect, useMemo } from 'react';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  withOrganizationProvided,
  type OrganizationProvidedItem,
  type UnifiedPluginEntry,
} from '@canopy/ui-shared/lib';
import { findOrganizationName } from '@/lib/organizationName';
import { useOrganizationLayerStore } from '@/stores/organizationLayerStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

/**
 * Customize's list with what organizations pushed to this computer's
 * projects (CAN-6237): each organization project's layer, read the way its
 * chats read it.
 */
export function useOrganizationProvidedEntries(
  entries: readonly UnifiedPluginEntry[],
): readonly UnifiedPluginEntry[] {
  const projects = useProjectsStore((state) => state.projects);
  const views = useOrganizationLayerStore((state) => state.views);
  const load = useOrganizationLayerStore((state) => state.load);
  const organizations = useWorkspaceContextStore(
    (store) => store.state.organizations,
  );
  // A layer belongs to the workspace; any one of its chat targets reads it.
  const targets = useMemo(
    () =>
      projects.flatMap((project) => {
        if (!project.owner) return [];
        const worktreeId =
          project.type === 'cowork' ? project.id : project.worktrees[0]?.uuid;
        if (worktreeId === undefined) return [];
        return [
          {
            projectId:
              project.type === 'cowork'
                ? STANDALONE_CHAT_PROJECT_ID
                : project.id,
            worktreeId,
            name: project.name,
          },
        ];
      }),
    [projects],
  );
  useEffect(() => {
    // The store's own listeners keep a loaded view fresh; read only new ones.
    const loaded = useOrganizationLayerStore.getState().views;
    for (const target of targets)
      if (loaded[`${target.projectId}/${target.worktreeId}`] === undefined)
        void load(target.projectId, target.worktreeId);
  }, [load, targets]);
  return useMemo(() => {
    const provided = targets.flatMap((target) => {
      const view = views[`${target.projectId}/${target.worktreeId}`];
      if (!view) return [];
      const organizationName =
        findOrganizationName(organizations, view.organizationId) ?? undefined;
      return view.items.flatMap((item): OrganizationProvidedItem[] =>
        item.ref.kind === 'skill' || item.ref.kind === 'plugin'
          ? [
              {
                name: item.name,
                ref: item.ref,
                ...(organizationName ? { organizationName } : {}),
                ...(item.source === 'project' ? { project: target.name } : {}),
              },
            ]
          : [],
      );
    });
    return withOrganizationProvided(entries, provided);
  }, [entries, organizations, targets, views]);
}
