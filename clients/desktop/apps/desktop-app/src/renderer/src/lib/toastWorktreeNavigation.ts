import type { ToastOrigin } from '@canopy/ui-shared/lib';
import { openInWorkspaceContext } from '@/lib/contextScope';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';

export function canNavigateToToastWorktree(
  projectId: string,
  worktreeId: string,
): boolean {
  const { projects, hasHydratedProjects } = useProjectsStore.getState();
  return canNavigateToWorktreeFromSidebarItems(
    projects,
    projectId,
    worktreeId,
    hasHydratedProjects,
  );
}

export function navigateToToastWorktree(
  projectId: string,
  worktreeId: string,
  openChat?: () => void,
): boolean {
  if (!canNavigateToToastWorktree(projectId, worktreeId)) return false;

  if (openChat) {
    openChat();
    return true;
  }

  dismissPageLikeViewers();
  useNavigationStore.getState().navigate('main');
  useChatStore.getState().selectWorktree(projectId, worktreeId);
  return true;
}

export function openToastWorktreeInContext(
  projectId: string,
  worktreeId: string,
): void {
  openInWorkspaceContext(projectId, (): void => {
    navigateToToastWorktree(projectId, worktreeId);
  });
}

export function worktreeToastOrigin(
  projectId: string,
  worktreeId: string,
): ToastOrigin {
  return {
    label: 'Open worktree',
    open: (): void => openToastWorktreeInContext(projectId, worktreeId),
  };
}
