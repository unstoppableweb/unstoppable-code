import {
  closeEndedTurnRows,
  persistedInterruptedSettlementTime,
} from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import { withoutTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import { MAIN_HOSTED_OFFERS_SERVED } from '@canopy/protocol/canopy-core';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { UNFINISHED_RUNTIME_STATUSES } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import {
  type ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
  type ChatTurnRunOutcome,
  newestChatTurnRun,
  ranAfter,
} from './chat-host-ports';
import {
  requeuedAtEnd,
  settledInputMutations,
  settleWorkerTurnEnd,
} from './chat-host-requeue';
import type { DaemonChatTurnAttemptsOptions } from './chat-turn-launch';
import {
  daemonRunEndMutations,
  emptiedTurn,
  incompleteRunEndMutations,
} from './chat-turn-end-status';
import { daemonTurnTimerEndMutations } from './chat-turn-wait-timer';
import {
  daemonChatWakeEndMutations,
  daemonChatWakeOutcome,
  daemonChatWakeTimerEndMutations,
} from './chat-turn-wake';

type Scope = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Mutations = Parameters<ChatStateV2Repository['transact']>[1];
type Mutation = Mutations[number];

export function turnCompleted(
  current: ChatState,
  chatId: string,
  messageId: string,
): boolean {
  const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
  return (
    tab?.turnEnds?.[messageId]?.outcome === 'completed' &&
    !endedBeforeRun(current, chatId, messageId)
  );
}

function endedBeforeRun(
  { tabsFile, runtimeByChatId }: ChatState,
  chatId: string,
  messageId: string,
): boolean {
  const end = tabsFile.tabs.find(({ id }) => id === chatId)?.turnEnds?.[
    messageId
  ];
  const active = runtimeByChatId[chatId]?.activeTurn;
  return (
    end !== undefined &&
    active?.userMessageId === messageId &&
    end.endedAt < active.startedAt
  );
}

function withoutOlderEnd(
  current: ChatState,
  chatId: string,
  messageId: string,
): ChatState {
  if (!endedBeforeRun(current, chatId, messageId)) return current;
  return {
    ...current,
    tabsFile: {
      ...current.tabsFile,
      tabs: current.tabsFile.tabs.map((tab) =>
        tab.id === chatId
          ? { ...tab, turnEnds: withoutTurnEnd(tab.turnEnds, messageId) }
          : tab,
      ),
    },
  };
}

export function laterRunOf(
  view: ChatTurnLaunchAttemptsView,
  run: ChatTurnLaunchAttemptRecord,
): ChatTurnLaunchAttemptRecord | undefined {
  const newest = newestChatTurnRun(
    view
      .toLedger()
      .records.filter(({ messageId }) => messageId === run.messageId),
    run.chatId,
  );
  return newest && ranAfter(newest, run) ? newest : undefined;
}

function unnamedWake(
  runtime: ChatState['runtimeByChatId'][string] | undefined,
  view: ChatTurnLaunchAttemptsView,
  wake: ChatTurnLaunchAttemptRecord | undefined,
): boolean {
  return (
    !!runtime &&
    !runtime.activeTurn?.userMessageId &&
    !runtime.turn?.current &&
    runtime.status !== 'queued' &&
    UNFINISHED_RUNTIME_STATUSES.includes(runtime.status) &&
    !!wake?.wake &&
    wake.state === 'ended' &&
    newestChatTurnRun(view.toLedger().records, wake.chatId)?.attemptRef ===
      wake.attemptRef
  );
}

export function endStoredWake(
  current: ChatState,
  wake: ChatTurnLaunchAttemptRecord,
  now: number,
  view: ChatTurnLaunchAttemptsView,
): Mutation[] {
  const { chatId, messageId, claim, outcome = 'cancelled' } = wake;
  const runtime = current.runtimeByChatId[chatId];
  if (
    !claim ||
    !runtime ||
    runtime.turn?.current ||
    !UNFINISHED_RUNTIME_STATUSES.includes(runtime.status) ||
    (runtime.activeTurn?.userMessageId !== messageId &&
      !unnamedWake(runtime, view, wake))
  )
    return [];
  return [
    ...incompleteRunEndMutations(
      daemonChatWakeEndMutations(current, chatId, messageId, outcome, now),
      current,
      {
        chatId,
        messageId,
        turnRunId: claim.turnRunId,
        outcome,
        incomplete: wake.transcriptIncomplete === true,
        wake: true,
      },
      now,
    ),
    ...daemonChatWakeTimerEndMutations(
      current,
      chatId,
      claim.turnRunId,
      now,
      daemonChatWakeOutcome(wake, outcome, false),
    ),
  ];
}

function endedTurnRows(
  messages: ChatState['tabsFile']['tabs'][number]['messages'],
  chatId: string,
  messageId: string,
  turnRunId: string | undefined,
  endedAt: number,
  outcome: ChatTurnRunOutcome,
): Mutation[] {
  const timer = turnRunId
    ? daemonTurnTimerEndMutations(messages, chatId, turnRunId, endedAt)
    : [];
  return [
    ...closeEndedTurnRows(chatId, messages, messageId, endedAt, outcome).filter(
      (row) =>
        row.type !== 'message.upserted' ||
        !timer.some(({ message }) => message.id === row.message.id),
    ),
    ...timer,
  ];
}

export function stoppedRootRows(
  current: ChatState,
  root: ChatTurnLaunchAttemptRecord,
): Mutation[] {
  if (root.wake || root.outcome !== 'cancelled') return [];
  const { chatId, messageId } = root;
  const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
  const saved = tab?.turnEnds?.[messageId];
  return tab && saved?.outcome === 'cancelled'
    ? endedTurnRows(
        tab.messages,
        chatId,
        messageId,
        root.claim?.turnRunId,
        saved.endedAt,
        saved.outcome,
      )
    : [];
}

export function endStoredTurn(
  stored: ChatState,
  chatId: string,
  messageId: string,
  runOutcome: ChatTurnRunOutcome,
  now: number,
  turnRunId: string | undefined,
  {
    foundLate = false,
    rowsLost = false,
  }: { readonly foundLate?: boolean; readonly rowsLost?: boolean } = {},
): Mutation[] {
  const current = withoutOlderEnd(stored, chatId, messageId);
  const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
  const runtime = current.runtimeByChatId[chatId];
  if (
    !tab ||
    runtime?.activeTurn?.userMessageId !== messageId ||
    runtime.turn?.current ||
    !UNFINISHED_RUNTIME_STATUSES.includes(runtime.status)
  )
    return [];
  const saved = tab.turnEnds?.[messageId];
  const endedAt =
    saved?.endedAt ??
    (foundLate
      ? persistedInterruptedSettlementTime(tab.messages, now, runtime)
      : now);
  const outcome =
    saved?.outcome ??
    (runOutcome === 'completed' && rowsLost ? 'failed' : runOutcome);
  const ends = daemonRunEndMutations(
    current,
    chatId,
    messageId,
    outcome,
    endedAt,
  ).map((mutation) =>
    mutation.type === 'runtime.patched' &&
    mutation.runtime.status === 'failed' &&
    !mutation.runtime.error
      ? {
          ...mutation,
          runtime: {
            ...mutation.runtime,
            error: {
              code: 'provider_error' as const,
              message: 'Provider turn failed',
              retryable: true,
              occurredAt: new Date(endedAt).toISOString(),
            },
          },
        }
      : mutation,
  );
  return [
    ...(current !== stored
      ? [
          {
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: { turnEnds: tab.turnEnds ?? null },
          },
        ]
      : []),
    ...endedTurnRows(
      tab.messages,
      chatId,
      messageId,
      turnRunId,
      endedAt,
      emptiedTurn(runtime, messageId, outcome) ? 'failed' : outcome,
    ),
    ...(turnRunId
      ? incompleteRunEndMutations(
          ends,
          current,
          {
            chatId,
            messageId,
            turnRunId,
            outcome: runOutcome,
            incomplete: rowsLost && outcome === 'failed',
          },
          endedAt,
        )
      : ends),
  ];
}

export async function repairStoredTurnEnd(
  repository: ChatStateV2Repository,
  scope: Scope,
  chatId: string,
  messageId: string,
  now: number,
  blocked: (newest: ChatTurnLaunchAttemptRecord) => boolean,
  {
    offersServed = MAIN_HOSTED_OFFERS_SERVED,
    heldByAnother = () => false,
    wakeQueue,
    pendingQueueIds,
    onError,
  }: {
    readonly offersServed?: boolean;
    readonly heldByAnother?: (record: ChatTurnLaunchAttemptRecord) => boolean;
    readonly pendingQueueIds?: readonly string[];
    readonly onError?: (error: unknown, context: string) => void;
    readonly wakeQueue?: DaemonChatTurnAttemptsOptions['wakeQueue'];
  } = {},
): Promise<boolean> {
  const settleInput = (
    state: ChatState,
    view: ChatTurnLaunchAttemptsView,
    { claim }: ChatTurnLaunchAttemptRecord,
  ): ReturnType<typeof settleWorkerTurnEnd> =>
    claim?.host === undefined
      ? settleWorkerTurnEnd(state, chatId, messageId, view, now, offersServed)
      : { state, mutations: [] };
  const attempts = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  );
  const record = attempts.forMessage(chatId, messageId);
  if (record?.state !== 'ended') return false;
  const stored = await repository.getState(scope, { chatIds: [] });
  const wake = async (): Promise<void> => {
    try {
      await wakeQueue?.({ scope, chatId }, true);
    } catch (error) {
      try {
        onError?.(error, 'chat-turn-stop:queue-wake');
      } catch {}
    }
  };
  const missedWake = (state: ChatState): boolean =>
    !!pendingQueueIds?.some((id) =>
      state.runtimeByChatId[chatId]?.queuedMessageIds.includes(id),
    ) && requeuedAtEnd(state, chatId, messageId);
  const runtime = stored.runtimeByChatId[chatId];
  if (
    runtime?.activeTurn?.userMessageId !== messageId &&
    !unnamedWake(runtime, attempts, laterRunOf(attempts, record)) &&
    settleInput(stored, attempts, record).mutations.length === 0
  ) {
    if (missedWake(stored) && !blocked(record)) void wake();
    return false;
  }
  let wrote = false;
  let requeued = false;
  await repository.transactWith(
    scope,
    (current, _revision, transaction) => {
      wrote = false;
      requeued = false;
      const view = transaction.turnLaunchAttempts;
      const newest = view?.forMessage(chatId, messageId);
      if (!view || newest?.state !== 'ended' || blocked(newest)) return [];
      const later = laterRunOf(view, newest);
      if (later && (!later.wake || later.state !== 'ended')) return [];
      const settled = settleInput(current, view, newest);
      const mutations = settledInputMutations(
        chatId,
        settled,
        heldByAnother(later ?? newest)
          ? []
          : later
            ? endStoredWake(settled.state, later, now, view)
            : endStoredTurn(
                settled.state,
                chatId,
                messageId,
                newest.outcome ?? 'cancelled',
                now,
                newest.claim?.turnRunId,
                {
                  foundLate: true,
                  rowsLost: newest.transcriptIncomplete === true,
                },
              ),
      );
      requeued = settled.runtime !== undefined || missedWake(current);
      wrote = mutations.length > 0;
      return mutations;
    },
    { source: 'provider', chatIds: [chatId], fullTranscript: true },
  );
  if (requeued) void wake();
  return wrote;
}
