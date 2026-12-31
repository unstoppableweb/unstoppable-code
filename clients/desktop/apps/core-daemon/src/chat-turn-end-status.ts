import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { emptyCompletionTurn } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import { withInterruptedTurn } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import { withTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import {
  isInputLedger,
  restoreInputLedger,
  type InputLedger,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import { unsentNoteId } from '@canopy/protocol/canopy-core';
import type {
  ChatTurnLaunchAttemptRecord,
  ChatTurnRunOutcome,
} from './chat-host-ports';
import { sentByScopedCaller } from './scoped-caller-families';

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Runtime = NonNullable<State['runtimeByChatId'][string]>;
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];

export function incompleteAnswerNote(
  chatId: string,
  messageId: string,
  turnRunId: string,
  at: number,
): Mutation {
  return {
    type: 'message.upserted',
    chatId,
    message: {
      id: `${messageId}:incomplete:${turnRunId}`,
      role: 'system',
      timestamp: at,
      blocks: [
        {
          type: 'text',
          text: 'Part of this answer could not be saved, so it may be incomplete.',
        },
      ],
    },
  };
}

export function unsentPromptNote(
  chatId: string,
  messageId: string,
  at: number,
): Mutation {
  return {
    type: 'message.upserted',
    chatId,
    message: {
      id: unsentNoteId(messageId),
      role: 'system',
      timestamp: at,
      blocks: [
        {
          type: 'text',
          text: 'This message was not sent to the agent. Send it as a new message.',
        },
      ],
    },
  };
}

export function incompleteRunEndMutations(
  ends: readonly Mutation[],
  state: State,
  run: {
    readonly chatId: string;
    readonly messageId: string;
    readonly turnRunId: string;
    readonly outcome: ChatTurnRunOutcome;
    readonly incomplete: boolean;
    readonly wake?: boolean;
  },
  now: number,
): Mutation[] {
  const { chatId, messageId, turnRunId, outcome, incomplete, wake } = run;
  if (!incomplete || outcome !== 'completed' || ends.length === 0)
    return [...ends];
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const chat = tab?.kind === 'file' ? undefined : tab;
  return [
    incompleteAnswerNote(chatId, messageId, turnRunId, now),
    ...ends.map((mutation) =>
      mutation.type === 'runtime.patched' &&
      mutation.runtime.status === 'completed'
        ? {
            ...mutation,
            runtime: { ...mutation.runtime, status: 'failed' as const },
          }
        : mutation,
    ),
    ...(chat && !wake
      ? [
          {
            type: 'tab.metadata_patched' as const,
            tabId: chatId,
            patch: {
              turnEnds: withTurnEnd(
                chat.turnEnds,
                messageId,
                'failed',
                chat.turnEnds?.[messageId]?.endedAt ?? now,
                chat.lastAcceptedUserMessageId,
              ),
            },
          },
        ]
      : []),
  ];
}

export function emptiedTurn(
  runtime: Runtime | undefined,
  messageId: string,
  outcome: ChatTurnRunOutcome,
): boolean {
  return outcome === 'completed' && emptyCompletionTurn(runtime) === messageId;
}

export function replacedMarkMutations(
  state: State,
  { chatId, messageId, claim, wake }: ChatTurnLaunchAttemptRecord,
): Mutation[] {
  const turns = state.tabsFile.tabs.find(
    ({ id }) => id === chatId,
  )?.interruptedTurns;
  const mark = turns?.[messageId];
  if (
    !turns ||
    !mark ||
    mark.resumedBy ||
    mark.abandoned ||
    wake ||
    claim?.markedBefore !== true
  )
    return [];
  const { [messageId]: _replaced, ...kept } = turns;
  void _replaced;
  return [
    {
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { interruptedTurns: Object.keys(kept).length > 0 ? kept : null },
    },
  ];
}

export function chatTurnEndStatus(
  runtime: Runtime,
  messageId: string,
  outcome: ChatTurnRunOutcome,
  restart = false,
): Runtime['status'] {
  if (
    runtime.queuedMessageIds.length > 0 &&
    !(restart && outcome === 'interrupted')
  )
    return 'queued';
  return emptiedTurn(runtime, messageId, outcome) ? 'failed' : outcome;
}

export function settleWorkerTurnInput(
  stored: unknown,
  rootUserMessageId: string,
): InputLedger | undefined {
  if (!isInputLedger(stored)) return undefined;
  const ofTurn = stored.rows.filter((row) =>
    row.attempts.some(
      (attempt) =>
        attempt.id === row.currentAttemptId &&
        attempt.rootUserMessageId === rootUserMessageId &&
        attempt.pickedUpAt === undefined,
    ),
  );
  if (ofTurn.length === 0) return undefined;
  const settled = restoreInputLedger({ ...stored, rows: ofTurn });
  const byId = new Map(settled.rows.map((row) => [row.id, row]));
  const rows = stored.rows.map((row) => byId.get(row.id) ?? row);
  return rows.some((row, index) => row !== stored.rows[index])
    ? { ...stored, rows }
    : undefined;
}

export function workerTurnInputMutations(
  state: State,
  chatId: string,
  rootUserMessageIds: readonly (string | undefined)[],
): Mutation[] {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file') return [];
  let inputDelivery: InputLedger | undefined;
  for (const root of new Set(rootUserMessageIds))
    if (root !== undefined)
      inputDelivery =
        settleWorkerTurnInput(inputDelivery ?? tab.inputDelivery, root) ??
        inputDelivery;
  return inputDelivery
    ? [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: { inputDelivery },
        },
      ]
    : [];
}

export function daemonRunEndMutations(
  state: State,
  chatId: string,
  messageId: string,
  runOutcome: ChatTurnRunOutcome,
  now: number,
): Mutation[] {
  const runtime = state.runtimeByChatId[chatId];
  if (!runtime) return [];
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const outcome =
    runOutcome === 'interrupted' &&
    tab &&
    tab.kind !== 'file' &&
    sentByScopedCaller(tab.messages, messageId)
      ? 'cancelled'
      : runOutcome;
  const emptied = emptiedTurn(runtime, messageId, outcome);
  const { steeringCapabilities: _ended, ...rest } = runtime;
  void _ended;
  const next: Runtime = {
    ...rest,
    activeTurn: undefined,
    status: chatTurnEndStatus(runtime, messageId, outcome),
    lastActivityAt: now,
  };
  const recorded =
    tab && tab.kind !== 'file' ? tab.turnEnds?.[messageId] : undefined;
  const patch =
    !tab || tab.kind === 'file'
      ? undefined
      : recorded === undefined
        ? outcome === 'interrupted'
          ? {
              interruptedTurns: withInterruptedTurn(
                tab.interruptedTurns,
                messageId,
              ),
            }
          : {
              turnEnds: withTurnEnd(
                tab.turnEnds,
                messageId,
                emptied ? 'failed' : outcome,
                now,
                tab.lastAcceptedUserMessageId,
              ),
            }
        : emptied && recorded.outcome === 'completed'
          ? {
              turnEnds: withTurnEnd(
                tab.turnEnds,
                messageId,
                'failed',
                recorded.endedAt,
                tab.lastAcceptedUserMessageId,
              ),
            }
          : undefined;
  return [
    ...(patch
      ? [{ type: 'tab.metadata_patched' as const, tabId: chatId, patch }]
      : []),
    { type: 'runtime.patched', chatId, runtime: next },
  ];
}
