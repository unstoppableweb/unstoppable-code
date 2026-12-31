import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

const TEXT_FIELDS = ['description', 'workflowName', 'phase', 'summary'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textless(tasks: unknown): unknown[] {
  if (!Array.isArray(tasks)) return [];
  return tasks.flatMap((task) => {
    if (!isRecord(task)) return [];
    const kept = { ...task };
    for (const field of TEXT_FIELDS) delete kept[field];
    return [kept];
  });
}

function textlessChat(state: unknown): Record<string, unknown> {
  return isRecord(state)
    ? { ...state, liveTasks: textless(state.liveTasks) }
    : { sessionActive: false, liveTasks: [] };
}

export function remoteLiveTaskResult(channel: string, value: unknown): unknown {
  if (channel !== IPC_CHANNELS.activityListLiveBgTasks) return value;
  const chats = isRecord(value) && isRecord(value.chats) ? value.chats : {};
  return {
    chats: Object.fromEntries(
      Object.entries(chats).map(([chatId, state]) => [
        chatId,
        textlessChat(state),
      ]),
    ),
  };
}

export function remoteLiveTaskPush(
  channel: string,
  args: readonly unknown[],
): unknown[] {
  if (channel !== IPC_CHANNELS.activityLiveBgTasksChanged) return [...args];
  return args.map((arg, index) => (index === 0 ? textlessChat(arg) : arg));
}
