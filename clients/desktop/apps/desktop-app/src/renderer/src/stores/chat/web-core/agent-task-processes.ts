import { agentTaskBackgroundTasks } from '@canopy/agent-transcript/agent-tasks';
import type { AgentTaskRow } from '@canopy/protocol/cloud-session';
import type { BackgroundProcess } from '@canopy/desktop-shared/types';

const TOOL_NAMES: Record<BackgroundProcess['kind'], string> = {
  agent: 'Task',
  bash: 'Bash',
  task: 'Task',
  workflow: 'Workflow',
};

const WEB_CORE_TASK_PROCESS_ID_PREFIX = 'web-core-task:';

export function isWebCoreTaskProcess(process: BackgroundProcess): boolean {
  return process.id.startsWith(WEB_CORE_TASK_PROCESS_ID_PREFIX);
}

export function cloudChatBackgroundProcesses(
  chatId: string,
  tasks: readonly AgentTaskRow[],
): BackgroundProcess[] {
  return agentTaskBackgroundTasks(tasks).map((task) => {
    const startedAt = task.startedAt ?? task.updatedAt;
    return {
      id: `${WEB_CORE_TASK_PROCESS_ID_PREFIX}${task.id}`,
      chatId,
      toolUseId:
        task.ownerToolUseId ?? `${WEB_CORE_TASK_PROCESS_ID_PREFIX}${task.id}`,
      taskId: task.id,
      toolName: TOOL_NAMES[task.kind],
      kind: task.kind,
      description: task.title,
      status: task.status,
      startedAt,
      updatedAt: task.updatedAt,
      ...(task.settledAt === null ? {} : { endedAt: task.settledAt }),
      ...(task.summary === null ? {} : { summary: task.summary }),
      ...(task.lastDescription === null
        ? {}
        : { lastDescription: task.lastDescription }),
      outputLines: [...task.outputLines],
      canStop: false,
    };
  });
}
