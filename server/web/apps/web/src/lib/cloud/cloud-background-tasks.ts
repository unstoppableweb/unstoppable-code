import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import {
  agentTaskBackgroundTask,
  agentTaskBackgroundTasks,
  isLiveBackgroundTask,
  type AgentTaskBackgroundTaskOptions,
} from '@canopy/agent-transcript/agent-tasks';
import type { AgentTaskFoldState } from '@/lib/cloud/agent-task-fold';

export type CloudBackgroundTaskOptions = AgentTaskBackgroundTaskOptions;
export const cloudBackgroundTask = agentTaskBackgroundTask;
export const cloudBackgroundTasks = agentTaskBackgroundTasks;
export { isLiveBackgroundTask };

export function cloudBackgroundTasksFromFold(
  fold: AgentTaskFoldState,
  options: CloudBackgroundTaskOptions = {},
): BackgroundTask[] {
  return agentTaskBackgroundTasks(fold.tasks.values(), options);
}
