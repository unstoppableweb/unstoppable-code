import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  chatTabFieldUnread,
  isChatTabFieldUnread,
} from '../canopy-runtime/daemon-chat-tab-fields';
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

const SENDER_APPROVAL_FIELDS = [
  'approvalMode',
  'sessionApprovalRules',
  'selectedRepoId',
] as const;

export class LostSenderApprovalsError extends Error {}

export async function readDaemonSenderApprovals(
  chat: AdmissionChat,
): Promise<Pick<PersistedChatTab, (typeof SENDER_APPROVAL_FIELDS)[number]>> {
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(chat, { includeArchived: true });
  if (read.status === 'missing' && read.archiveSearched)
    throw new LostSenderApprovalsError(
      'The sender’s chat no longer exists, so its tool approvals could not be checked.',
    );
  if (read.status !== 'read')
    throw canopyCapabilityUnavailableError(
      'The tool approvals of the sender’s chat could not be read.',
    );
  for (const field of SENDER_APPROVAL_FIELDS) {
    if (read.answered.includes(field)) continue;
    if (read.archived && read.unreadable.includes(field))
      throw new LostSenderApprovalsError(
        'The sender’s chat was archived, and its saved tool approvals can’t be used.',
      );
    throw chatTabFieldUnread(field);
  }
  const { approvalMode, sessionApprovalRules, selectedRepoId } = read.stored;
  return { approvalMode, sessionApprovalRules, selectedRepoId };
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
