import { useCallback, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { WorktreeDiscardOffer } from '@canopy/app-state';
import {
  WorktreeDiscardHost,
  type WorktreeDiscarded,
} from '@canopy/ui-app/worktree-discard';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { removePromptStashesForScope } from '@/lib/promptStashStorage';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  cleanupUnlistedWorktreeRendererState,
  useProjectsStore,
} from '@/stores/projectsStore';
import { finishWorktreeArchive } from './finishWorktreeArchive';

export function showRefusalNotice(offer: WorktreeDiscardOffer): void {
  useGitHubStore.getState().addToast(offer.message, 'error', undefined, {
    category: 'Worktree',
    projectId: offer.workspaceId,
    worktreeId: offer.worktreeId,
    forceInApp: true,
    suppressOsNotification: true,
  });
}

export function DesktopWorktreeDiscardHost(): JSX.Element {
  const onDiscarded = useCallback(
    ({
      workspaceId,
      worktreeId,
      warnings,
      removedTemporaryWorkspaceId,
      retainedArchive,
      expectedCreatedAt,
    }: WorktreeDiscarded): void => {
      for (const warning of warnings) {
        useGitHubStore.getState().addToast(warning, 'warning', undefined, {
          category: 'Worktree',
          projectId: workspaceId,
          worktreeId,
        });
      }
      if (retainedArchive) {
        void useArchivedContainersStore
          .getState()
          .settleDeleted(workspaceId, worktreeId);
        return;
      }
      if (expectedCreatedAt) {
        void useProjectsStore
          .getState()
          .loadProjects({ silent: true, requireSuccess: true })
          .then(() => {
            if (cleanupUnlistedWorktreeRendererState(workspaceId, worktreeId)) {
              removePromptStashesForScope(workspaceId, worktreeId);
              finishWorktreeArchive({
                projectId: workspaceId,
                worktreeId,
                refreshReferenceRepos: false,
              });
            }
          })
          .catch((error: unknown) => {
            reportClientAppError(error);
          });
        return;
      }
      removePromptStashesForScope(workspaceId, worktreeId);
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
    <WorktreeDiscardHost
      client={ipcCanopyClient}
      notify={showRefusalNotice}
      onDiscarded={onDiscarded}
    />
  );
}
