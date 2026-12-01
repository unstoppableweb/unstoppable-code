import { type SidebarItem } from '@canopy/desktop-shared/types';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import { isCoworkChatTarget, isCoworkWorkspaceId } from './cowork';
import { canOpenPairedComputerTask } from '@/stores/oneWindowStore';

/**
 * Whether a project and task id name one paired computer's task (CAN-8042):
 * both qualified for the same paired computer. A local project id with a
 * paired task id, or ids of two computers, is not a paired task.
 */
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
  // Cowork Work Entries occupy the worktreeId slot and are not statically
  // known here (they live in the per-workspace work-entries registry), so
  // any worktreeId under a cowork workspace is treated as navigable —
  // matching the legacy-sentinel branch's permissiveness below. Selection
  // safety (only real entries get selected) is enforced by the standalone
  // chat store.
  if (isCoworkWorkspaceId(projectId, projects)) {
    return true;
  }

  if (isCoworkChatTarget(projectId)) {
    return true;
  }

  // A paired computer's task is never in this computer's projects store.
  // `selectWorktree` opens it as the paired chat, never as the selection,
  // and only while the one-window switch is on and it is still paired.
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
