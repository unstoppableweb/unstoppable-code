import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import { useChatStore } from '@/stores/chatStore';

/**
 * Task results a Bot chat shows (CAN-8875): main posts a Bot-started task's
 * reply into the Bot chat as a row with this id prefix
 * (`main/bots/task-result-delivery.ts`, which owns the same constant).
 */
const BOT_TASK_RESULT_MESSAGE_PREFIX = 'bot-task-result-';

export function isBotTaskResultMessageId(id: string): boolean {
  return id.startsWith(BOT_TASK_RESULT_MESSAGE_PREFIX);
}

/** `<project id>/<task id>`, the key the inline work card reads its status by. */
export function botTaskResultKey(
  agentSent: AgentSentInfo | undefined,
): string | null {
  if (!agentSent || 'kind' in agentSent) return null;
  const sender = agentSent.sender;
  if (sender.kind === 'project') return `${sender.projectId}/${sender.taskId}`;
  if (sender.kind === 'bot' && isBotId(sender.botId))
    return `${projectIdForBotId(sender.botId)}/${sender.taskId}`;
  return null;
}

interface ResultRowLike {
  readonly id: string;
  readonly agentSent?: AgentSentInfo;
}

const keysByTranscript = new WeakMap<
  readonly ResultRowLike[],
  ReadonlySet<string>
>();

/**
 * The tasks with a result row in this transcript. Cached per messages array:
 * the store replaces the array on every change, so a cached set is current.
 */
export function botTaskResultKeys(
  messages: readonly ResultRowLike[],
): ReadonlySet<string> {
  const cached = keysByTranscript.get(messages);
  if (cached) return cached;
  const keys = new Set<string>();
  for (const message of messages) {
    if (!isBotTaskResultMessageId(message.id)) continue;
    const key = botTaskResultKey(message.agentSent);
    if (key !== null) keys.add(key);
  }
  keysByTranscript.set(messages, keys);
  return keys;
}

/**
 * Whether the chat `chatId`, in any loaded worktree (chat ids are globally
 * unique), holds a posted result of the task `key` names.
 */
export function botTaskResultPostedIn(
  worktreeChats: Readonly<
    Record<
      string,
      {
        readonly tabs: readonly {
          readonly id: string;
          readonly messages: readonly ResultRowLike[];
        }[];
      }
    >
  >,
  chatId: string | undefined,
  key: string | null,
): boolean {
  if (chatId === undefined || key === null) return false;
  for (const chats of Object.values(worktreeChats)) {
    const tab = chats.tabs.find((candidate) => candidate.id === chatId);
    if (tab) return botTaskResultKeys(tab.messages).has(key);
  }
  return false;
}

/**
 * The inline work card's "result posted" state, read from the card chat's
 * transcript itself, so it holds across reloads and windows.
 */
export function useBotTaskResultPosted(
  chatId: string | undefined,
  key: string | null,
): boolean {
  return useChatStore((state) =>
    botTaskResultPostedIn(state.worktreeChats, chatId, key),
  );
}
