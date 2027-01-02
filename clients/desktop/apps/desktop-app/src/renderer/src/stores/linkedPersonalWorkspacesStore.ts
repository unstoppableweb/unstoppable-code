import { create } from 'zustand';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

export interface LinkedPersonalWorkspacesState {
  ids: readonly string[];
  organizationId: string | null;
  projectIds: readonly string[];
  resolvedOrganizationId: string | null;
  setIds: (ids: readonly string[], organizationId: string | null) => void;
  setProjectIds: (
    projectIds: readonly string[],
    resolvedOrganizationId: string | null,
  ) => void;
}

const EMPTY_IDS: readonly string[] = [];

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export function linkedPersonalWorkspaceIdsForContext(
  state: Pick<LinkedPersonalWorkspacesState, 'ids' | 'organizationId'>,
  context: WorkspaceContext | undefined,
): readonly string[] {
  return context?.kind === 'organization' &&
    state.organizationId === context.organizationId
    ? state.ids
    : EMPTY_IDS;
}

export const useLinkedPersonalWorkspacesStore =
  create<LinkedPersonalWorkspacesState>((set, get) => ({
    ids: EMPTY_IDS,
    organizationId: null,
    projectIds: EMPTY_IDS,
    resolvedOrganizationId: null,
    setIds: (ids, organizationId): void => {
      const current = get();
      if (
        current.organizationId === organizationId &&
        sameIds(current.ids, ids)
      ) {
        return;
      }
      set({
        ids: ids.length === 0 ? EMPTY_IDS : [...ids],
        organizationId,
      });
    },
    setProjectIds: (projectIds, resolvedOrganizationId): void => {
      const current = get();
      if (
        sameIds(current.projectIds, projectIds) &&
        current.resolvedOrganizationId === resolvedOrganizationId
      )
        return;
      set({
        projectIds: projectIds.length === 0 ? EMPTY_IDS : [...projectIds],
        resolvedOrganizationId,
      });
    },
  }));
