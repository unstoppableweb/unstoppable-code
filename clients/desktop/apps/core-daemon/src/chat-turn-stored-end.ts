import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  closeEndedTurnRows,
  persistedInterruptedSettlementTime,
} from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { UNFINISHED_RUNTIME_STATUSES } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnRunOutcome,
} from './chat-host-ports';

type Scope = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Mutations = Parameters<ChatStateV2Repository['transact']>[1];
type Mutation = Mutations[number];

/**
 * CAN-10760 R8: ends the stored turn of a daemon run whose worker is done. A
 * stopped or lost run sends no terminal frame, so this settles the runtime,
 * records how the turn ended, and closes the timer and tool rows no final
 * frame closed. It changes nothing unless the chat still says that this
 * message's turn runs.
 *
 * `foundLate`: `now` is when the missing end was found, not when the turn
 * ended, so its last activity is its end, as a restart settles it.
 */
export function endStoredTurn(
  current: ChatState,
  chatId: string,
  messageId: string,
  runOutcome: ChatTurnRunOutcome,
  now: number,
  foundLate = false,
): Mutation[] {
  const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
  const runtime = current.runtimeByChatId[chatId];
  if (
    !tab ||
    runtime?.activeTurn?.userMessageId !== messageId ||
    runtime.turn?.current ||
    !UNFINISHED_RUNTIME_STATUSES.includes(runtime.status)
  )
    return [];
  const endedAt = foundLate
    ? persistedInterruptedSettlementTime(tab.messages, now, runtime)
    : now;
  // A turn that completed without output failed, as main records it.
  const outcome =
    runOutcome === 'completed' &&
    runtime.error?.code === 'empty_completion' &&
    runtime.emptyCompletionRecovery?.turnUserMessageId === messageId
      ? 'failed'
      : runOutcome;
  const status = runtime.queuedMessageIds.length ? 'queued' : outcome;
  return [
    ...closeEndedTurnRows(chatId, tab.messages, messageId, endedAt, outcome),
    ...(outcome === 'interrupted'
      ? []
      : [
          {
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: {
              turnEnds: withTurnEnd(
                tab.turnEnds,
                messageId,
                outcome,
                endedAt,
                tab.trackedPlanImplementation?.userMessageId,
              ),
            },
          },
        ]),
    {
      type: 'runtime.patched',
      chatId,
      runtime: {
        ...runtime,
        activeTurn: undefined,
        status,
        lastActivityAt: endedAt,
        ...(status === 'failed' &&
          !runtime.error && {
            error: {
              code: 'provider_error' as const,
              message: 'Provider turn failed',
              retryable: true,
              occurredAt: new Date(endedAt).toISOString(),
            },
          }),
      },
    },
  ];
}

/**
 * Ends the stored turn of a message whose newest launch attempt already
 * ended: the write at its run's end failed or timed out, or the daemon went
 * down before it. The caller knows that no run of it is under way here
 * (`underWay` is asked again inside the transaction). True when it wrote.
 * A chat whose stored active turn is not this message is left before the
 * transaction, which reads the whole transcript.
 */
export async function repairStoredTurnEnd(
  repository: ChatStateV2Repository,
  scope: Scope,
  chatId: string,
  messageId: string,
  now: number,
  underWay: () => boolean,
): Promise<boolean> {
  const record = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  ).forMessage(chatId, messageId);
  if (record?.state !== 'ended') return false;
  const stored = await repository.getState(scope, { chatIds: [] });
  if (stored.runtimeByChatId[chatId]?.activeTurn?.userMessageId !== messageId)
    return false;
  let wrote = false;
  await repository.transactWith(
    scope,
    (current, _revision, transaction) => {
      const newest = transaction.turnLaunchAttempts?.forMessage(
        chatId,
        messageId,
      );
      const mutations =
        newest?.state === 'ended' && !underWay()
          ? endStoredTurn(
              current,
              chatId,
              messageId,
              newest.outcome ?? 'cancelled',
              now,
              true,
            )
          : [];
      wrote = mutations.length > 0;
      return mutations;
    },
    // The turn's rows can lie outside the active window.
    { source: 'provider', chatIds: [chatId], fullTranscript: true },
  );
  return wrote;
}
