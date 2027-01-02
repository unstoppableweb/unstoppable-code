import { useMemo } from 'react';
import type {
  ArchivedContainerSummary,
  SidebarItem,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { worktreeNameFromId } from '@canopy/protocol/worktree-branch-names';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { getArchivedContainerDisplayName } from '@/lib/archivedContainerDisplay';
import {
  useArchivedContainersStore,
  type PendingArchivedContainer,
} from '@/stores/archivedContainersStore';
import { useBranchDisplayStore } from '@/stores/branchDisplayStore';

export type LiveWorktreeName = (row: WorktreeData) => string | null | undefined;

export interface ArchivedWorktreeNameSources {
  readonly byWorkspace: Readonly<
    Record<string, readonly ArchivedContainerSummary[] | undefined>
  >;
  readonly pendingByWorkspace: Readonly<
    Record<string, readonly PendingArchivedContainer[] | undefined>
  >;
  readonly getBranchDisplayName: (branchName: string) => string;
}

export interface WorktreeNameForIdInput {
  readonly projects: readonly SidebarItem[];
  readonly projectId: string | undefined;
  readonly worktreeId: string;
  readonly liveName?: LiveWorktreeName;
  readonly archive?: ArchivedWorktreeNameSources;
}

export function nonBlankName(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

export function findLiveCodeWorktree(
  projects: readonly SidebarItem[],
  projectId: string | undefined,
  worktreeId: string,
): WorktreeData | undefined {
  if (projectId === undefined) return undefined;
  const project = projects.find((entry) => entry.id === projectId);
  if (project === undefined || project.type === 'cowork') return undefined;
  return project.worktrees.find((entry) => entry.uuid === worktreeId);
}

export function readArchivedWorktreeNameSources(): ArchivedWorktreeNameSources {
  const { byWorkspace, pendingByWorkspace } =
    useArchivedContainersStore.getState();
  return {
    byWorkspace,
    pendingByWorkspace,
    getBranchDisplayName: useBranchDisplayStore.getState().getDisplayName,
  };
}

function archivedName(
  displayName: string,
  worktreeId: string,
  worktreeName: string | undefined,
): string | undefined {
  const name = nonBlankName(displayName);
  if (name !== undefined && name !== worktreeId) return name;
  const generated = nonBlankName(worktreeName);
  return generated !== worktreeId ? generated : undefined;
}

export function archivedWorktreeNameForId(
  archive: ArchivedWorktreeNameSources,
  projectId: string | undefined,
  worktreeId: string,
): string | undefined {
  if (projectId === undefined) return undefined;
  const summary = archive.byWorkspace[projectId]?.find(
    (entry) => entry.kind === 'worktree' && entry.id === worktreeId,
  );
  if (summary !== undefined) {
    const name = archivedName(
      getArchivedContainerDisplayName(summary, archive.getBranchDisplayName),
      worktreeId,
      summary.worktreeName,
    );
    if (name !== undefined) return name;
  }
  const pending = archive.pendingByWorkspace[projectId]?.find(
    (entry) => entry.kind === 'worktree' && entry.containerId === worktreeId,
  );
  if (pending === undefined) return undefined;
  return archivedName(
    getArchivedContainerDisplayName(
      {
        id: pending.containerId,
        kind: pending.kind,
        name: pending.name,
        ...(pending.branchName !== undefined
          ? { branchName: pending.branchName }
          : {}),
      },
      archive.getBranchDisplayName,
    ),
    worktreeId,
    undefined,
  );
}

export function worktreeNameForId(input: WorktreeNameForIdInput): string {
  if (
    input.projects.find((entry) => entry.id === input.projectId)?.type ===
    'cowork'
  ) {
    return input.worktreeId;
  }
  const row = findLiveCodeWorktree(
    input.projects,
    input.projectId,
    input.worktreeId,
  );
  if (row !== undefined) {
    const liveName = input.liveName ?? worktreeNameOf;
    const name =
      nonBlankName(liveName(row)) ?? nonBlankName(worktreeNameOf(row));
    if (name !== undefined) return name;
  }
  const archive = input.archive ?? readArchivedWorktreeNameSources();
  return (
    archivedWorktreeNameForId(archive, input.projectId, input.worktreeId) ??
    worktreeNameFromId(input.worktreeId)
  );
}

export function useArchivedWorktreeNameSources(): ArchivedWorktreeNameSources {
  const byWorkspace = useArchivedContainersStore((state) => state.byWorkspace);
  const pendingByWorkspace = useArchivedContainersStore(
    (state) => state.pendingByWorkspace,
  );
  const getBranchDisplayName = useBranchDisplayStore(
    (state) => state.getDisplayName,
  );
  const mappingsVersion = useBranchDisplayStore(
    (state) => state.mappingsVersion,
  );
  return useMemo(
    (): ArchivedWorktreeNameSources => ({
      byWorkspace,
      pendingByWorkspace,
      getBranchDisplayName: (branchName: string): string =>
        getBranchDisplayName(branchName),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mappingsVersion invalidates the mapper cache
    [byWorkspace, pendingByWorkspace, getBranchDisplayName, mappingsVersion],
  );
}

export function useWorktreeNameForId(
  input: Omit<WorktreeNameForIdInput, 'archive'>,
): string {
  const archive = useArchivedWorktreeNameSources();
  return worktreeNameForId({ ...input, archive });
}
