import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { useClaudeTerminalStore } from '@/stores/claudeTerminalStore';
import { useGitHubStore } from '@/stores/githubStore';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import type { StoreApi } from 'zustand';
import {
  canSendToClaudeTerminalState,
  type ClaudeTerminalClearStep,
} from './claudeTerminalPrompt';
import { localSendOwner, ownsLocalSend } from './local-send-owner';
import { getChatToastAttribution } from './notifications';
import type { ChatState } from './state';
import { chatStoreApi } from './store-ref';
import { __chatStoreSurface } from './surface';
import {
  appendQueuedMessageToTab,
  isClaudeTerminalBackedChatTab,
  isEditableChatTab,
} from './tab-utils';
import type {
  ChatTab,
  QueuedChatMessage,
  SendMessageDispatchOptions,
} from './types';
import { splitWorktreeKey, worktreeKey } from './utils';

export type KeptReason = 'unavailable' | 'conflict' | 'resource_exhausted';

const REASON_TEXT: Record<KeptReason, string> = {
  unavailable:
    "Couldn't send this message yet. It will be tried again when the terminal is ready.",
  conflict:
    'Waiting because the terminal may hold unsent text. Run now replaces it with this message.',
  resource_exhausted: 'Waiting for the terminal. It will be tried again soon.',
};

export async function terminalPromptRefusal(
  error: unknown,
): Promise<KeptReason | 'sent' | 'refused'> {
  const failure = await import('@/lib/ipc-operation-failure').then(
    ({ resolveIpcOperationFailure }) => resolveIpcOperationFailure(error),
    () => undefined,
  );
  if (failure?.status === 'already_exists') return 'sent';
  return (failure?.status === 'unavailable' ||
    failure?.status === 'conflict' ||
    failure?.status === 'resource_exhausted') &&
    failure.retry.kind === 'same_request'
    ? failure.status
    : 'refused';
}

const SLOW_STATE_MS = 1_000;

const pressed = new Set<string>();

export function sendTerminalPromptNow({
  dispatchOptions,
}: QueuedChatMessage): void {
  if (dispatchOptions?.acceptedInputId)
    pressed.add(dispatchOptions.acceptedInputId);
}

export function forgetTerminalPromptPress({
  dispatchOptions,
}: QueuedChatMessage): void {
  if (dispatchOptions?.acceptedInputId)
    pressed.delete(dispatchOptions.acceptedInputId);
}

export function terminalClearStep(
  inputId: string | undefined,
  stateWaitMs: number,
): ClaudeTerminalClearStep {
  if (inputId !== undefined && pressed.delete(inputId)) return 'forced';
  return inputId !== undefined &&
    (stateWaitMs > SLOW_STATE_MS || keptOrder.has(inputId))
    ? 'guarded'
    : 'clear';
}

interface KeptPromptTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

const isPrompt =
  (inputId: string) =>
  (message: QueuedChatMessage): boolean =>
    message.dispatchOptions?.acceptedInputId === inputId;

const keptOrder = new Map<string, number>();

export function queueKeptTerminalPrompt(
  tab: ChatTab,
  inputId: string,
  reason: KeptReason,
  message: QueuedChatMessage,
): ChatTab {
  if (tab.queuedMessages.some(isPrompt(inputId))) return tab;
  const order = keptOrder.get(inputId) ?? keptOrder.size;
  keptOrder.set(inputId, order);
  const next = tab.queuedMessages.findIndex(({ dispatchOptions }) => {
    const other = keptOrder.get(dispatchOptions?.acceptedInputId ?? '');
    return other === undefined || other > order;
  });
  const place = next === -1 ? tab.queuedMessages.length : next;
  const editing = tab.editingQueuedMessageIndex;
  return {
    ...tab,
    queuedMessages: [
      ...tab.queuedMessages.slice(0, place),
      { ...message, reason: REASON_TEXT[reason] },
      ...tab.queuedMessages.slice(place),
    ],
    ...(editing !== undefined && {
      editingQueuedMessageIndex: editing < place ? editing : editing + 1,
    }),
  };
}

export function appendTerminalPromptToTab(
  tab: ChatTab,
  message: QueuedChatMessage,
  executionHarness?: Parameters<typeof appendQueuedMessageToTab>[2],
  preservePendingAttachments?: boolean,
): ChatTab {
  const next = appendQueuedMessageToTab(
    tab,
    message,
    executionHarness,
    preservePendingAttachments,
  );
  const inputId = message.dispatchOptions?.acceptedInputId;
  if (inputId === undefined || !keptOrder.has(inputId)) return next;
  return queueKeptTerminalPrompt(
    { ...next, queuedMessages: tab.queuedMessages },
    inputId,
    'resource_exhausted',
    message,
  );
}

export function dropSentTerminalPrompt(tab: ChatTab, inputId: string): ChatTab {
  const queuedMessages = tab.queuedMessages.filter(
    (message) => !isPrompt(inputId)(message),
  );
  return queuedMessages.length === tab.queuedMessages.length
    ? tab
    : { ...tab, queuedMessages };
}

const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 30_000;

interface Retry {
  readonly delayMs: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

const retries = new Map<string, Retry>();

function arm(target: KeptPromptTarget, inputId: string, delayMs: number): void {
  clearTimeout(retries.get(inputId)?.timer);
  pressed.delete(inputId);
  const timer = setTimeout(() => {
    void retry(target, inputId, delayMs);
  }, delayMs);
  retries.set(inputId, { delayMs, timer });
}

export function retryKeptTerminalPrompt(
  target: KeptPromptTarget,
  inputId: string,
): void {
  const previous = retries.get(inputId)?.delayMs;
  arm(
    target,
    inputId,
    previous === undefined
      ? FIRST_RETRY_MS
      : Math.min(previous * 2, LAST_RETRY_MS),
  );
}

function findTab(target: KeptPromptTarget): ChatTab | undefined {
  return chatStoreApi()
    .getState()
    .worktreeChats[worktreeKey(target)]?.tabs.find(
      (tab) => tab.id === target.chatId,
    );
}

function canRetry(
  { projectId, worktreeId, chatId }: KeptPromptTarget,
  tab: ChatTab,
  inputId: string,
): boolean {
  const [next] = tab.queuedMessages;
  const terminal = useClaudeTerminalStore
    .getState()
    .getStateForChat(projectId, worktreeId, chatId);
  const ready = terminal
    ? canSendToClaudeTerminalState(terminal) && terminal.turnState === 'idle'
    : tab.claudeTerminal?.terminalId !== undefined;
  return (
    next !== undefined &&
    isPrompt(inputId)(next) &&
    tab.editingQueuedMessageIndex !== 0 &&
    tab.status !== 'streaming' &&
    ready
  );
}

function updateTab(
  target: KeptPromptTarget,
  update: (tab: ChatTab) => ChatTab,
): void {
  const key = worktreeKey(target);
  chatStoreApi().setState((state) => {
    const scope = state.worktreeChats[key];
    if (!scope) return state;
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...scope,
          tabs: scope.tabs.map((tab) =>
            tab.id === target.chatId ? update(tab) : tab,
          ),
        },
      },
    };
  });
}

function putBack(
  target: KeptPromptTarget,
  inputId: string,
  message: QueuedChatMessage,
): void {
  if (!ownsLocalSend(message.dispatchOptions?.localAccountEpoch)) return;
  updateTab(target, (entry) =>
    isTerminalPromptSettled(entry, inputId)
      ? entry
      : queueKeptTerminalPrompt(entry, inputId, 'unavailable', message),
  );
}

export function keepDequeuedTerminalPrompt(
  target: KeptPromptTarget,
  message: QueuedChatMessage,
  options: SendMessageDispatchOptions | undefined,
): SendMessageDispatchOptions | undefined {
  const inputId = message.dispatchOptions?.acceptedInputId;
  if (inputId === undefined) return options;
  const localAccountEpoch =
    message.dispatchOptions?.localAccountEpoch ??
    localSendOwner(target.projectId);
  return {
    ...options,
    ...(message.attachmentPaths && {
      attachmentPaths: message.attachmentPaths,
    }),
    ...(message.attachmentPromptContexts && {
      attachmentPromptContexts: message.attachmentPromptContexts,
    }),
    onPreDispatchRejected: () => {
      if (localAccountEpoch === undefined) return;
      const tab = findTab(target);
      if (!isEditableChatTab(tab) || !isClaudeTerminalBackedChatTab(tab))
        return;
      putBack(target, inputId, {
        ...message,
        dispatchOptions: { ...message.dispatchOptions, localAccountEpoch },
      });
      retryKeptTerminalPrompt(target, inputId);
    },
  };
}

async function retry(
  target: KeptPromptTarget,
  inputId: string,
  delayMs: number,
): Promise<void> {
  const fired = retries.get(inputId);
  const queuedIn = (tab: ChatTab | undefined): boolean =>
    tab?.queuedMessages.some(isPrompt(inputId)) === true;
  const tab = findTab(target);
  if (!tab || !queuedIn(tab)) {
    retries.delete(inputId);
    return;
  }
  const [message] = tab.queuedMessages;
  if (!message || !canRetry(target, tab, inputId)) {
    arm(target, inputId, delayMs);
    return;
  }
  updateTab(target, (entry) => dropSentTerminalPrompt(entry, inputId));
  let notTried = false;
  await chatStoreApi()
    .getState()
    .sendMessage(
      message.text,
      message.fileReferences,
      target,
      message.inputMode,
      {
        ...message.dispatchOptions,
        composerAttachmentsReserved: true,
        ...(message.attachmentPaths && {
          attachmentPaths: message.attachmentPaths,
        }),
        ...(message.attachmentPromptContexts && {
          attachmentPromptContexts: message.attachmentPromptContexts,
        }),
        onPreDispatchRejected: () => {
          notTried = true;
        },
      },
    )
    .catch(reportClientAppError);
  if (notTried) putBack(target, inputId, message);
  if (retries.get(inputId) !== fired) return;
  if (queuedIn(findTab(target))) arm(target, inputId, delayMs);
  else retries.delete(inputId);
}

export function isTerminalPromptSettled(
  tab: ChatTab,
  inputId: string,
): boolean {
  const row = tab.inputDelivery?.rows.find(({ id }) => id === inputId);
  const attempt = row?.attempts.find(({ id }) => id === row.currentAttemptId);
  return (
    row?.state === 'cancelled' ||
    row?.state === 'picked-up' ||
    attempt?.withdrawnAt !== undefined ||
    attempt?.pickedUpAt !== undefined ||
    tab.turnEnds?.[inputId] !== undefined
  );
}

const handedOver = new Set<string>();

export function noteTerminalPromptHandedOver(
  inputId: string | undefined,
): void {
  if (inputId !== undefined) handedOver.add(inputId);
}

const MAY_NOT_HAVE_RUN = 'A message sent to this chat may not have run.';
const NOTICE_DELAY_MS = 5_000;
const NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

function holdsUnsettledPrompt(tab: ChatTab): boolean {
  return (
    tab.inputDelivery?.rows.some((row) => {
      const attempt = row.attempts.find(
        ({ id }) => id === row.currentAttemptId,
      );
      return (
        attempt?.generation === 'managed-terminal' &&
        attempt.withdrawnAt === undefined &&
        attempt.pickedUpAt === undefined &&
        row.state !== 'cancelled' &&
        row.state !== 'picked-up' &&
        (row.payload.nativeAutomationRunInputId === row.id ||
          row.payload.agentSenderProvenance?.acceptedInputId === row.id) &&
        tab.turnEnds?.[row.id] === undefined &&
        !handedOver.has(row.id) &&
        Date.now() - row.createdAt < NOTICE_MAX_AGE_MS
      );
    }) === true
  );
}

function handsPromptsHere(projectId: string): boolean {
  return (
    !isPairedComputerId(projectId) &&
    readRemoteControlContext().mode !== 'remote' &&
    isBotProjectId(projectId) === (__chatStoreSurface === 'app-advisor')
  );
}

export function noticeUnsentTerminalPrompts(
  store: Pick<StoreApi<ChatState>, 'getState' | 'subscribe'>,
): void {
  const loaded = new Set<string>();
  store.subscribe(({ worktreeChats }, previous) => {
    if (worktreeChats === previous.worktreeChats) return;
    for (const [key, scope] of Object.entries(worktreeChats)) {
      if (loaded.has(key) || !scope?.tabs.length) continue;
      loaded.add(key);
      if (!handsPromptsHere(key.slice(0, key.indexOf('/')))) continue;
      if (!scope.tabs.some(holdsUnsettledPrompt)) continue;
      const target = splitWorktreeKey(key);
      setTimeout(() => {
        const tabs = store.getState().worktreeChats[key]?.tabs ?? [];
        for (const tab of tabs.filter(holdsUnsettledPrompt)) {
          const { meta, onClick } = getChatToastAttribution({
            ...target,
            chatId: tab.id,
          });
          useGitHubStore
            .getState()
            .addToast(MAY_NOT_HAVE_RUN, 'warning', onClick, {
              category: 'Chat',
              ...meta,
              forceInApp: true,
              suppressOsNotification: true,
            });
        }
      }, NOTICE_DELAY_MS);
    }
  });
}
