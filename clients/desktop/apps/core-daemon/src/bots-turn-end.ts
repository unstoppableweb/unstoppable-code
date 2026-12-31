import { BOT_CHECK_IN_NOTICE_KIND } from '@canopy/core-runtime/node/bots/work-check-ins';
import { botTurnEnd } from '@canopy/core-runtime/node/chat/state/services/bot-turn-end';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';

export interface DaemonBotTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonBotTurnEnds {
  readonly stamps: (
    chat: DaemonBotTurnChat,
    messageId: string,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly session: (chat: DaemonBotTurnChat, sessionId: string) => void;
}

export function createDaemonBotTurnEnds(options: {
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly toolsNamespace: string;
  readonly checkInEnded: (botId: BotId, quiet: boolean) => void;
  readonly session: DaemonBotTurnEnds['session'];
  readonly onError: (error: unknown, context: string) => void;
}): DaemonBotTurnEnds {
  return {
    session: options.session,
    stamps: async ({ projectId, worktreeId, chatId }, messageId) => {
      try {
        const state = await options
          .getRepository()
          ?.getState(
            { projectId, worktreeId },
            { chatIds: [chatId], messageAnchor: { messageId } },
          );
        const { stamps, checkIn } = botTurnEnd(
          state?.tabsFile.tabs.find(({ id }) => id === chatId)?.messages ?? [],
          messageId,
          {
            checkInKind: BOT_CHECK_IN_NOTICE_KIND,
            toolsNamespace: options.toolsNamespace,
          },
        );
        const botId = botIdForProjectId(projectId);
        if (checkIn && botId) options.checkInEnded(botId, checkIn.quiet);
        return stamps;
      } catch (error) {
        options.onError(error, 'bot-turn-end');
        return {};
      }
    },
  };
}
