import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import type { DaemonChatRunEnd } from './chat-host-served-chats';

export const BOT_CHAT_TURN_CHECK = 'owner.bots.chatTurn.check';
const CHECK_REVISION = 1;

export type BotChatTurnAccess = 'allowed' | 'refused' | 'unknown' | 'unasked';

export interface BotChatTurnCheckRequest {
  readonly action: typeof BOT_CHAT_TURN_CHECK;
  readonly chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
}

export function createBotChatTurnCheck(options: {
  readonly owner: {
    readonly broker: Pick<PipelineOwnerChannel['broker'], 'servesOwner'>;
    readonly ownerSubscribed: () => boolean;
  };
  readonly raise: (request: BotChatTurnCheckRequest) => Promise<unknown>;
  readonly log: (message: string) => void;
}): (
  end: Pick<DaemonChatRunEnd, 'scope' | 'chatId'>,
) => Promise<BotChatTurnAccess> {
  const { owner, raise, log } = options;
  let saidUnserved = false;
  return async ({ scope, chatId }) => {
    if (!owner.ownerSubscribed()) return 'unasked';
    if (!owner.broker.servesOwner(BOT_CHAT_TURN_CHECK, CHECK_REVISION)) {
      if (!saidUnserved)
        log(
          '[bots] Finished turns wait: this desktop app cannot say what a Bot may read',
        );
      saidUnserved = true;
      return 'unasked';
    }
    let answer: unknown;
    try {
      answer = await raise({
        action: BOT_CHAT_TURN_CHECK,
        chat: {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId,
        },
      });
    } catch (error) {
      if (!(error instanceof PipelineHostUnavailableError)) throw error;
      return owner.ownerSubscribed() ? 'unknown' : 'unasked';
    }
    const access: unknown =
      typeof answer === 'object' && answer !== null && 'access' in answer
        ? answer.access
        : undefined;
    return access === 'allowed' || access === 'refused' ? access : 'unknown';
  };
}
