import type { ChatSendMessageResult } from '@canopy/desktop-shared/types';
import type { ChatState } from './state';
import type { ChatTab } from './types';

type SetChatState = (update: (state: ChatState) => Partial<ChatState>) => void;

export function newFreshSessionChoice(): string {
  return crypto.randomUUID();
}

export function sessionAfterReplacedModel(
  before: Pick<ChatTab, 'providerType' | 'executionHarness'>,
  after: Pick<ChatTab, 'providerType' | 'executionHarness'>,
): Pick<
  ChatTab,
  'sdkSessionId' | 'startFreshSessionOnNextSend' | 'claudeForkSessionOnNextSend'
> {
  if (
    [before, after].every(
      ({ providerType, executionHarness }) =>
        providerType === 'claude' &&
        (executionHarness ?? 'claude') === 'claude',
    )
  )
    return {};
  return {
    sdkSessionId: undefined,
    startFreshSessionOnNextSend: newFreshSessionChoice(),
    claudeForkSessionOnNextSend: undefined,
  };
}

export function startsFreshSession(send: {
  readonly sessionId: string | undefined;
  readonly choice?: string | undefined;
  readonly noSafeForkPoint?: boolean;
  readonly leavesEmptyTerminal?: boolean;
}): boolean {
  return (
    send.sessionId === undefined &&
    (send.choice !== undefined ||
      send.noSafeForkPoint === true ||
      send.leavesEmptyTerminal === true)
  );
}

function updateTab(
  state: ChatState,
  key: string,
  chatId: string,
  update: (tab: ChatTab) => ChatTab,
): Partial<ChatState> {
  const chats = state.worktreeChats[key];
  if (!chats) return state;
  const tabs = chats.tabs.map((tab) => (tab.id === chatId ? update(tab) : tab));
  return tabs.every((tab, index) => tab === chats.tabs[index])
    ? state
    : { worktreeChats: { ...state.worktreeChats, [key]: { ...chats, tabs } } };
}

export function takeFreshSessionChoice(
  set: SetChatState,
  key: string,
  chatId: string,
): string | undefined {
  let taken: string | undefined;
  set((state) =>
    updateTab(state, key, chatId, (tab) => {
      taken = tab.startFreshSessionOnNextSend;
      if (taken === undefined) return tab;
      const next = { ...tab };
      delete next.startFreshSessionOnNextSend;
      return next;
    }),
  );
  return taken;
}

export async function spendFreshSessionChoice<
  Result extends ChatSendMessageResult | undefined,
>(
  set: SetChatState,
  target: { readonly key: string; readonly chatId: string },
  choice: string | undefined,
  send: Promise<Result>,
): Promise<Result> {
  const giveBack = (): void => {
    if (choice === undefined) return;
    set((state) =>
      updateTab(state, target.key, target.chatId, (tab) =>
        tab.startFreshSessionOnNextSend === undefined &&
        tab.sdkSessionId === undefined
          ? { ...tab, startFreshSessionOnNextSend: choice }
          : tab,
      ),
    );
  };
  try {
    const result = await send;
    if (
      result?.watcherDeliveryHeld ||
      result?.refusedAuthDependencies ||
      result?.refusedSend
    )
      giveBack();
    return result;
  } catch (error) {
    giveBack();
    throw error;
  }
}
