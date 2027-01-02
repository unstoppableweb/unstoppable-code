import { purgeTerminalWorktree } from '@canopy/app-state/terminal';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { advancePanelHydrationGeneration } from '@/lib/panels/hydration-generation';
import { useBrowserStore } from './browserStore';
import { useChatStore } from './chatStore';
import { makeWorktreePanelKey, usePanelLayoutStore } from './panelLayoutStore';
import { usePanelWindowsStore } from './panelWindowsStore';
import { releasePipelinePanelUiForOwner } from './pipelinePanelUiStore';
import { useWorkspaceLayoutModeStore } from './workspaceLayoutModeStore';

interface WorktreeIncarnation {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
  readonly listed: boolean;
}

export interface ReturnedWorktree {
  readonly projectId: string;
  readonly worktreeId: string;
}

const incarnations = new Map<string, WorktreeIncarnation>();

export function trackWorktreeIncarnations(
  projects: readonly SidebarItem[],
): ReturnedWorktree[] {
  const returned: ReturnedWorktree[] = [];
  const listedKeys = new Set<string>();
  for (const project of projects) {
    if (project.type === 'cowork') continue;
    for (const worktree of project.worktrees) {
      const key = makeWorktreePanelKey(project.id, worktree.uuid);
      listedKeys.add(key);
      const previous = incarnations.get(key);
      if (
        previous !== undefined &&
        !previous.listed &&
        previous.createdAt !== worktree.createdAt
      ) {
        returned.push({ projectId: project.id, worktreeId: worktree.uuid });
      }
      if (
        previous === undefined ||
        !previous.listed ||
        previous.createdAt !== worktree.createdAt
      ) {
        incarnations.set(key, {
          projectId: project.id,
          worktreeId: worktree.uuid,
          createdAt: worktree.createdAt,
          listed: true,
        });
      }
    }
  }
  incarnations.forEach((incarnation, key) => {
    if (incarnation.listed && !listedKeys.has(key)) {
      incarnations.set(key, { ...incarnation, listed: false });
    }
  });
  return returned;
}

export function resetWorktreeIncarnationRendererState({
  projectId,
  worktreeId,
}: ReturnedWorktree): void {
  const key = makeWorktreePanelKey(projectId, worktreeId);
  useChatStore.getState().cleanupWorktree(projectId, worktreeId);
  useChatStore.getState().dropWorktreeQueuedState(projectId, worktreeId);
  purgeTerminalWorktree(projectId, worktreeId);
  useBrowserStore.getState().forgetWorktree(projectId, worktreeId);
  usePanelWindowsStore.getState().disposeWorktreeAuxWindows(key);
  usePanelLayoutStore.getState().disposeLayout(key);
  releasePipelinePanelUiForOwner(key);
  advancePanelHydrationGeneration(key);
  useWorkspaceLayoutModeStore.getState().dispose(key);
  void import('@/lib/panels/chat-panel-sync').then((sync) => {
    if (usePanelLayoutStore.getState().layouts[key] === undefined) {
      sync.forgetChatPanelSyncWorktree(key);
    }
  });
}
