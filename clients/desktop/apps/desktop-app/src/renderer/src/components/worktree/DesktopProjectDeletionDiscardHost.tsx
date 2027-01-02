import { useCallback, type JSX } from 'react';
import type { ProjectDeletionItemDiscarded } from '@canopy/app-state/worktree-discard';
import { ProjectDeletionDiscardHost } from '@canopy/ui-app/worktree-discard';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { removePromptStashesForScope } from '@/lib/promptStashStorage';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { finishWorktreeArchive } from './finishWorktreeArchive';

export function DesktopProjectDeletionDiscardHost(): JSX.Element {
  const onItemDiscarded = useCallback(
    ({
      workspaceId,
      worktreeId,
      warnings,
      removedTemporaryWorkspaceId,
      retainedArchive,
    }: ProjectDeletionItemDiscarded): void => {
      for (const warning of warnings) {
        useGitHubStore.getState().addToast(warning, 'warning', undefined, {
          category: 'Worktree',
          projectId: workspaceId,
          worktreeId,
        });
      }
      removePromptStashesForScope(workspaceId, worktreeId);
      if (retainedArchive) return;
      void useProjectsStore
        .getState()
        .reconcileArchivedWorktree(
          workspaceId,
          worktreeId,
          removedTemporaryWorkspaceId ? { removedTemporaryWorkspaceId } : {},
        );
      finishWorktreeArchive({
        projectId: workspaceId,
        worktreeId,
        refreshReferenceRepos: false,
      });
    },
    [],
  );
  return (
    <ProjectDeletionDiscardHost
      client={ipcCanopyClient}
      onItemDiscarded={onItemDiscarded}
    />
  );
}
