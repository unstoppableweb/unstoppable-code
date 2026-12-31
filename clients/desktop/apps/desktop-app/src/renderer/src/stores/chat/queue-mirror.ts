import type {
  ChatInternalRow,
  ChatQueueUpdatedEvent,
  ChatTurnPhase,
  HostQueuedMessageView,
} from '@canopy/desktop-shared/types';
import { isInternalChatRequest } from '@canopy/desktop-shared/lib/internal-chat-row';
import {
  queuedMessageForceKind,
  waitsForCreditsOnly,
  type QueuedMessageForceKind,
} from '@canopy/ui-shared/lib/queued-message-force';

import {
  restoreDispatchedQueueRow,
  withdrawQueuedSends,
} from './optimistic-presentation';
import type { LocalTurnActivity } from './turn-activity';
import type { ChatTab, QueuedChatMessage } from './types';
import type { ChatState } from './state';

type HostQueueMirrorInput = HostQueuedMessageView & {
  managedDelegationDeliveryId?: string;
  internalRow?: ChatInternalRow;
};

type HostQueueSummary = {
  waitingDelegationIds?: readonly string[];
  restartHeldByBackgroundWork?: true;
};

type HostQueueSummarySnapshot = Pick<ChatQueueUpdatedEvent, 'chatId'> &
  HostQueueSummary;

export const EMPTY_WAITING_DELEGATION_IDS: readonly string[] = Object.freeze(
  [],
);

export function normalizeWaitingDelegationIds(
  delegationIds: readonly string[] | undefined,
): readonly string[] {
  if (!delegationIds || delegationIds.length === 0) {
    return EMPTY_WAITING_DELEGATION_IDS;
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const delegationId of delegationIds) {
    if (
      typeof delegationId !== 'string' ||
      delegationId.length === 0 ||
      seen.has(delegationId)
    ) {
      continue;
    }
    seen.add(delegationId);
    normalized.push(delegationId);
  }
  if (normalized.length === delegationIds.length) return delegationIds;
  return normalized.length > 0 ? normalized : EMPTY_WAITING_DELEGATION_IDS;
}

function sameWaitingDelegationIds(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((delegationId, index) => delegationId === right[index])
  );
}

export function withHostQueueSummary(
  tab: ChatTab,
  summary: HostQueueSummary | undefined,
): ChatTab {
  const normalized = normalizeWaitingDelegationIds(
    summary?.waitingDelegationIds,
  );
  const restartHeldByBackgroundWork =
    summary?.restartHeldByBackgroundWork === true;
  if (
    tab.waitingDelegationIds !== undefined &&
    sameWaitingDelegationIds(tab.waitingDelegationIds, normalized) &&
    (tab.restartHeldByBackgroundWork === true) === restartHeldByBackgroundWork
  ) {
    return tab;
  }
  const updatedTab: ChatTab = {
    ...tab,
    waitingDelegationIds: normalized,
  };
  if (restartHeldByBackgroundWork) {
    updatedTab.restartHeldByBackgroundWork = true;
  } else {
    delete updatedTab.restartHeldByBackgroundWork;
  }
  return updatedTab;
}

export function attachHostQueueSummariesFromQueueSnapshots(
  tabs: ChatTab[],
  snapshots: readonly HostQueueSummarySnapshot[],
): ChatTab[] {
  const summaryByChatId = new Map(
    snapshots.map((snapshot) => [snapshot.chatId, snapshot]),
  );
  return tabs.map((tab) =>
    withHostQueueSummary(tab, summaryByChatId.get(tab.id)),
  );
}

export function preserveHostQueueSummaryForTab(
  previous: ChatTab | undefined,
  next: ChatTab,
): ChatTab {
  if (!previous) return next;
  return withHostQueueSummary(next, previous);
}

export function preserveHostQueueSummaries(
  previousTabs: readonly ChatTab[],
  nextTabs: ChatTab[],
): ChatTab[] {
  const previousById = new Map(previousTabs.map((tab) => [tab.id, tab]));
  return nextTabs.map((tab) =>
    preserveHostQueueSummaryForTab(previousById.get(tab.id), tab),
  );
}

export function selectRestartHeldByBackgroundWork(
  state: Pick<ChatState, 'worktreeChats'>,
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  return (
    state.worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
      (tab) => tab.id === chatId,
    )?.restartHeldByBackgroundWork === true
  );
}

export function hostQueueViewsToQueuedMessages(
  queue: readonly HostQueueMirrorInput[],
): QueuedChatMessage[] {
  return queue
    .filter((message) => !isInternalChatRequest(message))
    .map((message) => ({
      hostQueueEntryId: message.id,
      ...(message.revision !== undefined
        ? { hostQueueRevision: message.revision }
        : {}),
      ...(message.supersedesUserMessageId !== undefined
        ? { supersedesUserMessageId: message.supersedesUserMessageId }
        : {}),
      text: message.text,
      ...(message.promptSource ? { promptSource: message.promptSource } : {}),
      ...(message.fileReferences
        ? { fileReferences: message.fileReferences }
        : {}),
      ...(message.attachmentPaths
        ? { attachmentPaths: message.attachmentPaths }
        : {}),
      ...(message.attachmentPromptContexts
        ? { attachmentPromptContexts: message.attachmentPromptContexts }
        : {}),
      origin: message.origin,
      enqueuedAtMs: message.enqueuedAtMs,
      ...(message.turnPhase ? { turnPhase: message.turnPhase } : {}),
      ...(message.waitingReason
        ? { waitingReason: message.waitingReason }
        : {}),
      ...(message.waitingReason === 'remote_held' &&
      message.heldRemoteSenderLabel
        ? { heldRemoteSenderLabel: message.heldRemoteSenderLabel }
        : {}),
      ...(message.waitingReason === 'steer_unavailable' && message.steerRefusal
        ? { steerRefusal: message.steerRefusal }
        : {}),
      ...(message.queueStall ? { queueStall: message.queueStall } : {}),
      ...(message.retryable === true ? { retryable: true } : {}),
      ...(message.retryBlockedReason
        ? { retryBlockedReason: message.retryBlockedReason }
        : {}),
      ...(message.heldUntilRetry ? { heldUntilRetry: true as const } : {}),
      ...(message.blockedByBackgroundWork === true
        ? { blockedByBackgroundWork: true }
        : {}),
      ...(message.editLocked === true ? { editLocked: true } : {}),
      ...(message.forceLocked === true ? { forceLocked: true as const } : {}),
      ...(message.canSteer === true ? { canSteer: true } : {}),
      ...(message.steerBlockedByCapabilityChange === true
        ? { steerBlockedByCapabilityChange: true }
        : {}),
      ...(message.restartHeldChanges
        ? { restartHeldChanges: message.restartHeldChanges }
        : {}),
      ...(message.watcherFired ? { watcherFired: message.watcherFired } : {}),
      ...(message.agentSent ? { agentSent: message.agentSent } : {}),
    }));
}

export function attachHostQueueMirror(
  tabs: ChatTab[],
  queuedByChatId: Map<string, QueuedChatMessage[]>,
): ChatTab[] {
  if (queuedByChatId.size === 0) return tabs;

  return tabs.map((tab) => {
    const mirrored = queuedByChatId.get(tab.id);
    if (!mirrored) return tab;
    const previous = tab;
    tab = withdrawQueuedSends(
      restoreDispatchedQueueRow(tab, mirrored),
      mirrored,
    );
    const localRows = tab.queuedMessages.filter(
      (message) => message.hostQueueEntryId === undefined,
    );
    const queuedMessages = [...localRows, ...mirrored];
    const next: ChatTab = {
      ...tab,
      queuedMessages,
    };
    return followEditedRow(previous, next);
  });
}

export function followEditedRow(previous: ChatTab, next: ChatTab): ChatTab {
  const index = previous.editingQueuedMessageIndex;
  const editedId =
    index === undefined
      ? undefined
      : previous.queuedMessages[index]?.hostQueueEntryId;
  if (editedId === undefined) return next;
  const editing = next.queuedMessages.findIndex(
    (row) => row.hostQueueEntryId === editedId,
  );
  if (editing >= 0) return { ...next, editingQueuedMessageIndex: editing };
  const closed = { ...next };
  delete closed.editingQueuedMessageIndex;
  return closed;
}

const firstVersions = new WeakMap<QueuedChatMessage, QueuedChatMessage>();

export function firstVersionOfQueuedRow(
  row: QueuedChatMessage,
): QueuedChatMessage {
  return firstVersions.get(row) ?? row;
}

export function changedQueuedRow(
  row: QueuedChatMessage,
  change: Partial<QueuedChatMessage>,
): QueuedChatMessage {
  const changed = { ...row, ...change };
  firstVersions.set(changed, firstVersionOfQueuedRow(row));
  return changed;
}

export function preserveHostQueueMirror(
  previousRows: QueuedChatMessage[] | undefined,
  localRows: QueuedChatMessage[],
): QueuedChatMessage[] {
  const mirroredRows =
    previousRows?.filter((message) => message.hostQueueEntryId !== undefined) ??
    [];
  return [...localRows, ...mirroredRows];
}

export type QueuedRowForceAction = QueuedMessageForceKind;

export function queuedRowForceAction(
  message: Pick<
    QueuedChatMessage,
    | 'hostQueueEntryId'
    | 'queuedHookQueueId'
    | 'leftByCancelledHook'
    | 'turnPhase'
    | 'waitingReason'
    | 'retryBlockedReason'
    | 'heldUntilRetry'
    | 'retryable'
    | 'reason'
    | 'dispatchOptions'
  >,
  localTurn: LocalTurnActivity,
): QueuedRowForceAction | undefined {
  if (message.hostQueueEntryId !== undefined) {
    if (waitsForCreditsOnly(message)) return undefined;
    return queuedMessageForceKind({
      turnPhase: message.turnPhase,
      waitingReason: message.waitingReason,
      retryBlockedReason: message.retryBlockedReason,
      heldUntilRetry: message.heldUntilRetry,
      retryable: message.retryable,
    });
  }
  if (message.queuedHookQueueId !== undefined) return 'run-now';
  if (localTurn === 'streaming') return 'interrupt';
  if (
    localTurn === 'idle' &&
    (message.leftByCancelledHook ||
      (message.reason !== undefined &&
        message.dispatchOptions?.acceptedInputId !== undefined))
  )
    return 'run-now';
  return localTurn === 'recoverable' ? 'retry' : undefined;
}

export function queuedRowTurnPhase(
  message: Pick<QueuedChatMessage, 'hostQueueEntryId' | 'turnPhase'>,
  localTurn: LocalTurnActivity,
): ChatTurnPhase | undefined {
  if (message.hostQueueEntryId !== undefined) return message.turnPhase;
  return localTurn === 'streaming' || localTurn === 'dispatching'
    ? 'foreground'
    : 'idle';
}
