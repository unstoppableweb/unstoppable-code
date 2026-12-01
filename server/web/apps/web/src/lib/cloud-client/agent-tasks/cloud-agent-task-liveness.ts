/**
 * Which of a chat's agent tasks are still live (CAN-5279). A status this
 * build does not know is not counted: it must never hold a stream open or
 * keep a reconciliation timer running on its own.
 */
import { isAgentTaskTerminalStatus } from '@canopy/protocol/cloud-session';
import type { CloudAgentTask } from '@/lib/cloud/core-wire';

export function isLiveAgentTask(task: CloudAgentTask): boolean {
  return task.status !== 'unknown' && !isAgentTaskTerminalStatus(task.status);
}

export function hasLiveAgentTask(tasks: Iterable<CloudAgentTask>): boolean {
  for (const task of tasks) if (isLiveAgentTask(task)) return true;
  return false;
}
