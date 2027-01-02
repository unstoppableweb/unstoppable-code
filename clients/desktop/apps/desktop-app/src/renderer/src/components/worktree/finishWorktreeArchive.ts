import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { releasePipelinePanelUiForOwner } from '@/stores/pipelinePanelUiStore';

export interface FinishWorktreeArchiveInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly refreshReferenceRepos: boolean;
}

export function finishWorktreeArchive({
  projectId,
  worktreeId,
  refreshReferenceRepos,
}: FinishWorktreeArchiveInput): void {
  const worktreePanelKey = makeWorktreePanelKey(projectId, worktreeId);
  usePanelWindowsStore.getState().disposeWorktreeAuxWindows(worktreePanelKey);
  usePanelLayoutStore.getState().disposeLayout(worktreePanelKey);
  releasePipelinePanelUiForOwner(worktreePanelKey);

  if (refreshReferenceRepos) {
    void window.api.requestWorkspaceReferenceRepoRefresh({
      workspaceId: projectId,
    });
  }
}
