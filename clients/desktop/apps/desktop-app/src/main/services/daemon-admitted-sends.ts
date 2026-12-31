import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import { daemonHostSendUnwired } from '../canopy-runtime/daemon-host-chat-send';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readMainHostedChatPage } from './main-hosted-host-chat';

interface SendTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

function unknown(): Error {
  return daemonHostSendUnwired(
    'It cannot be confirmed right now whether this chat was already resumed. Nothing was sent.',
  );
}

async function queuedUserMessageIds(
  target: SendTarget,
): Promise<ReadonlySet<string>> {
  const { readTaskWatcherChats } =
    await import('../project-discovery/runtime-state');
  const chat = (
    await readTaskWatcherChats(target.projectId, target.worktreeId)
  ).find(({ chatId }) => chatId === target.chatId);
  if (!chat) throw unknown();
  return new Set(chat.queuedInputs.map(({ inputId }) => inputId));
}

function answeredAfter(
  messages: readonly PersistedChatMessage[],
  index: number,
): boolean {
  return messages.slice(index + 1).some(({ role }) => role === 'assistant');
}

export async function hasDaemonAdmittedSend(
  target: SendTarget,
  userMessageId: string,
  resumesUserMessageId?: string,
): Promise<boolean> {
  try {
    if ((await queuedUserMessageIds(target)).has(userMessageId)) return true;
    const { messages, before } = await readMainHostedChatPage(target);
    const index = messages.findIndex(({ id }) => id === userMessageId);
    if (index >= 0) {
      if (answeredAfter(messages, index)) return true;
      throw unknown();
    }
    if (
      !before ||
      (resumesUserMessageId !== undefined &&
        messages.some(({ id }) => id === resumesUserMessageId))
    )
      return false;
    throw unknown();
  } catch (error) {
    logMainProcessWarn(
      '[chat-resume] The daemon did not say whether a chat took a resume',
      { kind: error instanceof Error ? error.name : 'unknown' },
    );
    throw unknown();
  }
}
