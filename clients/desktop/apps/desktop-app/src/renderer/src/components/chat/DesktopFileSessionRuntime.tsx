import { useLayoutEffect, type JSX } from 'react';
import { useFileViewerStoreApi } from '@canopy/app-state';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { useFileTabUiStore } from '@/stores/fileTabUiStore';
import { useProjectsStore } from '@/stores/projectsStore';

export function DesktopFileSessionRuntime(): JSX.Element | null {
  const storeApi = useFileViewerStoreApi();

  useLayoutEffect(() => {
    const detach = desktopFileSessionController.attachStore(storeApi, {
      onSaveCommitted: (request): void => {
        useProjectsStore
          .getState()
          .fastRefreshWorktreeDiffStats(request.projectId, request.worktreeId, {
            bypassFreshness: true,
          });
      },
    });
    desktopFileSessionController.setAutoSaveEnabled(
      useFileTabUiStore.getState().autoSaveEnabled,
    );
    const unsubscribePreference = useFileTabUiStore.subscribe((state) => {
      desktopFileSessionController.setAutoSaveEnabled(state.autoSaveEnabled);
    });
    return (): void => {
      unsubscribePreference();
      detach();
    };
  }, [storeApi]);

  return null;
}
