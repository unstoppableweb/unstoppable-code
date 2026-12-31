import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import type { BackgroundProcess } from '@canopy/desktop-shared/types';

export function backgroundProcessToTask(
  process: BackgroundProcess,
): BackgroundTask {
  const settled =
    process.status === 'completed' ||
    process.status === 'failed' ||
    process.status === 'stopped';
  return {
    id: process.id,
    kind: process.kind,
    status: process.status,
    title: process.description,
    ownerToolUseId: process.toolUseId,
    parentTaskId: null,
    startedAt: process.startedAt,
    settledAt: settled ? process.updatedAt : null,
    updatedAt: process.updatedAt,
    lastDescription: process.lastDescription ?? null,
    summary: process.summary ?? null,
    outputLines: process.outputLines,
    canStop: process.canStop && process.taskId !== undefined,
  };
}
