import { randomUUID } from 'node:crypto';
import { turnTookRemoteInput } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-input';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  ChatTurnLaunchAttemptRecord,
  ChatTurnLaunchAttemptsView,
} from './chat-host-ports';
import type { DaemonChatTurnAttemptKey } from './chat-turn-launch';

export type DaemonTurnStart =
  | {
      readonly kind: 'ready';
      readonly undo?: () => Promise<void>;
    }
  | { readonly kind: 'refused' };

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatTab = ChatState['tabsFile']['tabs'][number];

export function restoreTurnLatch(
  current: ChatState,
  chatId: string,
  prior: string | undefined,
): Parameters<ChatStateV2Repository['transact']>[1][number][] {
  const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
  return tab && tab.remoteTurnLatch === undefined && prior !== undefined
    ? [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: { remoteTurnLatch: prior },
        },
      ]
    : [];
}

export function latchOfUnrunLaunch(
  record: ChatTurnLaunchAttemptRecord | undefined,
): string | undefined {
  const mayHaveRun =
    record?.claim?.host === 'electron_main'
      ? record.acceptedRevision !== undefined &&
        record.promptNotHandedOver !== true
      : record?.workerEnd !== undefined &&
        record.workerEnd.turnRunId === record.claim?.turnRunId;
  return mayHaveRun ? undefined : record?.priorRemoteTurnLatch;
}

function ranBefore(
  view: ChatTurnLaunchAttemptsView,
  key: DaemonChatTurnAttemptKey,
  attemptRef: string,
): boolean {
  return view
    .toLedger()
    .records.some(
      (record) =>
        record.chatId === key.chatId &&
        record.messageId === key.messageId &&
        (record.attemptRef === attemptRef
          ? record.claim?.launchRequestId.startsWith('resume-') === true
          : record.state === 'accepted' ||
            record.state === 'ended' ||
            record.state === 'claimed'),
    );
}

function queuedRemoteMessages(
  state: ChatState,
  tab: ChatTab,
  messageId: string,
): { readonly id: string; readonly rows: ReadonlySet<string> }[] {
  const runtime = state.runtimeByChatId[tab.id];
  const queued = new Set(runtime?.queuedMessageIds ?? []);
  return [
    ...(runtime?.queuedMessages ?? [])
      .filter(({ request }) => request.remoteInput === true)
      .map(({ id, request }) => ({
        id: request.userMessageId,
        rows: new Set([id]),
      })),
    ...(queued.size > 0 ? tab.messages : [])
      .filter(({ remoteInput }) => remoteInput === true)
      .map(({ id }) => ({ id, rows: queued })),
  ].filter(({ id }) => id !== messageId);
}

function waitingRemoteMessage(
  state: ChatState,
  tab: ChatTab,
  view: ChatTurnLaunchAttemptsView,
  messageId: string,
): string | undefined {
  return queuedRemoteMessages(state, tab, messageId).find(({ id, rows }) => {
    const attempt = view.forMessage(tab.id, id);
    return (
      (attempt?.state === 'admitted' || attempt?.state === 'parked') &&
      attempt.queueEntryId !== undefined &&
      rows.has(attempt.queueEntryId)
    );
  })?.id;
}

export async function latchDaemonTurnStart(
  repository: ChatStateV2Repository,
  start: {
    readonly key: DaemonChatTurnAttemptKey;
    readonly attemptRef: string;
    readonly turnRunId: string;
    readonly retry: boolean;
  },
  onError: (error: unknown) => void,
): Promise<DaemonTurnStart> {
  const { key, attemptRef, turnRunId, retry } = start;
  const { scope, chatId, messageId } = key;
  const tabIn = (state: ChatState): ChatTab | undefined =>
    state.tabsFile.tabs.find(({ id }) => id === chatId);
  const read = async (chatIds: string[]): Promise<ChatTab | undefined> =>
    tabIn(
      await repository.getState(scope, {
        chatIds,
        messageAnchor: { messageId },
      }),
    );
  let tab: ChatTab;
  let remote: boolean;
  let mayWait: boolean;
  try {
    const state = await repository.getState(scope, {
      chatIds: [chatId],
      messageAnchor: { messageId },
      queuedInputOriginsFor: chatId,
    });
    const found = tabIn(state);
    if (!found?.messages.some(({ id }) => id === messageId))
      throw new Error("The turn's chat or message is gone.");
    tab = found;
    remote = turnTookRemoteInput(tab, messageId);
    mayWait = queuedRemoteMessages(state, tab, messageId).length > 0;
  } catch (error) {
    onError(error);
    return { kind: 'refused' };
  }
  let latch = tab.remoteTurnLatch;
  if (
    remote
      ? latch !== undefined && tab.remoteTurnPendingBind === undefined
      : (latch === undefined && !mayWait) || retry
  )
    return { kind: 'ready' };

  const turnStart = {
    chatId,
    turnId: turnRunId,
    inputId: messageId,
    keepsLatch: true,
  };
  const decide = (): Promise<unknown> =>
    repository.transactWith(
      scope,
      (current, _revision, { turnLaunchAttempts: view }) => {
        const live = tabIn(current);
        const resumes = !live || !view || ranBefore(view, key, attemptRef);
        const waiting = resumes
          ? undefined
          : waitingRemoteMessage(current, live, view, messageId);
        turnStart.keepsLatch = resumes || waiting !== undefined;
        if (remote) return [];
        if (live?.remoteTurnLatch === undefined)
          return waiting === undefined
            ? []
            : [
                {
                  type: 'tab.metadata_patched',
                  tabId: chatId,
                  patch: { remoteTurnLatch: waiting },
                },
              ];
        if (!turnStart.keepsLatch) {
          const record = view?.find(attemptRef);
          if (
            !view ||
            record?.state !== 'claimed' ||
            record.claim?.turnRunId !== turnRunId
          )
            throw new Error('The launch no longer owns this claim.');
          latch = live.remoteTurnLatch;
          view.put({ ...record, priorRemoteTurnLatch: latch });
        }
        return [];
      },
      {
        source: 'automation',
        mutationId: `turn-start:${turnRunId}`,
        chatIds: [chatId],
        messageAnchor: { messageId },
        queuedInputOriginsFor: chatId,
        turnStart,
      },
    );
  if (remote) {
    try {
      await decide();
      if ((await read([]))?.remoteTurnLatch !== undefined)
        return { kind: 'ready' };
      throw new Error("Another computer's turn could not be marked.");
    } catch (error) {
      onError(error);
      return { kind: 'refused' };
    }
  }

  const undo = async (): Promise<void> => {
    await repository.transactWith(
      scope,
      (current) => restoreTurnLatch(current, chatId, latch),
      {
        source: 'automation',
        mutationId: `turn-start-undo:${turnRunId}:${randomUUID()}`,
        chatIds: [chatId],
      },
    );
  };
  try {
    await decide();
    if ((await read([]))?.remoteTurnLatch !== undefined)
      return { kind: 'ready' };
  } catch (error) {
    onError(error);
  }
  return latch === undefined ? { kind: 'ready' } : { kind: 'ready', undo };
}
