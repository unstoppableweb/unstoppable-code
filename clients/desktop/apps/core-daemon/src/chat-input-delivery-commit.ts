import { createHash } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  type InputLedger,
  isInputLedger,
  observeInputDelivery,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  CoreChatInputDeliveryObserveParams as Params,
  CoreChatInputDeliveryObserveResult as Result,
} from '@canopy/protocol/canopy-core';
import { rowBotRecord } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { remainingInstructions } from './chat-host-pending-instructions';

export interface InputDeliveryCommitOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly now?: () => number;
  readonly afterTurn?: true;
  readonly only?: (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  ) => boolean;
}

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];

interface InputDeliveryChange {
  readonly mutations: Mutation[];
  readonly matched?: boolean;
  readonly startsTurn?: boolean;
  readonly pickup?: Result['pickup'];
}

function movedToOwnTurn(
  ledger: InputLedger,
  rowId: string,
  attemptId: string,
): InputLedger {
  return {
    ...ledger,
    rows: ledger.rows.map((row) =>
      row.id === rowId
        ? {
            ...row,
            revision: row.revision + 1,
            attempts: row.attempts.map((attempt) => {
              if (attempt.id !== attemptId) return attempt;
              const {
                turnOutcome: _outcome,
                turnSettledAt: _settledAt,
                ...kept
              } = attempt;
              void _outcome;
              void _settledAt;
              return { ...kept, rootUserMessageId: rowId };
            }),
          }
        : row,
    ),
  };
}

export function inputDeliveryChange(
  current: State,
  chatId: string,
  rootMessageId: string,
  event: Params['event'],
  now: number,
  readFromHistory = false,
): InputDeliveryChange {
  const starting = event.phase === 'picked-up' && event.startsTurn === true;
  let pickup: Result['pickup'] = starting ? 'rejected' : undefined;
  const unchanged: InputDeliveryChange = {
    mutations: [],
    ...(pickup && { pickup }),
  };
  const tab = current.tabsFile.tabs.find(
    (t) => t.id === chatId && t.kind !== 'file',
  );
  if (!tab)
    throw new CanopyOperationError({
      kind: 'not_found',
      code: 'core.chat.ingest.chatNotFound',
      message: 'The chat was not found in this scope.',
      retry: { kind: 'never' },
    });
  const ledger = tab.inputDelivery;
  if (!isInputLedger(ledger)) return unchanged;
  const row = ledger.rows.find((r) =>
    r.attempts.some((a) => a.id === event.attemptId),
  );
  const attempt = row?.attempts.find(
    (a) =>
      a.id === event.attemptId &&
      a.generation === event.generation &&
      a.provider === event.provider,
  );
  if (
    !row ||
    !attempt ||
    row.terminalPlan !== undefined ||
    (event.userMessageId !== undefined && event.userMessageId !== row.id) ||
    (attempt.rootUserMessageId !== undefined &&
      attempt.rootUserMessageId !== rootMessageId &&
      attempt.rootUserMessageId !== row.id)
  )
    return unchanged;
  const startsOwnTurn =
    starting &&
    event.userMessageId === row.id &&
    row.currentAttemptId === attempt.id &&
    event.turnRootAccepted !== false &&
    attempt.withdrawnAt === undefined &&
    !row.attempts.some(
      (a) => a.id !== attempt.id && a.pickedUpAt !== undefined,
    );
  const takesOver =
    startsOwnTurn &&
    readFromHistory &&
    attempt.pickedUpAt !== undefined &&
    attempt.rootUserMessageId !== row.id;
  const root =
    takesOver ||
    (startsOwnTurn &&
      attempt.turnSettledAt === undefined &&
      attempt.turnOutcome === undefined);
  const next = takesOver
    ? movedToOwnTurn(ledger, row.id, attempt.id)
    : observeInputDelivery(
        ledger,
        event.startsTurn && !root
          ? { ...event, turnRootAccepted: false }
          : event,
        now,
      );
  if (
    root &&
    attempt.pickedUpAt !== undefined &&
    attempt.rootUserMessageId === row.id &&
    ledger.epoch === 0
  )
    pickup = 'already-accepted';
  const matched = event.phase === 'picked-up';
  const answer = (mutations: Mutation[]): InputDeliveryChange => ({
    mutations,
    matched: next !== ledger && matched,
    startsTurn: root,
    ...(pickup && { pickup }),
  });
  if (next === ledger) return answer([]);
  const patch = {
    type: 'tab.metadata_patched' as const,
    tabId: chatId,
    patch: { inputDelivery: next },
  };
  const shown = tab.messages.find((m) => m.id === row.id);
  if (takesOver && shown) {
    pickup = 'accepted';
    return answer([
      patch,
      {
        type: 'message.upserted',
        chatId,
        message: {
          ...shown,
          blocks: shown.blocks.map((block) =>
            block.type === 'text' && block.steering
              ? {
                  ...block,
                  ...(block.asyncQuestionAnswer && {
                    asyncQuestionAnswer: {
                      ...block.asyncQuestionAnswer,
                      startsTurn: true,
                    },
                  }),
                  steering: { startsTurn: true, rootUserMessageId: row.id },
                }
              : block,
          ),
        },
      },
    ]);
  }
  if (
    matched &&
    attempt.queueId !== undefined &&
    tab.messages.some((m) => m.id === row.id)
  ) {
    const left = remainingInstructions(
      tab,
      (attempt.payloadSnapshot ?? row.payload).pendingSystemInstructions ?? [],
    );
    return answer([
      left
        ? {
            ...patch,
            patch: { ...patch.patch, pendingSystemInstructions: left },
          }
        : patch,
    ]);
  }
  if (!matched || tab.messages.some((m) => m.id === row.id))
    return answer([patch]);
  if (root) pickup = 'accepted';
  const payload = attempt.payloadSnapshot ?? row.payload;
  const question = payload.asyncQuestionId
    ? current.tabsFile.pendingQuestions?.find(
        (q) =>
          q.chatId === chatId &&
          q.requestId === payload.asyncQuestionId &&
          q.delivery === 'async' &&
          q.answeredAt !== undefined,
      )
    : undefined;
  const botRecord = rowBotRecord(
    payload,
    payload.botModeOrigins,
    row.payload.agentSenderProvenance?.botModeOrigins,
    row.payload.botModeOrigins,
  );
  const consumed = payload.pendingSystemInstructions ?? [];
  const remaining = tab.pendingSystemInstructions?.filter(
    (item) =>
      !consumed.some((sent) => sent.id === item.id && sent.text === item.text),
  );
  return answer([
    {
      ...patch,
      patch: {
        ...patch.patch,
        ...(remaining &&
          remaining.length !== tab.pendingSystemInstructions?.length && {
            pendingSystemInstructions: remaining,
          }),
      },
    },
    {
      type: 'message.upserted',
      chatId,
      message: {
        id: row.id,
        role: 'user',
        timestamp: now,
        userMessageSource: payload.agentSent
          ? 'agent'
          : payload.watcherFired
            ? 'watcher'
            : 'human',
        ...(payload.agentSent && { agentSent: payload.agentSent }),
        ...botRecord,
        ...(payload.watcherFired && { watcherFired: payload.watcherFired }),
        ...((payload.remoteInput || row.payload.remoteInput) && {
          remoteInput: true,
        }),
        ...(payload.writtenByPerson &&
          !payload.agentSent &&
          !payload.watcherFired && { writtenByPerson: true }),
        ...(payload.attachmentPaths && {
          attachmentPaths: payload.attachmentPaths,
        }),
        ...(payload.attachmentPromptContexts && {
          attachmentPromptContexts: payload.attachmentPromptContexts,
        }),
        ...(payload.inputMode && { inputMode: payload.inputMode }),
        blocks: [
          ...(payload.fileReferences?.length
            ? [
                {
                  type: 'file_references' as const,
                  references: payload.fileReferences,
                },
              ]
            : []),
          {
            type: 'text',
            text: attempt.displayText ?? row.text,
            ...(question?.answers && {
              asyncQuestionAnswer: {
                requestId: question.requestId,
                startsTurn: root,
                answers: question.answers,
              },
            }),
            steering: {
              startsTurn: root,
              rootUserMessageId: root ? row.id : attempt.rootUserMessageId,
            },
          },
        ],
      },
    },
  ]);
}

function afterItsTurn(
  current: State,
  chatId: string,
  event: Params['event'],
): Params['event'] {
  const ledger = current.tabsFile.tabs.find(
    ({ id }) => id === chatId,
  )?.inputDelivery;
  const attempt = isInputLedger(ledger)
    ? ledger.rows
        .flatMap(({ attempts }) => attempts)
        .find(
          ({ id, provider }) =>
            id === event.attemptId && provider === event.provider,
        )
    : undefined;
  return {
    ...event,
    ...(attempt && { generation: attempt.generation }),
    ...(event.startsTurn && { turnRootAccepted: false }),
  };
}

export async function commitInputDelivery(
  options: InputDeliveryCommitOptions,
  run: { readonly messageId: string },
  params: Params,
): Promise<Result> {
  const { scope, chatId, event } = params;
  const repository = options.getRepository();
  if (!repository)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The chat host is not composed.',
      details: { reason: 'execution_uncomposed' },
      retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
    });
  let change: InputDeliveryChange = {
    mutations: [],
    ...(event.phase === 'picked-up' &&
      event.startsTurn === true && { pickup: 'rejected' as const }),
  };
  const mutationId =
    'delivery:' +
    createHash('sha256')
      .update(JSON.stringify([chatId, params.turnRunId, params.mutationId]))
      .digest('hex');
  const result = await repository.transactWith(
    scope,
    (current) => {
      if (options.only?.(current) === false) return [];
      change = inputDeliveryChange(
        current,
        chatId,
        run.messageId,
        options.afterTurn ? afterItsTurn(current, chatId, event) : event,
        (options.now ?? Date.now)(),
      );
      return change.mutations;
    },
    { source: 'provider', mutationId, chatIds: [chatId] },
  );
  return {
    observed: result.applied && change.matched === true,
    ...(change.pickup && { pickup: change.pickup }),
  };
}
