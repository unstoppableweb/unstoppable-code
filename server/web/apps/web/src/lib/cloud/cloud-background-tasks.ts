/**
 * Core background task rows as the portable `BackgroundTask` the shared
 * background drawer and Activity section render. The mapping is shared with
 * desktop cloud chats (CAN-5976); this module binds it to the web's fold.
 */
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

/** The background tasks a chat's task fold knows, newest change first. */
export function cloudBackgroundTasksFromFold(
  fold: AgentTaskFoldState,
  options: CloudBackgroundTaskOptions = {},
): BackgroundTask[] {
  return agentTaskBackgroundTasks(fold.tasks.values(), options);
}
