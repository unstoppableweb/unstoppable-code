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

/** How long a created chat may take to come in the paired computer's push. */
export const PAIRED_CREATED_CHAT_ARRIVAL_MS = 10_000;

interface PairedChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface ChatArrivalWatch {
  /** Whether the chat came; it waits until `startGrace`'s window ends. */
  readonly arrived: Promise<boolean>;
  /** The create's answer came: gives the push its window from now. */
  readonly startGrace: () => void;
  readonly stop: () => void;
}

/**
 * Calls `onArrived` in the store commit that brings the chat, before the
 * panel bridge's sweep, so a caller can place its panel. It watches for as
 * long as the create is pending, and for {@link PAIRED_CREATED_CHAT_ARRIVAL_MS}
 * after its answer.
 */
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

/**
 * The "Chat not created" notices this module wrote, by identity, so a later
 * New chat's arrival clears only one of them (CAN-8567).
 */
const refusalNotices = new WeakSet<ChatStateNotice>();

/** A refused New chat, under the worktree's notice, for the account that asked. */
async function showRefusedPairedCreate(
  fence: PairedFenceToken,
  scope: PairedChatScope,
  reason: string | undefined,
): Promise<void> {
  // Rechecked in the turn that writes: the account can change after the check.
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

/** Drops the task's notice if it is a refusal this module wrote. */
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

/**
 * A New chat for a task on another computer (CAN-8567). The computer that
 * runs the task creates it, with its own defaults, so nothing is drafted
 * here: the chat opens when that computer's push brings it. The fence is
 * minted at the person's press, so the create goes only to the pairing it
 * was made under. A refusal shows under the task; a create that may have
 * happened (no answer in time, or accepted without the chat coming) shows
 * the unconfirmed notice and reads the view again (CAN-8536).
 */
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
    // The chat may come in a whole read, which installs its tabs before its
    // revision, and an activation in between conflicts: open it once the
    // commit that brought it has finished, if it is still there.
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
    // Refused here before anything went out. Any other failure, such as a
    // timeout or a closed session, may have reached that computer.
    if (
      isCapabilityUnavailable(error) ||
      error instanceof PairedAccountCheckTimeoutError
    ) {
      watch.stop();
      await showRefusedPairedCreate(fence, scope, undefined);
      return;
    }
  }
  // Accepted, or it may have been: the chat may still come in a push.
  watch.startGrace();
  if (!(await watch.arrived)) void showUnconfirmedPairedChange(fence, scope);
}

/**
 * New chat from the person's press (+, Cmd/Ctrl+T, the palette): a task on
 * another computer has it created there. `createTab`, which other code calls
 * without a press, creates nothing for such a task.
 */
export function createChatFromPress(target: PairedChatScope): void {
  if (isPairedComputerId(target.projectId)) {
    void createPairedChat(target);
    return;
  }
  chatStoreApi().getState().createTab(target);
}
