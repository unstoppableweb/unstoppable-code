import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

/** A live task's agent-written text: what the provider said about it. */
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

/**
 * Live background tasks as another computer, a browser or a phone receives
 * them (CAN-9640): ids, status, type and usage, no agent-written text.
 * Redacted text still tells, by a marker or its absence, whether it held a
 * value of another chat, and a chat that closes takes its values out of
 * the redaction; only this computer's own windows get the text.
 */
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

/** A live-task push as {@link remoteLiveTaskResult} hands a list over. */
export function remoteLiveTaskPush(
  channel: string,
  args: readonly unknown[],
): unknown[] {
  if (channel !== IPC_CHANNELS.activityLiveBgTasksChanged) return [...args];
  return args.map((arg, index) => (index === 0 ? textlessChat(arg) : arg));
}
