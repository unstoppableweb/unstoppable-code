/**
 * A code worktree's display name from its ID, for surfaces that hold only the
 * ID. A worktree's ID is a UUID, so it is never shown as its name.
 *
 * Resolution order:
 * 1. the live row in the given projects, through the surface's own preference
 *    (`liveName`; default `worktreeNameOf`), then the row's generated name;
 * 2. the archived summary, or the pending archive placeholder, already in the
 *    archived-containers store, by the archive display rule;
 * 3. `worktreeNameFromId`: neutral copy for a UUID, or the ID itself for a
 *    legacy name-keyed ID (which is the worktree's name).
 *
 * Reads only data already loaded in the renderer: never loads the archive
 * list and never calls IPC. Empty and whitespace-only strings count as
 * missing. Cowork entries are not code worktrees; callers keep their own
 * naming for them.
 *
 * This module must not import `projectsStore` (which imports it); callers
 * pass the projects they already read.
 */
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

/** A surface's preferred name for a live row; blank or absent falls through. */
export type LiveWorktreeName = (row: WorktreeData) => string | null | undefined;

/** Archive data the resolver reads, already loaded in the renderer. */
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
  /** The worktree's project; without it only the final fallback applies. */
  readonly projectId: string | undefined;
  readonly worktreeId: string;
  /** Default: `worktreeNameOf(row)`. */
  readonly liveName?: LiveWorktreeName;
  /** Default: the archived-containers store's current state. */
  readonly archive?: ArchivedWorktreeNameSources;
}

/** The trimmed string, or undefined when it is absent, empty or whitespace. */
export function nonBlankName(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/** The live code worktree row with this ID, or undefined (cowork included). */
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

/** Current archive data from the stores, for non-React callers. */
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
  // The archive rule may fall back to the container ID; never show that.
  if (name !== undefined && name !== worktreeId) return name;
  const generated = nonBlankName(worktreeName);
  return generated !== worktreeId ? generated : undefined;
}

/**
 * The archived (or pending-archive) name for a code worktree ID, or undefined
 * when the renderer has no loaded archive data for it.
 */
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

/** A code worktree's display name by ID; never the UUID. */
export function worktreeNameForId(input: WorktreeNameForIdInput): string {
  // A Cowork entry is not a worktree; keep its ID as before, so it is never
  // called an untitled worktree. Callers that can name entries do so first.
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

/**
 * Archive data for React surfaces. Re-renders when summaries, pending
 * placeholders or branch display mappings change; reads no IPC.
 */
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
      // A new mapper identity per mappings version invalidates memoized names.
      getBranchDisplayName: (branchName: string): string =>
        getBranchDisplayName(branchName),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mappingsVersion invalidates the mapper cache
    [byWorkspace, pendingByWorkspace, getBranchDisplayName, mappingsVersion],
  );
}

/** `worktreeNameForId` for React surfaces, subscribed to archive data. */
export function useWorktreeNameForId(
  input: Omit<WorktreeNameForIdInput, 'archive'>,
): string {
  const archive = useArchivedWorktreeNameSources();
  return worktreeNameForId({ ...input, archive });
}
