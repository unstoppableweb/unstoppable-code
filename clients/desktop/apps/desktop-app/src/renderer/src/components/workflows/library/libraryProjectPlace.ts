import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { useMemo } from 'react';
import { NEW_WORKTREE_DISPLAY_NAME } from '@canopy/desktop-shared/lib/default-worktree-branch';
import type { SidebarItem, WorktreeData } from '@canopy/desktop-shared/types';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { getWorktreeBranchDisplayName } from '@/lib/worktreeDisplayName';
import { useBranchDisplayStore } from '@/stores/branchDisplayStore';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';

export interface LibraryWorktreePlace {
  readonly kind: 'worktree';
  readonly projectId: string;
  readonly projectName: string;
  readonly worktreeId: string;
  readonly worktreeName: string;
  readonly otherWorktreeIds: readonly string[];
}

export type LibraryProjectPlace =
  | LibraryWorktreePlace
  | { readonly kind: 'no-worktree' }
  | { readonly kind: 'folder' };

export function libraryWorktreeName(
  worktree: Pick<WorktreeData, 'displayName' | 'branchName' | 'label'>,
  getBranchDisplayName: (branchName: string) => string = (branchName) =>
    branchName,
): string {
  return (
    worktree.label ??
    getWorktreeBranchDisplayName({
      rawBranch: worktree.branchName,
      worktreeName: worktreeNameOf(worktree),
      hasMultipleBranches: false,
      getBranchDisplayName,
      defaultDisplayName: NEW_WORKTREE_DISPLAY_NAME,
    })
  );
}

export function resolveLibraryProjectPlace(
  selected: { readonly projectId: string; readonly worktreeId: string } | null,
  projects: readonly SidebarItem[],
  getBranchDisplayName?: (branchName: string) => string,
): LibraryProjectPlace {
  if (!selected) return { kind: 'no-worktree' };
  const project = projects.find((item) => item.id === selected.projectId);
  if (!project || project.type === 'cowork') return { kind: 'folder' };
  const worktree = project.worktrees.find(
    (candidate) => candidate.uuid === selected.worktreeId,
  );
  if (!worktree) return { kind: 'folder' };
  return {
    kind: 'worktree',
    projectId: project.id,
    projectName: getWorkspaceDisplayName(project),
    worktreeId: worktree.uuid,
    worktreeName: libraryWorktreeName(worktree, getBranchDisplayName),
    otherWorktreeIds: project.worktrees
      .filter((candidate) => candidate.uuid !== worktree.uuid)
      .map((candidate) => candidate.uuid),
  };
}

export function useLibraryProjectPlace(): LibraryProjectPlace {
  const selected = useChatStore((state) => state.selectedWorktree);
  const projects = useProjectsStore((state) => state.projects);
  const getDisplayName = useBranchDisplayStore((s) => s.getDisplayName);
  const mappingsVersion = useBranchDisplayStore((s) => s.mappingsVersion);
  return useMemo(
    () => resolveLibraryProjectPlace(selected, projects, getDisplayName),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mappingsVersion invalidates cache
    [selected, projects, getDisplayName, mappingsVersion],
  );
}
