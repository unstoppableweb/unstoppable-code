// Worktree incarnations: a worktree restored from the archive keeps its UUID,
// so it comes back under the same `${projectId}/${worktreeId}` key with a new
// `createdAt`. Renderer state cached under that key for the archived
// incarnation (chat tabs and sync scope, panel layout, terminals, browser
// sessions) must not be shown for the restored one. The projects store feeds
// every change of its list here; a key that left the list and returns with a
// different `createdAt` is reset so it loads like a never-seen worktree.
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
  /** Whether the key was in the most recent list. */
  readonly listed: boolean;
}

export interface ReturnedWorktree {
  readonly projectId: string;
  readonly worktreeId: string;
}

// Absent keys are kept (not deleted) so that a row an optimistic archive hid
// and a rollback restored, with the same createdAt, keeps its state.
const incarnations = new Map<string, WorktreeIncarnation>();

/**
 * Records the worktrees in `projects` and returns those that were absent
 * from the previous list and came back with a different `createdAt`. A
 * `createdAt` that changes while the row stays listed is the same
 * incarnation (a creation timestamp settling) and only updates the record.
 */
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

/**
 * Drops every renderer cache held under a worktree key, without calling the
 * backend, so its next selection hydrates chats, layout, terminals, and
 * browser sessions from main again. The archived incarnation's files are
 * gone, so no pending layout save is flushed: `disposeLayout` cancels it.
 */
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
  // Fences any restore-or-default load still running for the old layout.
  advancePanelHydrationGeneration(key);
  useWorkspaceLayoutModeStore.getState().dispose(key);
  // Loaded on demand: the sync module pulls in the panel and terminal graph,
  // which the projects store must not evaluate. Its active-tab history for a
  // disposed layout is bookkeeping, so it is forgotten a tick later, unless
  // the restored worktree's layout was already built and owns it.
  void import('@/lib/panels/chat-panel-sync').then((sync) => {
    if (usePanelLayoutStore.getState().layouts[key] === undefined) {
      sync.forgetChatPanelSyncWorktree(key);
    }
  });
}
