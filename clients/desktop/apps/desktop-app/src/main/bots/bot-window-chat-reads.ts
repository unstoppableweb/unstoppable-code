import { resolveWorkEntryForChat } from '../lib/cowork-work-entries';
import {
  readSessionArchivedChatIds,
  readSessionChatIds,
} from '../services/session-chat-scope-reads';
import type { BotWindowChatDeps } from './bot-window-target';

export function botWindowChatReads(
  orchestratorPrimaryScope: () => boolean,
): BotWindowChatDeps {
  return {
    resolveWorkEntryForChat,
    readLiveChatIds: async (projectId, scopeId) =>
      (await readSessionChatIds(projectId, scopeId)).live
        .filter((tab) => tab.kind !== 'file')
        .map((tab) => tab.id),
    readArchivedChatIds: async (projectId, scopeId) => [
      ...(await readSessionArchivedChatIds(projectId, scopeId)),
    ],
    orchestratorPrimaryScope,
  };
}
