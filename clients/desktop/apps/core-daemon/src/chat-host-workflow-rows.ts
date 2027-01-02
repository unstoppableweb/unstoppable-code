import { randomUUID } from 'node:crypto';
import { queueCopiesTakenByClaims } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import { failedSendMutations } from './chat-host-messaging';
import { isHiddenQueueRow, queuedPromptMutations } from './chat-host-queue';
import type { SettleInterruptedChatsOptions } from './chat-host-reconcile';
import type {
  DaemonChatRecoveryRepository,
  UnsettledChat,
} from './chat-host-recovery';

type Scope = Parameters<ChatStateV2Repository['getState']>[0];
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatTab = ChatState['tabsFile']['tabs'][number];
type ChatRuntime = NonNullable<ChatState['runtimeByChatId'][string]>;
type WaitingRow = NonNullable<ChatRuntime['queuedMessages']>[number];
type ChatMutation = ReturnType<typeof failedSendMutations>[number];

const NOT_SENT =
  'This message was still waiting when Canopy restarted, so it was not sent. Send it again.';

const WAITS: UnsettledChat = { fenced: false, undecided: false };

const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function hasRows(runtime: ChatRuntime | undefined): runtime is ChatRuntime {
  return (
    runtime !== undefined &&
    (runtime.queuedMessageIds.length > 0 ||
      (runtime.queuedMessages?.length ?? 0) > 0)
  );
}

function inQueueOrder(runtime: ChatRuntime): WaitingRow[] {
  const place = (row: WaitingRow): number => {
    if (row.dispatching) return -1;
    const index = runtime.queuedMessageIds.indexOf(row.id);
    return index < 0 ? runtime.queuedMessageIds.length : index;
  };
  return [...(runtime.queuedMessages ?? [])].sort(
    (a, b) => place(a) - place(b),
  );
}

function isHeld(
  runtime: ChatRuntime,
  chatId: string,
  records: readonly ChatTurnLaunchAttemptRecord[],
  options: SettleInterruptedChatsOptions,
): boolean {
  return (
    options.isLive?.(chatId) === true ||
    RUNNING_STATUSES.has(runtime.status) ||
    runtime.turn?.current !== undefined ||
    records.some(
      ({ state, queueEntryId, attemptRef }) =>
        state === 'claimed' ||
        state === 'accepted' ||
        (state === 'admitted' &&
          queueEntryId === undefined &&
          options.isOwnAttempt?.(attemptRef) === true),
    )
  );
}

export async function endWaitingWorkflowRows(
  repository: DaemonChatRecoveryRepository,
  scope: Scope,
  now: number,
  options: SettleInterruptedChatsOptions = {},
): Promise<void> {
  const index = await repository.getState(scope, { chatIds: [] });
  for (const tab of index.tabsFile.tabs) {
    if (tab.kind === 'file' || tab.readOnly) continue;
    if (options.only && !options.only.has(tab.id)) continue;
    if (!hasRows(index.runtimeByChatId[tab.id])) continue;
    try {
      if (!(await endRows(repository, scope, tab.id, now, options)))
        options.onUnsettled?.(tab.id, WAITS);
    } catch (error) {
      options.onUnsettled?.(tab.id, WAITS);
      options.onError?.(error, `chat-host:workflow-rows:${tab.id}`);
    }
  }
}

async function endRows(
  repository: DaemonChatRecoveryRepository,
  scope: Scope,
  chatId: string,
  now: number,
  options: SettleInterruptedChatsOptions,
): Promise<boolean> {
  let held = false;
  await repository.transactWith(
    scope,
    (state, _revision, transaction) => {
      held = false;
      const stored = state.tabsFile.tabs.find(({ id }) => id === chatId);
      const runtime = state.runtimeByChatId[chatId];
      if (!stored || !hasRows(runtime)) return [];
      const attempts = transaction.turnLaunchAttempts;
      const records = (attempts?.toLedger().records ?? []).filter(
        (record) => record.chatId === chatId,
      );
      if (isHeld(runtime, chatId, records, options)) {
        held = true;
        return [];
      }
      const taken = queueCopiesTakenByClaims(stored.inputDelivery);
      const kept = new Set(
        records.flatMap((record) =>
          record.queueEntryId &&
          (record.queuedBehindHost || record.intent !== undefined) &&
          (record.state === 'admitted' || record.state === 'parked')
            ? [record.queueEntryId]
            : [],
        ),
      );
      const remaining: ChatRuntime = {
        ...runtime,
        queuedMessageIds: runtime.queuedMessageIds.filter((id) => kept.has(id)),
        queuedMessages: (runtime.queuedMessages ?? []).filter((row) =>
          kept.has(row.id),
        ),
      };
      if (
        remaining.queuedMessageIds.length === runtime.queuedMessageIds.length &&
        remaining.queuedMessages?.length ===
          (runtime.queuedMessages ?? []).length
      )
        return [];
      const mutations: ChatMutation[] = [];
      const here: ChatState = {
        ...state,
        runtimeByChatId: {
          ...state.runtimeByChatId,
          [chatId]: {
            ...runtime,
            queuedMessages: runtime.queuedMessages?.map((row) => ({
              ...row,
              request: { ...row.request, ...scope, chatId },
            })),
          },
        },
      };
      const known = new Set(stored.messages.map(({ id }) => id));
      const ended = new Set<string>();
      let tab: ChatTab = stored;
      for (const row of inQueueOrder(runtime)) {
        if (kept.has(row.id)) continue;
        const messageId = row.request.userMessageId;
        const waiting = records.filter(
          (record) =>
            record.queueEntryId === row.id &&
            (record.state === 'admitted' || record.state === 'parked'),
        );
        for (const record of waiting)
          attempts?.put({
            ...record,
            state: 'rejected',
            reason: 'host_unavailable',
          });
        if (
          ended.has(messageId) ||
          taken.has(row.id) ||
          isHiddenQueueRow(row.request) ||
          (known.has(messageId) && waiting.length === 0)
        )
          continue;
        ended.add(messageId);
        mutations.push(
          ...queuedPromptMutations(
            here,
            scope,
            { chatId, messageId, queueEntryId: row.id },
            'fail',
          ),
        );
        const end = failedSendMutations(
          tab,
          remaining,
          messageId,
          NOT_SENT,
          now,
        );
        mutations.push(...end);
        for (const mutation of end)
          if (mutation.type === 'tab.metadata_patched')
            tab = { ...tab, ...(mutation.patch as Partial<ChatTab>) };
      }
      if (ended.size === 0 || remaining.queuedMessageIds.length > 0)
        mutations.push({
          type: 'runtime.patched',
          chatId,
          runtime: {
            ...remaining,
            status:
              remaining.queuedMessageIds.length > 0
                ? 'queued'
                : runtime.status === 'queued'
                  ? (runtime.turn?.lastEnded?.outcome ?? 'idle')
                  : runtime.status,
          },
        });
      return mutations;
    },
    {
      source: 'automation',
      mutationId: `workflow-rows:${chatId}:${randomUUID()}`,
      chatIds: [chatId],
      fullTranscript: true,
    },
  );
  return !held;
}
