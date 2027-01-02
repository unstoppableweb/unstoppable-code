import { getAppErrorDefinition } from '@canopy/protocol/app-errors';
import { DELIVERY_UNKNOWN_SUFFIX } from '@canopy/desktop-shared/lib/turn-utils';
import type { ChatRuntimeState } from '@canopy/desktop-shared/types';
import type {
  ChatMessage,
  ChatTab,
  LocalSubmission,
  QueuedChatMessage,
  SendMessageDispatchOptions,
} from './types';

const copyOf = (code: Parameters<typeof getAppErrorDefinition>[0]): string => {
  const { title, description } = getAppErrorDefinition(code).copy;
  return [title, description].join(' ');
};
export const LOCAL_DELIVERY_UNKNOWN = copyOf(
  'external.chat_message_delivery_unknown',
);
export const TURN_NOT_STARTED = copyOf('external.service_unavailable');

export function clearAcceptedQueuedComposerAttachments(
  tab: ChatTab,
  submittedAttachments: NonNullable<ChatTab['pendingAttachments']>,
  submittedRevertAttachmentPath: string | undefined,
): ChatTab {
  const submittedAttachmentInstances = new Set(submittedAttachments);
  const currentAttachments = tab.pendingAttachments ?? [];
  const remainingAttachments = currentAttachments.filter(
    (attachment) => !submittedAttachmentInstances.has(attachment),
  );
  const attachmentsChanged =
    remainingAttachments.length !== currentAttachments.length;
  const revertAttachmentChanged =
    submittedRevertAttachmentPath !== undefined &&
    tab.pendingRevertAttachmentPath === submittedRevertAttachmentPath;

  if (!attachmentsChanged && !revertAttachmentChanged) {
    return tab;
  }

  const next = { ...tab };
  if (attachmentsChanged) {
    next.pendingAttachments =
      remainingAttachments.length > 0 ? remainingAttachments : undefined;
  }
  if (revertAttachmentChanged) {
    delete next.pendingRevertAttachmentPath;
  }
  return next;
}

type PendingRows = Pick<
  ChatTab,
  'pendingUserMessages' | 'pendingQueueMessages' | 'provisionalFirstSend'
>;

export function retainUnconfirmedSend(tab: ChatTab, id: string): ChatTab {
  const local =
    tab.pendingUserMessages?.find((row) => row.id === id)?.localSend ??
    tab.pendingQueueMessages?.find((row) => row.userMessageId === id)
      ?.localSend;
  if (!local) return tab;
  const { pendingAttachments, revertAttachmentPath, ...ownership } = local;
  if (pendingAttachments)
    tab = clearAcceptedQueuedComposerAttachments(
      tab,
      pendingAttachments,
      revertAttachmentPath,
    );
  const retained: LocalSubmission = { ...ownership, unconfirmed: true };
  const first = tab.provisionalFirstSend;
  const next: ChatTab = {
    ...endLocalTurn(tab, id, local),
    ...(first?.userMessageId === id
      ? { provisionalFirstSend: { ...first, phase: 'unconfirmed' } }
      : {}),
    pendingUserMessages: tab.pendingUserMessages?.map((row) =>
      row.id === id ? { ...row, localSend: retained } : row,
    ),
    pendingQueueMessages: tab.pendingQueueMessages?.map((row) =>
      row.userMessageId === id
        ? {
            ...row,
            localSend: retained,
            hidden: undefined,
            message: { ...row.message, reason: LOCAL_DELIVERY_UNKNOWN },
          }
        : row,
    ),
  };
  return next;
}

export function isSameChat(
  earlier: Pick<ChatTab, 'createdAt' | 'datedHere'>,
  later: Pick<ChatTab, 'createdAt'>,
): boolean {
  return earlier.createdAt === later.createdAt || earlier.datedHere === true;
}

function endLocalTurn(
  tab: ChatTab,
  id: string,
  local?: LocalSubmission,
): ChatTab {
  const ownsTurn = tab.pendingTurn?.userMessageId === id;
  const timer =
    local?.timerId ?? (ownsTurn ? tab.pendingTurn?.timerMessage.id : undefined);
  const ownsLease = tab.sendingLease?.userMessageId === id;
  if (!ownsTurn && !ownsLease && !timer) return tab;
  return {
    ...tab,
    ...(ownsTurn ? { pendingTurn: undefined } : {}),
    ...(ownsLease ? { sendingLease: undefined } : {}),
    ...(local?.optimisticStreaming && ownsTurn && tab.status === 'streaming'
      ? { status: 'idle' }
      : {}),
    messages: timer
      ? tab.messages.filter((row) => row.id !== timer)
      : tab.messages,
  };
}

export function retirePendingSubmission<T extends PendingRows>(
  tab: T,
  id: string,
): T {
  const users = tab.pendingUserMessages?.filter((row) => row.id !== id);
  const queue = tab.pendingQueueMessages?.filter(
    (row) => row.userMessageId !== id,
  );
  const first = tab.provisionalFirstSend;
  return {
    ...tab,
    ...(first?.userMessageId === id && first.phase === 'unconfirmed'
      ? { provisionalFirstSend: undefined }
      : {}),
    pendingUserMessages: users?.length ? users : undefined,
    pendingQueueMessages: queue?.length ? queue : undefined,
  };
}

export function preservePendingUserMessages<
  T extends {
    messages: ChatMessage[];
    provisionalFirstSend?: ChatTab['provisionalFirstSend'];
    pendingUserMessages?: ChatTab['pendingUserMessages'];
    pendingTurn?: ChatTab['pendingTurn'];
    pendingQueueDispatch?: ChatTab['pendingQueueDispatch'];
    pendingQueueMessages?: ChatTab['pendingQueueMessages'];
  },
>(
  tab: T,
  messages: ChatMessage[],
  authoritativeMessages: ChatMessage[] = messages,
): T {
  tab = reconcilePendingTurn(
    reconcileQueueDispatch({ ...tab, messages }, authoritativeMessages),
  );
  messages = tab.messages;
  if (!tab.pendingUserMessages?.length && !tab.pendingQueueMessages?.length)
    return { ...tab, messages };
  const confirmed = new Map(
    authoritativeMessages.map((message) => [message.id, message]),
  );
  for (const row of tab.pendingUserMessages ?? []) {
    const saved = confirmed.get(row.id);
    if (!saved) continue;
    if (messages !== authoritativeMessages)
      messages = messages.map((message) =>
        message.id === saved.id ? saved : message,
      );
    tab = retirePendingSubmission(tab, row.id);
  }
  for (const row of tab.pendingQueueMessages ?? []) {
    if (confirmed.has(row.userMessageId))
      tab = retirePendingSubmission(tab, row.userMessageId);
  }
  const visible = new Set(messages.map((message) => message.id));
  const missing = (tab.pendingUserMessages ?? [])
    .filter((message) => !visible.has(message.id))
    .map((row) => {
      if (!row.localSend?.timerId) return row;
      const message = { ...row };
      delete message.localSend;
      return message;
    });
  return {
    ...tab,
    messages: missing.length ? [...messages, ...missing] : messages,
  };
}

function reconcilePendingQueueMessages(
  tab: ChatTab,
  rows: readonly QueuedChatMessage[],
): ChatTab {
  const pending = tab.pendingQueueMessages;
  if (!pending?.length) return tab;
  const consumed = new Set<string>();
  for (const entry of pending) {
    const match = rows.find(
      (row) =>
        row.hostQueueEntryId !== undefined &&
        !consumed.has(row.hostQueueEntryId) &&
        (row.supersedesUserMessageId !== undefined
          ? row.supersedesUserMessageId === entry.userMessageId
          : row.origin === 'desktop' &&
            !entry.previousHostIds.includes(row.hostQueueEntryId) &&
            row.text === entry.message.text &&
            JSON.stringify(row.fileReferences ?? []) ===
              JSON.stringify(entry.message.fileReferences ?? []) &&
            JSON.stringify(row.attachmentPaths ?? []) ===
              JSON.stringify(entry.message.attachmentPaths ?? [])),
    );
    if (!match?.hostQueueEntryId) continue;
    consumed.add(match.hostQueueEntryId);
    tab = retirePendingSubmission(tab, entry.userMessageId);
  }
  return consumed.size === 0
    ? tab
    : {
        ...tab,
        pendingQueueMessages: tab.pendingQueueMessages?.map((entry) => ({
          ...entry,
          previousHostIds: [...entry.previousHostIds, ...Array.from(consumed)],
        })),
      };
}

const projectedQueues = new WeakMap<ChatTab, QueuedChatMessage[]>();
export function presentedQueueMessages(tab: ChatTab): QueuedChatMessage[] {
  if (!tab.pendingQueueMessages?.length) return tab.queuedMessages;
  const cached = projectedQueues.get(tab);
  if (cached) return cached;
  const result = [
    ...tab.queuedMessages,
    ...tab.pendingQueueMessages.flatMap((entry) =>
      entry.hidden ? [] : [entry.message],
    ),
  ];
  projectedQueues.set(tab, result);
  return result;
}

export function reconcilePendingTurn<
  T extends {
    messages: ChatMessage[];
    pendingTurn?: ChatTab['pendingTurn'];
    turnSubmissions?: ChatTab['turnSubmissions'];
    provisionalFirstSend?: ChatTab['provisionalFirstSend'];
  },
>(tab: T): T {
  const pending = tab.pendingTurn;
  if (!pending) return tab;
  const userIndex = tab.messages.findIndex(
    (message) => message.id === pending.userMessageId,
  );
  if (userIndex < 0) return tab;
  const following = tab.messages.slice(userIndex + 1);
  const nextUser = following.findIndex((message) => message.role === 'user');
  const turn = nextUser < 0 ? following : following.slice(0, nextUser);
  const execution = turn.find(
    (message) =>
      message.id !== pending.timerMessage.id &&
      message.blocks.some((block) => block.type === 'turn_timer'),
  );
  if (!execution) return tab;
  const firstSend = tab.provisionalFirstSend;
  const retryStart =
    firstSend?.userMessageId === pending.userMessageId
      ? firstSend.retryStartedAt
      : undefined;
  const startedAt =
    retryStart ??
    pending.timerMessage.blocks.find((block) => block.type === 'turn_timer')
      ?.startedAt;
  const turnSubmissions =
    startedAt === undefined
      ? tab.turnSubmissions
      : new Map(tab.turnSubmissions).set(execution.id, {
          userMessageId: pending.userMessageId,
          startedAt,
        });
  return {
    ...tab,
    turnSubmissions,
    pendingTurn: undefined,
    messages: tab.messages.filter(
      (message) => message.id !== pending.timerMessage.id,
    ),
  };
}

export function retireRemovedPendingTurn(
  tab: ChatTab,
  userMessageId: string,
): ChatTab {
  const user = tab.pendingUserMessages?.find((row) => row.id === userMessageId);
  const queue = tab.pendingQueueMessages?.find(
    (row) => row.userMessageId === userMessageId,
  );
  const first = tab.provisionalFirstSend;
  if (
    !user &&
    !queue &&
    tab.pendingTurn?.userMessageId !== userMessageId &&
    tab.sendingLease?.userMessageId !== userMessageId &&
    first?.userMessageId !== userMessageId
  )
    return tab;
  const local = user?.localSend ?? queue?.localSend;
  const next = retirePendingSubmission(
    endLocalTurn(tab, userMessageId, local),
    userMessageId,
  );
  const title = first?.userMessageId === userMessageId ? first : local;
  if (
    title?.ownedTitle &&
    title.priorTitle &&
    !tab.customTitle &&
    tab.title === title.ownedTitle.title &&
    tab.automaticTitleState === title.ownedTitle.automaticTitleState
  ) {
    Object.assign(next, title.priorTitle);
  }
  if (first?.userMessageId === userMessageId) delete next.provisionalFirstSend;
  if (user)
    next.messages = next.messages.filter((row) => row.id !== userMessageId);
  return next;
}

export interface UnansweredSend {
  readonly userMessageId: string;
  readonly text: string;
  readonly fileReferences?: QueuedChatMessage['fileReferences'];
  readonly attachmentPaths?: QueuedChatMessage['attachmentPaths'];
}

export const isPersonalSend = (
  options: SendMessageDispatchOptions | undefined,
  inputMode: ChatMessage['inputMode'],
): boolean =>
  options?.watcherDeliveryId === undefined &&
  options?.watcherFired === undefined &&
  (options?.initiationSource ?? 'user') === 'user' &&
  !options?.acceptedInputId &&
  !options?.agentSent &&
  (options?.assistantMode === undefined ||
    (options.assistantMode === 'app-advisor' &&
      (inputMode !== undefined || options.personalPrompt === true)));

export function unansweredSends(
  tab: Pick<
    ChatTab,
    | 'pendingUserMessages'
    | 'pendingQueueMessages'
    | 'provisionalFirstSend'
    | 'queuedMessages'
  >,
  owner: number,
): readonly UnansweredSend[] {
  const first = tab.provisionalFirstSend;
  const waitingId =
    first?.phase === 'preparing' || first?.phase === 'failed'
      ? first.userMessageId
      : undefined;
  return [
    ...(tab.pendingUserMessages ?? []).flatMap((row) =>
      !row.localSend?.textKeptByCaller &&
      (row.localSend?.unconfirmed ||
        row.localSend?.personal ||
        row.id === waitingId)
        ? [
            {
              userMessageId: row.id,
              text: row.blocks
                .flatMap((block) => (block.type === 'text' ? block.text : []))
                .join('\n\n'),
              fileReferences: row.blocks.flatMap((block) =>
                block.type === 'file_references' ? block.references : [],
              ),
              attachmentPaths: row.attachmentPaths,
            },
          ]
        : [],
    ),
    ...(tab.pendingQueueMessages ?? []).flatMap(
      ({ userMessageId, message, localSend }) =>
        localSend && !localSend.textKeptByCaller
          ? [
              {
                userMessageId,
                text: message.text,
                fileReferences: message.fileReferences,
                attachmentPaths: message.attachmentPaths,
              },
            ]
          : [],
    ),
    ...tab.queuedMessages.flatMap(
      ({
        hostQueueEntryId,
        dispatchOptions,
        text,
        fileReferences,
        attachmentPaths,
      }) =>
        hostQueueEntryId === undefined &&
        dispatchOptions?.localAccountEpoch === owner &&
        !dispatchOptions.textKeptByCaller &&
        dispatchOptions.acceptedInputId === undefined
          ? [
              {
                userMessageId:
                  dispatchOptions.userMessageId ?? crypto.randomUUID(),
                text,
                fileReferences,
                attachmentPaths,
              },
            ]
          : [],
    ),
  ];
}

export function clearLocalSubmissions(tab: ChatTab): ChatTab {
  for (const row of tab.pendingUserMessages ?? []) {
    if (row.localSend || row.id === tab.provisionalFirstSend?.userMessageId)
      tab = retireRemovedPendingTurn(tab, row.id);
  }
  for (const row of tab.pendingQueueMessages ?? []) {
    if (!row.localSend) continue;
    tab = clearAcceptedQueuedComposerAttachments(
      tab,
      row.localSend.pendingAttachments ?? [],
      row.localSend.revertAttachmentPath,
    );
    tab = retireRemovedPendingTurn(tab, row.userMessageId);
  }
  return tab;
}

export function withdrawQueuedSends(
  tab: ChatTab,
  rows: readonly QueuedChatMessage[],
): ChatTab {
  const turnRuns = tab.status === 'streaming';
  for (const [index, row] of rows.entries()) {
    const id = row.supersedesUserMessageId;
    if (id === undefined) continue;
    const pending = tab.pendingUserMessages?.find(
      (message) => message.id === id,
    );
    if (!pending) continue;
    const held =
      row.blockedByBackgroundWork === true ||
      row.waitingReason === 'memory' ||
      row.waitingReason === 'turn_limit' ||
      row.waitingReason === 'worktree_setup';
    if (index === 0 && !turnRuns && !held && !pending.localSend?.unconfirmed)
      continue;
    const retired = retirePendingSubmission(
      endLocalTurn(tab, id, pending.localSend),
      id,
    );
    tab = {
      ...retired,
      ...(retired.provisionalFirstSend?.userMessageId === id
        ? { provisionalFirstSend: undefined }
        : {}),
      messages: retired.messages.filter((message) => message.id !== id),
    };
  }
  return reconcilePendingQueueMessages(tab, rows);
}

const projectedMessages = new WeakMap<ChatTab, ChatMessage[]>();
function firstSendTimestamps(tab: ChatTab): ChatMessage[] {
  const firstSend = tab.provisionalFirstSend;
  if (
    !firstSend ||
    firstSend.phase === 'queued' ||
    firstSend.phase === 'unconfirmed'
  )
    return tab.messages;
  const start = tab.messages.findIndex(
    (message) =>
      message.id ===
      (firstSend.terminalUserMessageId ?? firstSend.userMessageId),
  );
  if (start < 0) return tab.messages;
  let messages = tab.messages;
  const user = messages[start];
  if (user.timestamp !== firstSend.submittedAt) {
    messages = [...messages];
    messages[start] = { ...user, timestamp: firstSend.submittedAt };
  }
  const startedAt = firstSend.retryStartedAt ?? firstSend.submittedAt;
  for (let index = start + 1; index < tab.messages.length; index += 1) {
    const message = tab.messages[index];
    if (message.role === 'user') break;
    const timer = message.blocks.find((block) => block.type === 'turn_timer');
    if (!timer) continue;
    if (timer.startedAt === startedAt) break;
    if (messages === tab.messages) messages = [...tab.messages];
    messages[index] = {
      ...message,
      blocks: message.blocks.map((block) =>
        block === timer ? { ...timer, startedAt } : block,
      ),
    };
    break;
  }
  return messages;
}

export function presentedMessages(tab: ChatTab): ChatMessage[] {
  if (
    tab.queuedHookPlaceholder === true &&
    tab.queuedHookInfo &&
    tab.messages.length === 0
  ) {
    return presentedQueuedHookBanner(tab, tab.queuedHookInfo);
  }
  const cached = projectedMessages.get(tab);
  if (cached) return cached;
  let messages = firstSendTimestamps(tab);
  if (tab.pendingUserMessages?.some((row) => row.localSend?.unconfirmed)) {
    const ids = new Set(
      tab.pendingUserMessages
        .filter((row) => row.localSend?.unconfirmed)
        .map((row) => row.id),
    );
    messages = messages.flatMap((message): ChatMessage[] =>
      ids.has(message.id)
        ? [
            message,
            {
              id: message.id + DELIVERY_UNKNOWN_SUFFIX,
              role: 'system',
              timestamp: message.timestamp,
              blocks: [{ type: 'text', text: LOCAL_DELIVERY_UNKNOWN }],
            },
          ]
        : [message],
    );
  }
  const timer = tab.pendingTurn?.timerMessage;
  if (
    tab.status !== 'error' &&
    timer &&
    !messages.some((message) => message.id === timer.id)
  )
    messages = [...messages, timer];
  projectedMessages.set(tab, messages);
  return messages;
}

export interface StartingCanonicalTurn {
  userMessageId: string;
  startedAt: number;
}

const RUNNING_STATUSES: ReadonlySet<ChatRuntimeState['status']> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export function runningCanonicalTurn(
  tab: Pick<ChatTab, 'pendingTurn'>,
  runtime: Pick<ChatRuntimeState, 'status' | 'activeTurn'> | undefined,
): StartingCanonicalTurn | undefined {
  const active = runtime?.activeTurn;
  if (!active || !RUNNING_STATUSES.has(runtime.status)) return undefined;
  return runtime.status !== 'starting' &&
    tab.pendingTurn?.userMessageId === active.userMessageId
    ? undefined
    : active;
}

export function startingTurnTimerMessageId(userMessageId: string): string {
  return `${userMessageId}:starting-timer`;
}

const startingTimerProjections = new WeakMap<
  ChatMessage[],
  { turn: StartingCanonicalTurn; messages: ChatMessage[] }
>();

export function withStartingTurnTimer(
  messages: ChatMessage[],
  turn: StartingCanonicalTurn,
): ChatMessage[] {
  const cached = startingTimerProjections.get(messages);
  if (
    cached &&
    cached.turn.userMessageId === turn.userMessageId &&
    cached.turn.startedAt === turn.startedAt
  )
    return cached.messages;
  const start = messages.findIndex(
    (message) => message.id === turn.userMessageId,
  );
  if (start < 0) return messages;
  let end = start + 1;
  while (end < messages.length && messages[end].role !== 'user') {
    if (messages[end].blocks.some((block) => block.type === 'turn_timer'))
      return messages;
    end += 1;
  }
  const timer: ChatMessage = {
    id: startingTurnTimerMessageId(turn.userMessageId),
    role: 'system',
    timestamp: turn.startedAt,
    blocks: [
      { type: 'turn_timer', startedAt: turn.startedAt, completedAt: null },
    ],
  };
  const projected = [...messages.slice(0, end), timer, ...messages.slice(end)];
  startingTimerProjections.set(messages, { turn, messages: projected });
  return projected;
}

export function reconcileQueueDispatch<
  T extends {
    messages: ChatMessage[];
    pendingUserMessages?: ChatTab['pendingUserMessages'];
    pendingTurn?: ChatTab['pendingTurn'];
    pendingQueueDispatch?: ChatTab['pendingQueueDispatch'];
  },
>(tab: T, authoritativeMessages: ChatMessage[]): T {
  const pending = tab.pendingQueueDispatch;
  if (!pending) return tab;
  const payload = (message: ChatMessage): string =>
    JSON.stringify({
      text: message.blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n'),
      references: message.blocks.flatMap((block) =>
        block.type === 'file_references' ? block.references : [],
      ),
      attachments: message.attachmentPaths ?? [],
    });
  const expected = payload(pending.message);
  const accepted = authoritativeMessages.find(
    (message) =>
      message.role === 'user' &&
      message.id !== pending.message.id &&
      (pending.supersedesUserMessageId !== undefined
        ? message.id === pending.supersedesUserMessageId
        : !pending.previousMessageIds.includes(message.id) &&
          payload(message) === expected),
  );
  if (!accepted) return tab;
  return {
    ...tab,
    pendingQueueDispatch: undefined,
    messages: tab.messages.filter(
      (message) => message.id !== pending.message.id,
    ),
    pendingUserMessages: tab.pendingUserMessages?.filter(
      (message) => message.id !== pending.message.id,
    ),
    pendingTurn:
      tab.pendingTurn?.userMessageId === pending.message.id
        ? { ...tab.pendingTurn, userMessageId: accepted.id }
        : tab.pendingTurn,
  };
}

export function presentDequeuedMessage(
  tab: ChatTab,
  row: QueuedChatMessage,
  timestamp: number,
): ChatTab {
  if (!row.hostQueueEntryId) return tab;
  if (
    row.supersedesUserMessageId !== undefined &&
    tab.messages.some(
      (message) =>
        message.role === 'user' && message.id === row.supersedesUserMessageId,
    )
  )
    return tab;
  const user: ChatMessage = {
    id: `pending-queue-user:${row.hostQueueEntryId}`,
    role: 'user',
    timestamp,
    blocks: [
      ...(row.fileReferences?.length
        ? [{ type: 'file_references', references: row.fileReferences } as const]
        : []),
      { type: 'text', text: row.text },
    ],
    ...(row.attachmentPaths ? { attachmentPaths: row.attachmentPaths } : {}),
    ...(row.attachmentPromptContexts
      ? { attachmentPromptContexts: row.attachmentPromptContexts }
      : {}),
    ...(row.watcherFired ? { watcherFired: row.watcherFired } : {}),
  };
  return {
    ...tab,
    messages: [...tab.messages, user],
    pendingUserMessages: [...(tab.pendingUserMessages ?? []), user],
    pendingQueueDispatch: {
      entryId: row.hostQueueEntryId,
      supersedesUserMessageId: row.supersedesUserMessageId,
      message: user,
      previousMessageIds: tab.messages.map((message) => message.id),
    },
    pendingTurn: {
      userMessageId: user.id,
      timerMessage: {
        id: `pending-queue-timer:${row.hostQueueEntryId}`,
        role: 'system',
        timestamp,
        blocks: [
          { type: 'turn_timer', startedAt: timestamp, completedAt: null },
        ],
      },
    },
  };
}

export function restoreDispatchedQueueRow(
  tab: ChatTab,
  rows: QueuedChatMessage[],
): ChatTab {
  const pending = tab.pendingQueueDispatch;
  if (!pending || !rows.some((row) => row.hostQueueEntryId === pending.entryId))
    return tab;
  return {
    ...tab,
    pendingQueueDispatch: undefined,
    messages: tab.messages.filter(
      (message) => message.id !== pending.message.id,
    ),
    pendingUserMessages: tab.pendingUserMessages?.filter(
      (message) => message.id !== pending.message.id,
    ),
    pendingTurn:
      tab.pendingTurn?.userMessageId === pending.message.id
        ? undefined
        : tab.pendingTurn,
  };
}

const queuedHookBanners = new WeakMap<
  NonNullable<ChatTab['queuedHookInfo']>,
  ChatMessage[]
>();
function presentedQueuedHookBanner(
  tab: ChatTab,
  hookInfo: NonNullable<ChatTab['queuedHookInfo']>,
): ChatMessage[] {
  const cached = queuedHookBanners.get(hookInfo);
  if (cached) return cached;
  const messages: ChatMessage[] = [
    {
      id: `queued-hook-info:${tab.id}`,
      role: 'system',
      timestamp: hookInfo.timestamp,
      blocks: [
        {
          type: 'hook_info',
          triggerName: hookInfo.triggerName,
          timestamp: hookInfo.timestamp,
        },
      ],
    },
  ];
  queuedHookBanners.set(hookInfo, messages);
  return messages;
}
