import { useCallback, useEffect, useRef } from 'react';
import type { AppAdvisorWatcherDestination } from '@canopy/desktop-shared/types';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import type { WatcherRecipientGroup } from '@/components/watchers/WatcherRecipientPicker';
import { useWatcherRecipientGroups } from '@/components/watchers/useWatcherRecipientGroups';

type AppAdvisorPipelineWatcherSetups = Parameters<
  typeof window.pipelines.execute
>[1]['appAdvisorPipelineWatchers'];

export interface PipelineWatcherSelection {
  destination: AppAdvisorWatcherDestination;
  followUpInstruction?: string;
}

export interface PipelineRunWatcherWiring {
  recipientGroups: WatcherRecipientGroup[];
  onWatcherSelectionChange: (
    selection: PipelineWatcherSelection | null,
  ) => void;
  appAdvisorPipelineWatchers: () => AppAdvisorPipelineWatcherSetups | undefined;
  reset: () => void;
}

export function usePipelineRunWatcher(
  worktree: { projectId: string; worktreeId: string } | null,
): PipelineRunWatcherWiring {
  const recipientGroups = useWatcherRecipientGroups({ worktree });
  const selectedRef = useRef<PipelineWatcherSelection | null>(null);

  useEffect(() => {
    const unsubscribe = useAppAdvisorWatchersStore.getState().subscribeBridge();
    void useAppAdvisorWatchersStore.getState().hydrate();
    return unsubscribe;
  }, []);

  const onWatcherSelectionChange = useCallback(
    (selection: PipelineWatcherSelection | null): void => {
      selectedRef.current = selection;
    },
    [],
  );

  const appAdvisorPipelineWatchers = useCallback(():
    | AppAdvisorPipelineWatcherSetups
    | undefined => {
    const selection = selectedRef.current;
    if (!selection) return undefined;
    return [
      {
        destination: selection.destination,
        watcher: {
          ...(selection.followUpInstruction
            ? { followUpInstruction: selection.followUpInstruction }
            : {}),
        },
      },
    ];
  }, []);

  const reset = useCallback((): void => {
    selectedRef.current = null;
  }, []);

  return {
    recipientGroups,
    onWatcherSelectionChange,
    appAdvisorPipelineWatchers,
    reset,
  };
}
