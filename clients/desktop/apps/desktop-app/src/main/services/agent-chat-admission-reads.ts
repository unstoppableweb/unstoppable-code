import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import { isChatTabFieldUnread } from '../canopy-runtime/daemon-chat-tab-fields';
import {
  readChatTabsFile,
  withMainHostedChatReads,
} from '../lib/chat-tabs-reader';
import { resolveTerminalDrivenChat } from '../lib/terminal-driven-chat';

export interface AdmissionChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

async function readDaemonChat(
  chat: AdmissionChat,
): Promise<PersistedChatTab | undefined> {
  const { tabs } = await withMainHostedChatReads(chat, () =>
    readChatTabsFile(chat.projectId, chat.worktreeId),
  );
  return tabs.find(({ id }) => id === chat.chatId);
}

export async function readDaemonApprovalChat(
  chat: AdmissionChat,
): Promise<PersistedChatTab> {
  const tab = await readDaemonChat(chat);
  if (!tab)
    throw canopyCapabilityUnavailableError(
      'This chat is archived or no longer open, so its tool approvals cannot be checked.',
    );
  return tab;
}

export async function isDaemonChatTerminalDriven(
  chat: AdmissionChat,
): Promise<boolean> {
  return isTerminalDriven(chat, await readDaemonChat(chat));
}

async function isTerminalDriven(
  chat: AdmissionChat,
  tab: PersistedChatTab | undefined,
): Promise<boolean> {
  try {
    return await resolveTerminalDrivenChat({
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      tab,
    });
  } catch (error) {
    if (isChatTabFieldUnread(error)) return true;
    throw error;
  }
}
