import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { getProviderForModel } from './chat-repository-port';
import {
  daemonChatExecutionUncomposed,
  type DaemonChatLiveSessions,
  type DaemonChatSessionTarget,
} from './chat-host-sessions';
import {
  providerStopUnserved,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnRun,
} from './chat-turn-launch';

/*
 * The daemon chat host's live sessions over the turn attempt store
 * (CAN-9909 8-C D5c-L, Ruling 17:38 OQ1). A chat has a live run exactly when
 * its newest attempt is `accepted` and not yet `ended`; the ledger is the
 * only index, so a restart answers the same. The daemon serves no provider
 * session verbs yet (AQ-5 / S5c-2), so every live change to a bound run
 * refuses typed, and an unbound chat has no live side: the commit is the
 * record. Composed only where the host composes turn attempts.
 */

function liveRunUnserved(): Error {
  return daemonChatExecutionUncomposed(
    'The daemon does not serve live changes to a running chat turn yet.',
  );
}

export function createDaemonChatLiveSessions(input: {
  readonly attempts: DaemonChatTurnAttempts;
  readonly getRepository: () => ChatStateV2Repository | undefined;
}): DaemonChatLiveSessions {
  const bound = async (
    target: DaemonChatSessionTarget,
  ): Promise<DaemonChatTurnRun | undefined> =>
    (await input.attempts.running(target)).find(
      ({ chatId }) => chatId === target.chatId,
    );
  /** Refuses before any commit when the chat has a live run. */
  const unbound = async (target: DaemonChatSessionTarget): Promise<void> => {
    if (await bound(target)) throw liveRunUnserved();
  };

  return {
    listActiveSessions: async (scope) => {
      const chatIds = [
        ...new Set((await input.attempts.running(scope)).map((r) => r.chatId)),
      ];
      const repository = input.getRepository();
      const tabs =
        chatIds.length > 0 && repository
          ? (await repository.getState(scope, { chatIds })).tabsFile.tabs
          : [];
      return {
        activeChatIds: chatIds,
        sessions: chatIds.map((chatId) => {
          const tab = tabs.find(({ id }) => id === chatId);
          const model = tab?.kind === 'file' ? undefined : tab?.model;
          return {
            chatId,
            providerType:
              (tab?.kind === 'file' ? undefined : tab?.providerType) ??
              (model ? getProviderForModel(model) : undefined),
            ...(model && { model }),
            turnActive: true,
          };
        }),
      };
    },
    getContextUsage: async (target) => {
      await unbound(target);
      return null;
    },
    destroySession: async (target) => {
      // A run the worker accepted stops only through the provider stop port.
      if (await bound(target)) throw providerStopUnserved();
      return { destroyed: false };
    },
    syncModel: ({ target }) => unbound(target),
    setLiveApprovalMode: ({ target }) => unbound(target),
    syncSettings: ({ target }) => unbound(target),
  };
}
