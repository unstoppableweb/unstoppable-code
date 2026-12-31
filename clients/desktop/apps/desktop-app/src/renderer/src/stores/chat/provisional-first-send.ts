import { withoutRefusedRows } from './local-refusal';
import { normalizeFingerprintText } from '@canopy/desktop-shared/lib/transcript-fingerprint';
import { reconcilePendingTurn } from './optimistic-presentation';
import type { FileReference } from '@canopy/desktop-shared/types';
import {
  chatTabHasConversationContent,
  firstMessageTitlePatch,
  shouldGenerateTitleFromFirstMessage,
} from './tab-utils';
import type {
  ChatMessage,
  ChatTab,
  ProvisionalFirstSend,
  ProvisionalFirstSendFailure,
} from './types';

export interface ProvisionalFirstSendInput {
  userMessageId: string;
  submittedAt: number;
  text: string;
  fileReferences?: readonly FileReference[];
  attachmentPaths?: readonly string[];
}

export function provisionalTimerMessageId(userMessageId: string): string {
  return `${userMessageId}:provisional-timer`;
}

function provisionalPendingTurn(
  userMessageId: string,
  submittedAt: number,
): NonNullable<ChatTab['pendingTurn']> {
  return {
    userMessageId,
    timerMessage: {
      id: provisionalTimerMessageId(userMessageId),
      role: 'system',
      timestamp: submittedAt,
      blocks: [
        {
          type: 'turn_timer',
          startedAt: submittedAt,
          completedAt: null,
        },
      ],
    },
  };
}

export function provisionalFirstSendAttemptId(
  record: ProvisionalFirstSend,
): string {
  return record.attemptId ?? record.userMessageId;
}

export function presentProvisionalFirstSendOnTab(
  tab: ChatTab,
  input: ProvisionalFirstSendInput,
): ChatTab | null {
  if (tab.provisionalFirstSend?.userMessageId === input.userMessageId) {
    return tab;
  }
  if (
    tab.kind === 'file' ||
    tab.readOnly === true ||
    tab.status !== 'idle' ||
    tab.provisionalFirstSend !== undefined ||
    tab.pendingTurn !== undefined ||
    (tab.pendingUserMessages?.length ?? 0) > 0 ||
    chatTabHasConversationContent(tab) ||
    (!input.text.trim() && !input.attachmentPaths?.length)
  ) {
    return null;
  }
  const blocks: ChatMessage['blocks'] = input.fileReferences?.length
    ? [{ type: 'file_references', references: [...input.fileReferences] }]
    : [];
  blocks.push({ type: 'text', text: input.text });
  const message: ChatMessage = {
    id: input.userMessageId,
    role: 'user',
    timestamp: input.submittedAt,
    blocks,
    ...(input.attachmentPaths?.length
      ? { attachmentPaths: [...input.attachmentPaths] }
      : {}),
  };
  const titlePatch = firstMessageTitlePatch(tab, input.text);
  return {
    ...tab,
    ...titlePatch,
    messages: [...tab.messages, message],
    pendingUserMessages: [message],
    pendingTurn: provisionalPendingTurn(input.userMessageId, input.submittedAt),
    provisionalFirstSend: {
      userMessageId: input.userMessageId,
      submittedAt: input.submittedAt,
      phase: 'preparing',
      ...(titlePatch
        ? {
            ownedTitle: titlePatch,
            priorTitle: {
              title: tab.title,
              automaticTitleState: tab.automaticTitleState,
            },
          }
        : {}),
    },
  };
}

function ownsTitle(
  tab: ChatTab,
  record: Pick<ProvisionalFirstSend, 'ownedTitle'>,
): boolean {
  return (
    record.ownedTitle !== undefined &&
    !tab.customTitle &&
    tab.title === record.ownedTitle.title &&
    tab.automaticTitleState === record.ownedTitle.automaticTitleState
  );
}

function retireProvisionalEcho(
  tab: ChatTab,
  record: ProvisionalFirstSend,
  restoreTitle: boolean,
): ChatTab {
  const { userMessageId } = record;
  const stillPending =
    tab.pendingUserMessages?.some((message) => message.id === userMessageId) ===
    true;
  const pendingUserMessages = tab.pendingUserMessages?.filter(
    (message) => message.id !== userMessageId,
  );
  const next: ChatTab = {
    ...tab,
    messages: stillPending
      ? tab.messages.filter((message) => message.id !== userMessageId)
      : tab.messages,
    pendingUserMessages: pendingUserMessages?.length
      ? pendingUserMessages
      : undefined,
    pendingTurn:
      tab.pendingTurn?.userMessageId === userMessageId &&
      tab.pendingTurn.timerMessage.id ===
        provisionalTimerMessageId(userMessageId)
        ? undefined
        : tab.pendingTurn,
  };
  if (restoreTitle && record.priorTitle && ownsTitle(tab, record)) {
    next.title = record.priorTitle.title;
    next.automaticTitleState = record.priorTitle.automaticTitleState;
  }
  return next;
}

export function withdrawProvisionalFirstSendFromTab(
  tab: ChatTab,
  userMessageId: string,
  replacementFailureId?: string,
): ChatTab {
  const record = tab.provisionalFirstSend;
  if (
    record?.userMessageId !== userMessageId ||
    (record.phase !== 'preparing' &&
      !(
        record.phase === 'failed' &&
        replacementFailureId !== undefined &&
        record.failure?.failureId === replacementFailureId
      ))
  )
    return tab;
  if (!tab.pendingUserMessages?.some((message) => message.id === userMessageId))
    return tab;
  const next = retireProvisionalEcho(tab, record, true);
  next.pendingQueueMessages = next.pendingQueueMessages?.filter(
    (entry) => entry.userMessageId !== userMessageId,
  );
  delete next.provisionalFirstSend;
  return next;
}

export function failProvisionalFirstSendOnTab(
  tab: ChatTab,
  userMessageId: string,
  attemptId: string,
  failure: ProvisionalFirstSendFailure,
  refusedBeforeDispatch = false,
): ChatTab {
  const record = tab.provisionalFirstSend;
  if (
    record?.userMessageId !== userMessageId ||
    record.phase !== 'preparing' ||
    (record.dispatchClaimed === true && !refusedBeforeDispatch) ||
    provisionalFirstSendAttemptId(record) !== attemptId ||
    !tab.pendingUserMessages?.some((message) => message.id === userMessageId)
  )
    return tab;
  const next: ChatTab = {
    ...tab,
    provisionalFirstSend: {
      ...record,
      phase: 'failed',
      failure,
      ...(refusedBeforeDispatch ? { dispatchClaimed: false } : {}),
    },
  };
  if (
    tab.pendingTurn?.userMessageId === userMessageId &&
    tab.pendingTurn.timerMessage.id === provisionalTimerMessageId(userMessageId)
  )
    next.pendingTurn = undefined;
  return next;
}

export function retryFailedProvisionalFirstSendOnTab(
  tab: ChatTab,
  userMessageId: string,
  failureId: string,
  attemptId: string,
): ChatTab {
  const record = tab.provisionalFirstSend;
  if (
    record?.userMessageId !== userMessageId ||
    record.phase !== 'failed' ||
    record.failure?.failureId !== failureId
  )
    return tab;
  const retryStartedAt = Date.now();
  const resumed: ProvisionalFirstSend = {
    ...record,
    retryStartedAt,
    phase: 'preparing',
    attemptId,
    dispatchClaimed: false,
  };
  delete resumed.failure;
  return {
    ...tab,
    pendingTurn: provisionalPendingTurn(userMessageId, retryStartedAt),
    provisionalFirstSend: resumed,
  };
}

export function rejectUndispatchedProvisionalFirstSend(
  tab: ChatTab,
  userMessageId: string,
  timerMessageId: string,
): ChatTab {
  const record = tab.provisionalFirstSend;
  if (record?.userMessageId !== userMessageId || record.phase !== 'dispatched')
    return tab;
  const next = retireProvisionalEcho(tab, record, true);
  next.messages = next.messages.filter(
    (message) => message.id !== userMessageId && message.id !== timerMessageId,
  );
  if (next.pendingTurn?.userMessageId === userMessageId)
    next.pendingTurn = undefined;
  delete next.provisionalFirstSend;
  return next;
}

export function handOffProvisionalFirstSendToQueue(
  tab: ChatTab,
  userMessageId: string | undefined,
): ChatTab {
  const record = tab.provisionalFirstSend;
  if (!userMessageId || record?.userMessageId !== userMessageId) return tab;
  if (record.phase === 'queued') return tab;
  const queued: ProvisionalFirstSend = { ...record, phase: 'queued' };
  return {
    ...retireProvisionalEcho(tab, record, false),
    provisionalFirstSend: queued,
  };
}

export function cancelProvisionalFirstSendQueue(
  tab: ChatTab,
  userMessageId: string | undefined,
): ChatTab {
  const record = tab.provisionalFirstSend;
  if (
    !userMessageId ||
    record?.userMessageId !== userMessageId ||
    record.phase !== 'queued'
  )
    return tab;
  const next = retireProvisionalEcho(tab, record, true);
  next.pendingQueueMessages = next.pendingQueueMessages?.filter(
    (entry) => entry.userMessageId !== userMessageId,
  );
  delete next.provisionalFirstSend;
  return next;
}

export function adoptableProvisionalFirstSend(
  tab: ChatTab | undefined,
  userMessageId: string | undefined,
): ProvisionalFirstSend | undefined {
  const record = tab?.provisionalFirstSend;
  return userMessageId && record?.userMessageId === userMessageId
    ? record
    : undefined;
}

export function withoutOwnPresentedFirstSend(
  tab: ChatTab,
  userMessageId: string | undefined,
): ChatTab {
  const record = adoptableProvisionalFirstSend(tab, userMessageId);
  if (
    record?.phase !== 'preparing' ||
    tab.pendingUserMessages?.some(
      (message) => message.id === record.userMessageId,
    ) !== true
  )
    return tab;
  return {
    ...tab,
    messages: tab.messages.filter(
      (message) => message.id !== record.userMessageId,
    ),
  };
}

export function preserveProvisionalFirstSendTitle(
  previous: ChatTab,
  next: ChatTab,
): ChatTab {
  const record = previous.provisionalFirstSend;
  if (!record) return next;
  const carried: ChatTab = { ...next, provisionalFirstSend: record };
  if (
    !record.ownedTitle ||
    next.customTitle ||
    !shouldGenerateTitleFromFirstMessage(next.title) ||
    !ownsTitle(previous, record)
  ) {
    return carried;
  }
  return {
    ...carried,
    title: record.ownedTitle.title,
    automaticTitleState: record.ownedTitle.automaticTitleState,
  };
}

export function isProvisionalFirstSendAdmissionPending(
  tab: ChatTab | undefined,
): boolean {
  const record = tab?.provisionalFirstSend;
  if (!tab || !record) return false;
  if (record.phase === 'queued') {
    return (
      tab.pendingQueueMessages?.some(
        (pending) => pending.userMessageId === record.userMessageId,
      ) === true
    );
  }
  if (record.phase === 'failed') return true;
  if (record.phase === 'unconfirmed') return false;
  if (tab.status === 'error') return false;
  return (
    record.phase === 'preparing' ||
    (record.phase === 'dispatched' &&
      tab.pendingUserMessages?.some(
        (message) => message.id === record.userMessageId,
      ) === true)
  );
}

export function startingTurnUserMessageId(tab: ChatTab): string | undefined {
  const record = tab.provisionalFirstSend;
  if (
    !record ||
    record.phase === 'queued' ||
    record.phase === 'failed' ||
    record.phase === 'unconfirmed' ||
    tab.status === 'error'
  ) {
    return undefined;
  }
  return record.terminalUserMessageId ?? record.userMessageId;
}

export function reconcileProvisionalTerminalFirstSend(
  tab: ChatTab,
  incoming: readonly ChatMessage[],
): ChatTab {
  const record = tab.provisionalFirstSend;
  if (!record?.terminalPromptText || record.phase === 'queued') return tab;
  if (record.terminalUserMessageId) return reconcilePendingTurn(tab);
  const pending = tab.pendingUserMessages?.find(
    (message) => message.id === record.userMessageId,
  );
  if (!pending) return tab;
  const attachmentPaths = new Set(pending.attachmentPaths ?? []);
  const comparableText = (text: string): string =>
    normalizeFingerprintText(
      text
        .split('\n')
        .filter((line) => !attachmentPaths.has(line.trim()))
        .join('\n'),
    );
  const textOf = (message: ChatMessage): string =>
    comparableText(
      message.blocks
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n'),
    );
  const displayText = textOf(pending);
  const submittedText = comparableText(record.terminalPromptText);
  const accepted = incoming.find((message) => {
    if (message.role !== 'user' || message.timestamp < record.submittedAt)
      return false;
    const text = textOf(message);
    return (
      (submittedText !== '' && text === submittedText) ||
      (displayText !== '' &&
        (text === displayText || text.endsWith(` ${displayText}`))) ||
      (displayText === '' &&
        (pending.attachmentPaths?.length ?? 0) > 0 &&
        (message.attachmentPaths?.length ?? 0) > 0)
    );
  });
  if (!accepted) return tab;
  const pendingUserMessages = tab.pendingUserMessages?.filter(
    (message) => message.id !== record.userMessageId,
  );
  const next: ChatTab = {
    ...tab,
    messages: tab.messages.filter(
      (message) =>
        message.id !== record.userMessageId || message.id === accepted.id,
    ),
    pendingUserMessages: pendingUserMessages?.length
      ? pendingUserMessages
      : undefined,
    pendingTurn:
      tab.pendingTurn?.userMessageId === record.userMessageId
        ? { ...tab.pendingTurn, userMessageId: accepted.id }
        : tab.pendingTurn,
    provisionalFirstSend: {
      ...record,
      phase: 'dispatched',
      terminalUserMessageId: accepted.id,
    },
  };
  return reconcilePendingTurn(next);
}

export function persistableProvisionalFirstSendView(
  tab: ChatTab,
): Pick<ChatTab, 'messages' | 'title' | 'automaticTitleState'> {
  tab = withoutRefusedRows(tab);
  const record = tab.provisionalFirstSend;
  const local = tab.pendingUserMessages?.filter((row) => row.localSend);
  const title =
    record ?? local?.find((row) => row.localSend?.ownedTitle)?.localSend;
  const restore =
    title?.priorTitle && ownsTitle(tab, title) ? title.priorTitle : tab;
  const hidden = new Set<string>();
  for (const row of local ?? []) {
    hidden.add(row.id);
    if (row.localSend?.timerId) hidden.add(row.localSend.timerId);
  }
  if (
    (record?.phase === 'preparing' || record?.phase === 'failed') &&
    tab.pendingUserMessages?.some((row) => row.id === record.userMessageId)
  )
    hidden.add(record.userMessageId);
  return {
    messages: hidden.size
      ? tab.messages.filter((row) => !hidden.has(row.id))
      : tab.messages,
    title: restore.title,
    automaticTitleState: restore.automaticTitleState,
  };
}
