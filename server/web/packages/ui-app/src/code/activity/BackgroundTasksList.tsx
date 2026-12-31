'use client';

import { memo, useEffect, useState, type JSX } from 'react';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import type { BackgroundTaskHostActions } from './background-tasks-section';
import { BackgroundProcessesSectionBody } from './BackgroundProcessesSectionBody';
import { BackgroundTaskDetailModal } from './BackgroundTaskDetailModal';

export interface BackgroundTasksListProps {
  readonly tasks: readonly BackgroundTask[];
  readonly actions?: BackgroundTaskHostActions;
}

export const BackgroundTasksList = memo(function BackgroundTasksList({
  tasks,
  actions,
}: BackgroundTasksListProps): JSX.Element {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const selectedTask = selectedTaskId
    ? (tasks.find((task) => task.id === selectedTaskId) ?? null)
    : null;
  const onSelectedTaskChange = actions?.onSelectedTaskChange;
  useEffect(() => {
    if (selectedTaskId && !selectedTask) {
      setSelectedTaskId(null);
      onSelectedTaskChange?.(null);
    }
  }, [onSelectedTaskChange, selectedTask, selectedTaskId]);

  const handleOpenDetail = (task: BackgroundTask): void => {
    setSelectedTaskId(task.id);
    onSelectedTaskChange?.(task);
  };
  const handleCloseDetail = (): void => {
    setSelectedTaskId(null);
    onSelectedTaskChange?.(null);
  };
  return (
    <>
      <BackgroundProcessesSectionBody
        tasks={tasks}
        stopTarget={actions?.stopTarget}
        onStopError={actions?.onStopError}
        onOpenDetail={handleOpenDetail}
      />
      {selectedTask && (
        <BackgroundTaskDetailModal
          task={selectedTask}
          actions={actions}
          onClose={handleCloseDetail}
        />
      )}
    </>
  );
});
