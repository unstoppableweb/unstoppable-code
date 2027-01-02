import { randomUUID } from 'node:crypto';
import {
  type InputLedger,
  type InputRow,
  isInputLedger,
  isSteerRestoreIntent,
  STEER_REQUEUE_INTENT,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import { queuedRowIntent } from './chat-queued-row-intent';
import { runsOnlyHere } from './chat-turn-pinned-connection';
import { settleWorkerTurnInput } from './chat-turn-end-status';
import {
  carriedAttemptFields,
  queuesBehindMain,
} from './chat-turn-attempt-fields';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type Runtime = NonNullable<ChatState['runtimeByChatId'][string]>;

export type RequeueRefusal =
  | 'changed'
  | 'picked_up'
  | 'agent'
  | 'unknown_settings';

export class RequeueRefusedError extends Error {
  constructor(
    message: string,
    readonly refusal: RequeueRefusal,
  ) {
    super(message);
  }
}

export function requeueRefusal(
  row: InputRow,
  chatId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
): RequeueRefusal | undefined {
  if (row.attempts.some(({ pickedUpAt }) => pickedUpAt !== undefined))
    return 'picked_up';
  if (
    row.dismissedAt !== undefined ||
    row.ordinaryContinuation !== undefined ||
    (row.state !== 'cancelled' && row.state !== 'editing')
  )
    return 'changed';
  const last = view?.forMessage(chatId, row.id);
  if (
    row.payload.agentSenderProvenance !== undefined ||
    last?.agentSend ||
    last?.agentSent
  )
    return 'agent';
  if (last)
    return last.state === 'stopped' &&
      last.claim === undefined &&
      last.intent !== undefined &&
      last.reason !== 'pairing_revoked'
      ? undefined
      : 'unknown_settings';
  return queuedRowIntent(row.payload, 'read-again-by-the-drain') &&
    !queuesBehindMain(view, chatId)
    ? undefined
    : 'unknown_settings';
}

export function createDaemonFollowUpReturnReader(
  getRepository: () => ChatStateV2Repository | undefined,
): (scope: WorkerAgentTurnScope, messageId: string) => Promise<boolean> {
  return ({ workspaceId, worktreeId, chatId }, messageId) => {
    const scope = { projectId: workspaceId, worktreeId };
    return runWorkflowScopeHostWork([scope], async () => {
      const repository = getRepository();
      if (!repository) return false;
      const { tabsFile } = await repository.getState(scope, {
        chatIds: [chatId],
      });
      const ledger = tabsFile.tabs.find(
        ({ id }) => id === chatId,
      )?.inputDelivery;
      const row = isInputLedger(ledger)
        ? ledger.rows.find(({ id }) => id === messageId)
        : undefined;
      if (!row || row.payload.managedDelegationDeliveryId !== undefined)
        return false;
      const view = new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      );
      return (
        requeueRefusal({ ...row, state: 'cancelled' }, chatId, view) ===
        undefined
      );
    });
  };
}

export function mintRequeuedAttempt(
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  messageId: string,
  queueEntryId: string,
  offersServed: boolean,
): void {
  const last = view?.forMessage(chatId, messageId);
  if (!view || !last) return;
  const forMain =
    last.queuedBehindHost ||
    (offersServed && !runsOnlyHere(last) && queuesBehindMain(view, chatId));
  view.put({
    attemptRef: randomUUID(),
    admissionGeneration: view.nextGeneration(),
    chatId,
    messageId,
    eventNamespace: last.eventNamespace,
    state: 'admitted',
    queueEntryId,
    ...(forMain && { queuedBehindHost: 'electron_main' as const }),
    ...(last.queueRowEdited && { queueRowEdited: true as const }),
    ...carriedAttemptFields(last),
  });
}

type QueuedEntry = NonNullable<Runtime['queuedMessages']>[number];

const editedRevision = (
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  messageId: string,
): Pick<QueuedEntry, 'revision'> =>
  view?.forMessage(chatId, messageId)?.queueRowEdited ? { revision: 2 } : {};

export function requeueAtHead(
  state: ChatState,
  chatId: string,
  ledger: InputLedger,
  rowIds: ReadonlySet<string>,
  view: ChatTurnLaunchAttemptsView,
  now: number,
  offersServed: boolean,
  newQueueId: () => string = randomUUID,
):
  | {
      readonly ledger: InputLedger;
      readonly runtime: Runtime;
      readonly requeued: ReadonlySet<string>;
    }
  | undefined {
  const requeued = new Set<string>();
  const entries: QueuedEntry[] = [];
  const rows = ledger.rows.map((row): InputRow => {
    if (
      !rowIds.has(row.id) ||
      requeueRefusal({ ...row, state: 'cancelled' }, chatId, view) !== undefined
    )
      return row;
    const queueId = newQueueId();
    mintRequeuedAttempt(view, chatId, row.id, queueId, offersServed);
    requeued.add(row.id);
    entries.push({
      id: queueId,
      request: row.payload,
      origin: row.origin ?? 'desktop',
      enqueuedAtMs: now,
      ...editedRevision(view, chatId, row.id),
    });
    const {
      currentAttemptId: _attempt,
      reason: _reason,
      draft: _draft,
      queueIntent: _intent,
      editToken: _token,
      ...kept
    } = row;
    void [_attempt, _reason, _draft, _intent, _token];
    return {
      ...kept,
      state: 'queued',
      revision: row.revision + 1,
      ordinaryOnly: true,
    };
  });
  if (requeued.size === 0) return undefined;
  const base: Runtime = state.runtimeByChatId[chatId] ?? {
    status: 'idle',
    queuedMessageIds: [],
  };
  return {
    ledger: { ...ledger, rows },
    runtime: {
      ...base,
      queuedMessageIds: [
        ...entries.map(({ id }) => id),
        ...base.queuedMessageIds,
      ],
      queuedMessages: [...entries, ...(base.queuedMessages ?? [])],
    },
    requeued,
  };
}

const LIVE: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function inSentOrder<
  T extends { readonly messageId: string; readonly at: number },
>(
  chatId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
  messages: readonly T[],
): T[] {
  const first = new Map<string, number>();
  for (const record of view?.toLedger().records ?? [])
    if (record.chatId === chatId)
      first.set(
        record.messageId,
        Math.min(
          first.get(record.messageId) ?? Infinity,
          record.admissionGeneration,
        ),
      );
  const known = messages.every(({ messageId }) => first.has(messageId));
  const rank = ({ messageId, at }: T): number =>
    known ? (first.get(messageId) ?? at) : at;
  return [...messages].sort((left, right) => rank(left) - rank(right));
}

function claimedRowsBack(
  runtime: Runtime | undefined,
  chatId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
): QueuedEntry[] {
  const rows = runtime?.queuedMessages ?? [];
  const order = runtime?.queuedMessageIds ?? [];
  const back = rows.filter(
    ({ id, dispatching }) => dispatching === true && !order.includes(id),
  );
  const claimed = new Set(
    (view?.toLedger().records ?? []).flatMap((record) =>
      record.chatId === chatId && record.claim && record.queueEntryId
        ? [record.queueEntryId]
        : [],
    ),
  );
  for (const id of order) {
    const row = claimed.has(id)
      ? rows.find((each) => each.id === id)
      : undefined;
    if (!row) break;
    back.push(row);
  }
  return back;
}

export function restoreRefusedSteers(
  state: ChatState,
  chatId: string,
  ledger: InputLedger,
  view: ChatTurnLaunchAttemptsView | undefined,
  offersServed: boolean,
): { readonly ledger: InputLedger; readonly mutations: ChatMutation[] } {
  const runtime = state.runtimeByChatId[chatId];
  const waiting = new Set(
    (runtime?.queuedMessages ?? []).map(({ request }) => request.userMessageId),
  );
  const restored = ledger.rows
    .filter(
      (row) =>
        row.state === 'cancelled' &&
        row.queueIntent !== undefined &&
        isSteerRestoreIntent(row.queueIntent.commandId) &&
        row.queueIntent.epoch === ledger.epoch &&
        !waiting.has(row.id) &&
        (!(row.queueIntent.remote ?? row.payload.remoteInput) ||
          view?.forMessage(chatId, row.id) !== undefined) &&
        requeueRefusal(row, chatId, view) === undefined,
    )
    .sort((left, right) => left.createdAt - right.createdAt);
  if (restored.length === 0) return { ledger, mutations: [] };
  const back = new Set(restored);
  const rows = ledger.rows.map((row): InputRow => {
    if (!back.has(row)) return row;
    const {
      queueIntent,
      currentAttemptId: _attempt,
      draft: _draft,
      reason: _reason,
      ...kept
    } = row;
    void _attempt;
    void _draft;
    void _reason;
    return {
      ...kept,
      state: 'queued',
      revision: row.revision + 1,
      ...(queueIntent?.commandId.startsWith(STEER_REQUEUE_INTENT) && {
        ordinaryOnly: true as const,
      }),
    };
  });
  for (const { id } of restored)
    mintRequeuedAttempt(view, chatId, id, id, offersServed);
  const base: Runtime = runtime ?? { status: 'idle', queuedMessageIds: [] };
  const live = LIVE.has(base.status) || base.turn?.current !== undefined;
  const claimed = claimedRowsBack(runtime, chatId, view);
  const head = inSentOrder(chatId, view, [
    ...restored.map((row) => ({
      messageId: row.id,
      at: row.createdAt,
      entry: {
        id: row.id,
        request: row.payload,
        origin: row.origin ?? ('desktop' as const),
        enqueuedAtMs: row.createdAt,
        ...editedRevision(view, chatId, row.id),
      } satisfies QueuedEntry,
    })),
    ...claimed.map((row) => {
      const entry: QueuedEntry = { ...row };
      delete entry.dispatching;
      return {
        messageId: entry.request.userMessageId,
        at: entry.enqueuedAtMs,
        entry,
      };
    }),
  ]).map(({ entry }): QueuedEntry => entry);
  const headIds = new Set(head.map(({ id }) => id));
  return {
    ledger: { ...ledger, rows },
    mutations: [
      {
        type: 'runtime.patched',
        chatId,
        runtime: {
          ...base,
          status: live ? base.status : 'queued',
          queuedMessageIds: [
            ...headIds,
            ...base.queuedMessageIds.filter((id) => !headIds.has(id)),
          ],
          queuedMessages: [
            ...head,
            ...(base.queuedMessages ?? []).filter(({ id }) => !headIds.has(id)),
          ],
        },
      },
    ],
  };
}

export function settleWorkerTurnEnd(
  state: ChatState,
  chatId: string,
  rootUserMessageId: string,
  view: ChatTurnLaunchAttemptsView | undefined,
  now: number,
  offersServed: boolean,
): {
  readonly state: ChatState;
  readonly mutations: ChatMutation[];
  readonly runtime?: Runtime;
} {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const stored = tab && tab.kind !== 'file' ? tab.inputDelivery : undefined;
  if (!tab || !isInputLedger(stored)) return { state, mutations: [] };
  const unread = new Set(
    stored.rows
      .filter((row) => {
        const attempt = row.attempts.find(
          ({ id }) => id === row.currentAttemptId,
        );
        return (
          row.state === 'cancelled' &&
          attempt?.rootUserMessageId === rootUserMessageId &&
          attempt.withdrawnAt !== undefined &&
          attempt.uncertainAt === undefined &&
          !row.attempts.some(({ pickedUpAt }) => pickedUpAt !== undefined)
        );
      })
      .map(({ id }) => id),
  );
  const back =
    view && unread.size > 0
      ? requeueAtHead(state, chatId, stored, unread, view, now, offersServed)
      : undefined;
  const ledger =
    settleWorkerTurnInput(back?.ledger ?? stored, rootUserMessageId) ??
    back?.ledger;
  if (!ledger) return { state, mutations: [] };
  const runtimeByChatId = back
    ? { ...state.runtimeByChatId, [chatId]: back.runtime }
    : state.runtimeByChatId;
  return {
    state: {
      ...state,
      tabsFile: {
        ...state.tabsFile,
        tabs: state.tabsFile.tabs.map((each) =>
          each === tab ? { ...tab, inputDelivery: ledger } : each,
        ),
      },
      runtimeByChatId,
    },
    mutations: [
      {
        type: 'tab.metadata_patched',
        tabId: chatId,
        patch: { inputDelivery: ledger },
      },
    ],
    ...(back && { runtime: back.runtime }),
  };
}

export function settledInputMutations(
  chatId: string,
  { mutations, runtime }: ReturnType<typeof settleWorkerTurnEnd>,
  end: readonly ChatMutation[] = [],
): ChatMutation[] {
  if (end.length > 0) return [...mutations, ...end];
  return runtime
    ? [
        ...mutations,
        {
          type: 'runtime.patched',
          chatId,
          runtime: LIVE.has(runtime.status)
            ? runtime
            : { ...runtime, status: 'queued' },
        },
      ]
    : mutations;
}

export function requeuedSteerIds(ledger: unknown): ReadonlySet<string> {
  return new Set(
    isInputLedger(ledger)
      ? ledger.rows
          .filter(
            (row) =>
              row.state === 'queued' &&
              row.currentAttemptId === undefined &&
              row.attempts.some(
                ({ rootUserMessageId }) =>
                  rootUserMessageId !== undefined &&
                  rootUserMessageId !== row.id,
              ),
          )
          .map(({ id }) => id)
      : [],
  );
}

export function requeuedAtEnd(
  state: ChatState,
  chatId: string,
  rootUserMessageId: string,
): boolean {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  const ledger = tab && tab.kind !== 'file' ? tab.inputDelivery : undefined;
  return (
    isInputLedger(ledger) &&
    ledger.rows.some(
      (row) =>
        row.state === 'queued' &&
        row.currentAttemptId === undefined &&
        row.attempts.some(
          (attempt) =>
            attempt.rootUserMessageId === rootUserMessageId &&
            (attempt.admittedAt !== undefined ||
              attempt.withdrawnAt !== undefined) &&
            attempt.pickedUpAt === undefined,
        ),
    )
  );
}
