import type { CoworkWorkEntryResolveChatResponse } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { botsExperimentOn } from '../../stores/chat/bot-write-admission';
import { customBotIdForProject } from './bot-workspace';

export async function resolveChatOwner(
  projectId: string,
  chatId: string,
): Promise<CoworkWorkEntryResolveChatResponse> {
  const owner = await window.api.workEntries.resolveChat({
    projectId,
    chatId,
  });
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
