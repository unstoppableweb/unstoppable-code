import { useCallback, useMemo, type JSX } from 'react';
import { ProcessIcon } from '@canopy/ui-shared/icons';
import type { BackgroundProcess } from '@canopy/desktop-shared/types';
import { ActivitySection, type CollapsedIconColor } from './ActivitySection';
import {
  BackgroundTasksList,
  backgroundTasksHeaderChrome,
  type BackgroundTasksSectionHostModel,
} from '@canopy/ui-app';
import { backgroundProcessToTask } from '@/lib/background-tasks';
import { useBackgroundTaskActions } from './useBackgroundTaskActions';
import { PairedActivityUpdateNotice } from './PairedActivityUpdateNotice';
import { usePairedActivityReads } from './usePairedActivityReads';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useEarlyAccessTitle } from '@/lib/earlyAccessTitles';
import {
  BACKGROUND_PROCESSES_UI_STATE_KEY,
  reportBackgroundProcessSelection,
  selectedBackgroundProcessTaskId,
} from '@/lib/current-ui-state/backgroundProcessesUiState';

/**
 * A paired task's processes come from its transcripts only, so their counts
 * would claim too much: its computer's live status doesn't reach these rows
 * yet, and an older computer serves none (CAN-7777, CAN-8856).
 */
const PAIRED_HEADER_CHROME = {
  update: { subtitle: 'Update needed', collapsedIconColor: 'muted' },
  transcript: {
    subtitle: 'Live status not available yet',
    collapsedIconColor: 'muted',
  },
} as const;

// eslint-disable-next-line react-refresh/only-export-components
export function useBackgroundProcessesHeaderChrome(
  processes: readonly BackgroundProcess[],
  projectId: string,
): { subtitle: string; collapsedIconColor: CollapsedIconColor } {
  const reads = usePairedActivityReads(projectId);
  if (reads === 'local') return backgroundTasksHeaderChrome(processes);
  return PAIRED_HEADER_CHROME[reads === 'update' ? 'update' : 'transcript'];
}

/** Owns the `chat.backgroundProcesses` App Advisor slice while the section body is mounted. */
function BackgroundProcessesUiStateReporter({
  projectId,
  worktreeId,
  processes,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly processes: readonly BackgroundProcess[];
}): null {
  const selectedTaskId = useCurrentUiStateStore((state) =>
    selectedBackgroundProcessTaskId(
      state.slices[BACKGROUND_PROCESSES_UI_STATE_KEY],
      projectId,
      worktreeId,
    ),
  );
  useCurrentUiStateReporter(BACKGROUND_PROCESSES_UI_STATE_KEY, {
    projectId,
    worktreeId,
    total: processes.length,
    running: processes.filter((process) => process.status === 'running').length,
    detailModalOpen: selectedTaskId !== null,
    ...(selectedTaskId ? { selectedTaskId } : {}),
  });
  return null;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useBackgroundProcessesSectionHostModel({
  projectId,
  worktreeId,
  processes,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly processes: readonly BackgroundProcess[];
}): BackgroundTasksSectionHostModel {
  const tasks = useMemo(
    () => processes.map(backgroundProcessToTask),
    [processes],
  );
  const reportSelection = useCallback(
    (selectedTaskId: string | null): void => {
      reportBackgroundProcessSelection({
        projectId,
        worktreeId,
        processes,
        selectedTaskId,
      });
    },
    [processes, projectId, worktreeId],
  );
  const actions = useBackgroundTaskActions({
    projectId,
    worktreeId,
    processes,
    onSelectedTaskIdChange: reportSelection,
  });
  return useMemo(
    () => ({
      tasks,
      actions,
      supplementaryContent: (
        <BackgroundProcessesUiStateReporter
          projectId={projectId}
          worktreeId={worktreeId}
          processes={processes}
        />
      ),
    }),
    [actions, processes, projectId, tasks, worktreeId],
  );
}

export function BackgroundProcessesSection({
  projectId,
  worktreeId,
  processes,
}: {
  projectId: string;
  worktreeId: string;
  processes: BackgroundProcess[];
}): JSX.Element {
  const headerChrome = useBackgroundProcessesHeaderChrome(processes, projectId);
  const needsUpdate = usePairedActivityReads(projectId) === 'update';
  const title = useEarlyAccessTitle('Agent Background Processes');
  const model = useBackgroundProcessesSectionHostModel({
    projectId,
    worktreeId,
    processes,
  });
  return (
    <ActivitySection
      icon={<ProcessIcon />}
      title={title}
      subtitle={headerChrome.subtitle}
      collapsedIconColor={headerChrome.collapsedIconColor}
    >
      {needsUpdate ? (
        <PairedActivityUpdateNotice projectId={projectId} />
      ) : (
        <>
          <BackgroundTasksList tasks={model.tasks} actions={model.actions} />
          {model.supplementaryContent}
        </>
      )}
    </ActivitySection>
  );
}
