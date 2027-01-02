import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { withCommandFailedNotice } from './chat-state-notices';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isCapabilityUnavailable } from './backend';
import {
  pairedNoticeFenceHolds,
  showUnconfirmedPairedChange,
} from './paired-call-timeout';
import { createPairedComputerChat } from './paired-computer';
import { PairedAccountCheckTimeoutError } from './paired-computer/paired-computer-chat-backend';
import {
  mintPairedFenceToken,
  type PairedFenceToken,
} from './paired-computer/account-generation';
import {
  parsePairedDeviceScope,
  qualifyPairedId,
} from './paired-computer/translate';
import {
  CHAT_CREATE_FAILED_TITLE,
  CHAT_STATE_COMMAND_FAILED_NOTICE,
} from './revisioned-copy';
import { chatScopeKey } from './revisioned-sync';
import type { ChatStateNotice } from './state';
import type { ChatTab } from './types';
import { chatStoreApi } from './store-ref';
import { worktreeKey } from './utils';

export const PAIRED_CREATED_CHAT_ARRIVAL_MS = 10_000;

interface PairedChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface ChatArrivalWatch {
  readonly arrived: Promise<boolean>;
  readonly startGrace: () => void;
  readonly stop: () => void;
}

function watchForChat(
  scope: PairedChatScope,
  chatId: string,
  onArrived: (tab: ChatTab) => void,
): ChatArrivalWatch {
  const key = worktreeKey(scope);
  const find = (): ChatTab | undefined =>
    chatStoreApi()
      .getState()
      .worktreeChats[key]?.tabs.find((tab) => tab.id === chatId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish: (tab: ChatTab | undefined) => void = () => undefined;
  const arrived = new Promise<boolean>((resolve) => {
    const unsubscribe = chatStoreApi().subscribe(() => {
      const tab = find();
      if (tab !== undefined) finish(tab);
    });
    finish = (tab): void => {
      finish = (): void => undefined;
      unsubscribe();
      clearTimeout(timer);
      if (tab !== undefined) onArrived(tab);
      resolve(tab !== undefined);
    };
  });
  return {
    arrived,
    startGrace: (): void => {
      const tab = find();
      if (tab !== undefined) finish(tab);
      else
        timer = setTimeout(
          () => finish(undefined),
          PAIRED_CREATED_CHAT_ARRIVAL_MS,
        );
    },
    stop: (): void => finish(undefined),
  };
}

const refusalNotices = new WeakSet<ChatStateNotice>();

async function showRefusedPairedCreate(
  fence: PairedFenceToken,
  scope: PairedChatScope,
  reason: string | undefined,
): Promise<void> {
  if (!(await pairedNoticeFenceHolds(fence)) || !fence.isCurrent()) return;
  const notice: ChatStateNotice = {
    kind: 'command_failed',
    message: reason ?? CHAT_STATE_COMMAND_FAILED_NOTICE,
    title: CHAT_CREATE_FAILED_TITLE,
  };
  refusalNotices.add(notice);
  chatStoreApi().setState((state) =>
    withCommandFailedNotice(
      state.chatStateNotices,
      chatScopeKey(scope.projectId, scope.worktreeId),
      notice,
    ),
  );
}

function clearRefusalNotice(scope: PairedChatScope): void {
  const key = chatScopeKey(scope.projectId, scope.worktreeId);
  chatStoreApi().setState((state) => {
    const notice = state.chatStateNotices[key];
    if (notice === undefined || !refusalNotices.has(notice)) return {};
    const chatStateNotices = { ...state.chatStateNotices };
    delete chatStateNotices[key];
    return { chatStateNotices };
  });
}

export async function createPairedChat(
  scope: PairedChatScope,
  onArrived?: (tab: ChatTab) => void,
): Promise<void> {
  const { deviceId } = parsePairedDeviceScope(scope);
  const fence = mintPairedFenceToken(deviceId);
  const chatId = qualifyPairedId(deviceId, crypto.randomUUID());
  const watch = watchForChat(scope, chatId, (tab) => {
    if (!fence.isCurrent()) return;
    clearRefusalNotice(scope);
    onArrived?.(tab);
    queueMicrotask(() => {
      const chats = chatStoreApi().getState().worktreeChats[worktreeKey(scope)];
      if (fence.isCurrent() && chats?.tabs.some((open) => open.id === chatId))
        chatStoreApi().getState().switchTab(chatId, scope);
    });
  });
  try {
    const result = await createPairedComputerChat(fence, { ...scope, chatId });
    if (result.outcome !== 'applied' && result.outcome !== 'already_applied') {
      watch.stop();
      await showRefusedPairedCreate(
        fence,
        scope,
        typeof result.reason === 'string' ? result.reason : undefined,
      );
      return;
    }
  } catch (error) {
    reportClientAppError(error, { source: 'chat_create.paired' });
    if (
      isCapabilityUnavailable(error) ||
      error instanceof PairedAccountCheckTimeoutError
    ) {
      watch.stop();
      await showRefusedPairedCreate(fence, scope, undefined);
      return;
    }
  }
  watch.startGrace();
  if (!(await watch.arrived)) void showUnconfirmedPairedChange(fence, scope);
}

export function createChatFromPress(target: PairedChatScope): void {
  if (isPairedComputerId(target.projectId)) {
    void createPairedChat(target);
    return;
  }
  chatStoreApi().getState().createTab(target);
}
