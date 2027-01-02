import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotId } from '@canopy/protocol/chat-targets';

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

export type BotModeChangeRecorder = (
  botId: BotId,
  before: BotMode | null | undefined,
  saved: BotMode | null,
) => Promise<BotModeChangeOutcome>;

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
  return async (botId, before, saved) => {
    const chat = await readMainPrimary(botId);
    if (chat === null) return 'no-primary';
    const { recordBotModeChangeOnDaemon } =
      await import('../canopy-runtime/daemon-chat-bot-mode-row');
    return recordBotModeChangeOnDaemon(chat, before, saved);
  };
}
