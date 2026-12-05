/**
 * Where a chat lives in a workspace, for the renderer paths that open a chat
 * by its ID alone (the Bot renderer's `select_chat`, a run's Go to chat).
 */
import type { CoworkWorkEntryResolveChatResponse } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { botsExperimentOn } from '../../stores/chat/bot-write-admission';
import { customBotIdForProject } from './bot-workspace';

/**
 * The Task (Work Entry) whose live tabs or archive hold the chat. In a
 * custom Bot's workspace the chat may instead be in the Bot's Primary scope,
 * which is never a Task: it holds the Bot's current Primary and the earlier
 * Primary sessions a handoff left there, and its archive the chats closed
 * there. Such a chat answers with {@link BOT_PRIMARY_SCOPE_ID} in the Task's
 * place (CAN-8614). Main applies the same rule before it opens the Bot on
 * the chat (`resolveBotWindowChat`).
 */
export async function resolveChatOwner(
  projectId: string,
  chatId: string,
): Promise<CoworkWorkEntryResolveChatResponse> {
  const owner = await window.api.workEntries.resolveChat({
    projectId,
    chatId,
  });
  // CAN-9022: while Bots is on, the Orchestrator's Primary scope also holds
  // the tabs beside its Primary, an automation's own tab among them.
  if (
    owner.entryId !== null ||
    owner.archivedInEntryId !== null ||
    (customBotIdForProject(projectId) === null &&
      !(projectId === APP_ADVISOR_PROJECT_ID && botsExperimentOn()))
  )
    return owner;
  const scope = { projectId, worktreeId: BOT_PRIMARY_SCOPE_ID };
  const { tabs } = await window.api.chat.loadTabs(scope);
  if (tabs.some((tab) => tab.id === chatId && tab.kind !== 'file'))
    return { entryId: BOT_PRIMARY_SCOPE_ID, archivedInEntryId: null };
  const archived = await window.api.chat.loadArchives(scope);
  if (archived.some((chat) => chat.chatId === chatId))
    return { entryId: null, archivedInEntryId: BOT_PRIMARY_SCOPE_ID };
  return owner;
}
