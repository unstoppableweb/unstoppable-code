import { isAgentTaskTerminalStatus } from '@canopy/protocol/cloud-session';
import type { CloudAgentTask } from '@/lib/cloud/core-wire';

export function isLiveAgentTask(task: CloudAgentTask): boolean {
  return task.status !== 'unknown' && !isAgentTaskTerminalStatus(task.status);
}

export function hasLiveAgentTask(tasks: Iterable<CloudAgentTask>): boolean {
  for (const task of tasks) if (isLiveAgentTask(task)) return true;
  return false;
}
