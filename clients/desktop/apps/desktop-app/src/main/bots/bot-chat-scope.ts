import { APP_ADVISOR_WORKTREE_ID } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { listWorkEntryIds } from '../lib/cowork-work-entries';
import { assertBotTurnHomeAvailable } from './bot-home';
import { isBotsExperimentEnabled } from './gate';
import { readBotPrimary } from './primary-chat';
import { getBotRegistryStore } from './store-runtime';

export type BotChatScopeEffect = 'send' | 'create' | 'file';

export async function assertBotChatScope(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId?: string | null;
  },
  effect: BotChatScopeEffect,
): Promise<void> {
  const { projectId, worktreeId } = target;
  if (!isBotProjectId(projectId)) return;
  if (
    projectId === APP_ADVISOR_PROJECT_ID &&
    worktreeId === APP_ADVISOR_WORKTREE_ID
  )
    throw new Error('App Advisor legacy global chats are read-only.');
  const botId = await assertBotTurnHomeAvailable(projectId);
  if (worktreeId === BOT_PRIMARY_SCOPE_ID) {
    if (effect === 'file') return;
    if (
      effect === 'create'
        ? (await readPersonSendPrimaryChatId(botId)) !== null
        : typeof target.chatId === 'string' &&
          (await isBotHomeSendChat(projectId, botId, target.chatId))
    )
      return;
    throw new Error("This Bot's Primary chat is not available here.");
  }
  const entryIds = await listWorkEntryIds(projectId);
  if (!entryIds.includes(worktreeId))
    throw new Error(`Unknown App Advisor Work Entry ${worktreeId}.`);
}

export async function readPersonSendPrimaryChatId(
  botId: string,
): Promise<string | null> {
  if (botId === APP_ADVISOR_BOT_ID) {
    if (!isBotsExperimentEnabled()) return null;
    await getBotRegistryStore().loadForRead();
  }
  return readBotPrimary(botId)?.chatId ?? null;
}

export async function isBotHomeSendChat(
  projectId: string,
  botId: string,
  chatId: string,
): Promise<boolean> {
  const primaryChatId = await readPersonSendPrimaryChatId(botId);
  if (primaryChatId === null) return false;
  if (chatId === primaryChatId) return true;
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const tabs = await readChatTabsFile(projectId, BOT_PRIMARY_SCOPE_ID, {
    chatIds: [chatId],
  });
  return tabs.tabs.some((tab) => tab.id === chatId && tab.kind !== 'file');
}

export async function assertBotAdmitsNewTask(projectId: string): Promise<void> {
  if (!isBotProjectId(projectId)) return;
  await assertBotTurnHomeAvailable(projectId);
}
