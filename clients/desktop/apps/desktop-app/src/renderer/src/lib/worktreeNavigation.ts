import { type SidebarItem } from '@canopy/desktop-shared/types';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import { isCoworkChatTarget, isCoworkWorkspaceId } from './cowork';
import { canOpenPairedComputerTask } from '@/stores/oneWindowStore';

export function isPairedChatScope(
  projectId: string,
  worktreeId: string,
): boolean {
  const project = parseAuthorityQualifiedId(projectId)?.authority;
  const worktree = parseAuthorityQualifiedId(worktreeId)?.authority;
  return (
    project?.kind === 'paired-computer' &&
    worktree?.kind === 'paired-computer' &&
    project.deviceId === worktree.deviceId
  );
}

export function canNavigateToWorktreeFromSidebarItems(
  projects: SidebarItem[],
  projectId: string,
  worktreeId: string,
  hasHydratedProjects: boolean,
): boolean {
  if (isCoworkWorkspaceId(projectId, projects)) {
    return true;
  }

  if (isCoworkChatTarget(projectId)) {
    return true;
  }

  if (isPairedChatScope(projectId, worktreeId)) {
    return canOpenPairedComputerTask(projectId);
  }

  const project = projects.find((candidate) => candidate.id === projectId);
  if (!project) {
    return !hasHydratedProjects;
  }

  return (
    project.type !== 'cowork' &&
    project.worktrees.some((worktree) => worktree.uuid === worktreeId)
  );
}
