import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { nextBotModeChangeRow } from '@canopy/protocol/bots/bot-mode-change';
import type { BotId } from '@canopy/protocol/chat-targets';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';

export { nextBotModeChangeRow };

export interface BotModeChangeChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type BotModeChangeOutcome =
  | 'recorded'
  | 'unchanged'
  | 'no-primary'
  | 'chat-not-found';

export interface BotModeChangeRecorderDependencies {
  readPrimary: (botId: BotId) => Promise<BotModeChangeChat | null>;
  updateChat: (
    chat: BotModeChangeChat,
    update: (
      messages: readonly PersistedChatMessage[],
    ) => PersistedChatMessage | null,
  ) => Promise<{ chatFound: boolean }>;
  now?: () => number;
}

export type BotModeChangeRecorder = (
  botId: BotId,
  before: BotMode | null | undefined,
  saved: BotMode | null,
) => Promise<BotModeChangeOutcome>;

export function createBotModeChangeRecorder(
  dependencies: BotModeChangeRecorderDependencies,
): BotModeChangeRecorder {
  return async (botId, before, saved) => {
    const chat = await dependencies.readPrimary(botId);
    if (chat === null) return 'no-primary';
    let outcome: BotModeChangeOutcome = 'unchanged';
    const { chatFound } = await dependencies.updateChat(chat, (messages) => {
      const row = nextBotModeChangeRow(
        messages,
        before,
        saved,
        (dependencies.now ?? Date.now)(),
      );
      outcome = row === null ? 'unchanged' : 'recorded';
      return row;
    });
    return chatFound ? outcome : 'chat-not-found';
  };
}

async function readMainPrimary(
  botId: BotId,
): Promise<BotModeChangeChat | null> {
  const [{ ensureBotRegistryLoaded }, { readBotPrimary }] = await Promise.all([
    import('../project-discovery/bots/registry'),
    import('./primary-chat'),
  ]);
  await ensureBotRegistryLoaded();
  const primary = readBotPrimary(botId);
  return primary === null
    ? null
    : {
        projectId: primary.projectId,
        worktreeId: primary.scopeId,
        chatId: primary.chatId,
      };
}

export function createMainBotModeChangeRecorder(): BotModeChangeRecorder {
  const inProcess = createBotModeChangeRecorder({
    readPrimary: readMainPrimary,
    async updateChat(chat, update) {
      const { getChatStateService } =
        await import('../services/chat-state-service');
      const chatState = getChatStateService();
      const scope = { projectId: chat.projectId, worktreeId: chat.worktreeId };
      if (chatState.isDaemonScope(scope)) return { chatFound: false };
      let chatFound = false;
      await chatState.updateCompatibilityTab(scope, chat.chatId, (tab) => {
        chatFound = true;
        const message = update(tab.messages);
        return message
          ? { ...tab, messages: [...tab.messages, message] }
          : null;
      });
      return { chatFound };
    },
  });
  return async (botId, before, saved) => {
    if (isChatStateConstructionAdmitted())
      return inProcess(botId, before, saved);
    const chat = await readMainPrimary(botId);
    if (chat === null) return 'no-primary';
    const { recordBotModeChangeOnDaemon } =
      await import('../canopy-runtime/daemon-chat-bot-mode-row');
    return recordBotModeChangeOnDaemon(chat, before, saved);
  };
}
