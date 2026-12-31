import { withInterruptedTurn } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { CoreChatUnchangedSendOutcome } from '@canopy/protocol/canopy-core';
import {
  neverHadItsPrompt,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { isSteerClaimStop } from './chat-turn-claim-state';
import {
  endCutOffTurn,
  latestRootMessageId,
  newestAttempt,
  recordsOf,
  savedButUnstarted,
  type SettleInterruptedChatsOptions,
} from './chat-host-reconcile';

type Scope = Parameters<ChatStateV2Repository['transactWith']>[0];

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatTab = ChatState['tabsFile']['tabs'][number];

export type UnstartedTurnEnd =
  | { readonly end: 'ended'; readonly unchangedOutcome?: undefined }
  | {
      readonly end: 'unchanged';
      readonly unchangedOutcome: CoreChatUnchangedSendOutcome;
    };

export const UNKNOWN_TURN_END: UnstartedTurnEnd = {
  end: 'unchanged',
  unchangedOutcome: 'unknown',
};

function agentTookPrompt(record: ChatTurnLaunchAttemptRecord): boolean {
  return (
    record.promptAcceptedKey !== undefined ||
    (record.claim?.host === undefined &&
      record.acceptedRevision !== undefined) ||
    (record.state === 'ended' &&
      record.outcome === 'completed' &&
      record.promptNotHandedOver !== true)
  );
}

function neverReachedAgent(record: ChatTurnLaunchAttemptRecord): boolean {
  const { state, reason, claim, stopRequestId } = record;
  if (state === 'ended')
    return (
      claim?.host === 'electron_main' && record.promptNotHandedOver === true
    );
  if (
    (state !== 'stopped' && state !== 'rejected') ||
    record.acceptedRevision !== undefined ||
    reason === 'delivery_unconfirmed' ||
    isSteerClaimStop(stopRequestId)
  )
    return false;
  return (
    claim === undefined ||
    claim.host === 'electron_main' ||
    state === 'rejected' ||
    record.requeuedAs !== undefined ||
    neverHadItsPrompt(record)
  );
}

function outcomeOf(
  state: ChatState,
  tab: ChatTab,
  records: readonly ChatTurnLaunchAttemptRecord[],
  messageId: string,
): CoreChatUnchangedSendOutcome {
  const inChat = records.filter(
    (record) => record.chatId === tab.id && !record.wake,
  );
  const own = inChat.filter((record) => record.messageId === messageId);
  if (own.some(agentTookPrompt)) return 'started';
  const newest = newestAttempt(records, tab.id, messageId);
  const mayHaveStarted =
    !newest ||
    !neverReachedAgent(newest) ||
    own.some(
      (record) => record.state !== 'parked' && !neverReachedAgent(record),
    ) ||
    inChat.some(({ combinedMessageIds }) =>
      combinedMessageIds?.includes(messageId),
    ) ||
    tab.lastAcceptedUserMessageId === messageId ||
    (tab.turnEnds?.[messageId] !== undefined &&
      tab.unacceptedTurnEnds?.[messageId] === undefined) ||
    state.runtimeByChatId[tab.id]?.queuedMessages?.some(
      ({ request }) => request.userMessageId === messageId,
    ) === true;
  return mayHaveStarted ? 'unknown' : 'not_started';
}

export async function endUnstartedTurn(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  scope: Scope,
  {
    chatId,
    messageId,
  }: { readonly chatId: string; readonly messageId: string },
  now: number,
  settle: SettleInterruptedChatsOptions,
): Promise<UnstartedTurnEnd> {
  let end: UnstartedTurnEnd = UNKNOWN_TURN_END;
  await repository.transactWith(
    scope,
    async (state, _revision, transaction) => {
      end = UNKNOWN_TURN_END;
      const attempts = transaction.turnLaunchAttempts;
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!attempts || !tab || tab.kind === 'file') return [];
      const records = recordsOf(attempts);
      end = {
        end: 'unchanged',
        unchangedOutcome: outcomeOf(state, tab, records, messageId),
      };
      if (tab.readOnly) return [];
      const record = newestAttempt(records, chatId, messageId);
      if (
        !record ||
        !savedButUnstarted(tab, state.runtimeByChatId[chatId], record)
      )
        return [];
      if (
        latestRootMessageId(tab.messages) === messageId &&
        settle.isLive?.(chatId) !== true
      ) {
        const ending = await endCutOffTurn({
          scope,
          state,
          tab,
          turn: {
            messageId,
            startedAt: tab.messages.find(({ id }) => id === messageId)
              ?.timestamp,
          },
          attempts,
          records,
          terminalActive: false,
          now,
          settle,
        });
        if (ending) end = { end: 'ended' };
        return ending ?? [];
      }
      attempts.put({
        ...record,
        state: 'stopped',
        reason: 'stopped_before_handoff',
      });
      end = { end: 'ended' };
      return [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: {
            interruptedTurns: withInterruptedTurn(
              tab.interruptedTurns,
              messageId,
            ),
          },
        },
      ];
    },
    { source: 'automation', chatIds: [chatId], fullTranscript: true },
  );
  return end;
}
