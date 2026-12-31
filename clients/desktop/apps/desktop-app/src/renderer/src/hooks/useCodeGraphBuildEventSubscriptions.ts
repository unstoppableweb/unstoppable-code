import { useEffect } from 'react';
import type { CodeGraphBuildStatusChangedEvent } from '@canopy/desktop-shared/types';
import { useCodeGraphBuildStore } from '@/stores/codeGraphBuildStore';

export function useCodeGraphBuildEventSubscriptions(): void {
  useEffect(() => {
    const unsubscribe = window.api.onCodeGraphBuildStatusChanged(
      (event: CodeGraphBuildStatusChangedEvent) => {
        useCodeGraphBuildStore
          .getState()
          .setBuilding(
            event.projectId,
            event.worktreeId,
            event.status === 'building',
          );
      },
    );
    return unsubscribe;
  }, []);
}
