/**
 * A New Bot draft's chat session, built as the question playground's sandbox
 * (`chatQuestionSandbox.ts`) is: a typed copy of the live chat store's
 * initial state with every action replaced, so the real chat surface
 * (`WorktreeChatSurface`) renders the draft and nothing reaches the live
 * store or main. Async actions resolve to nothing; the composer's send goes
 * to the setup host.
 */
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { useChatStore } from '@/stores/chatStore';
import type { ChatState } from '@/stores/chat/state';
import type { ChatMessage, ChatTab } from '@/stores/chat/types';
import { createEmptyTab } from '@/stores/chat/tab-utils';

/**
 * Actions the chat surface awaits: their stand-ins resolve, so a caller's
 * `.then` runs.
 */
const ASYNC_ACTION = /^(load|ensure|refresh|request|sync|fetch)/;

/** The draft's scope: never a real project, Bot or chat. */
export const NEW_BOT_DRAFT_PROJECT_ID = 'new-bot-draft';

export interface NewBotDraftSandbox {
  readonly store: UseBoundStore<StoreApi<ChatState>>;
  readonly setMessages: (messages: readonly ChatMessage[]) => void;
}

export function createNewBotDraftSandbox(
  chatId: string,
  onSend: (text: string) => void,
): NewBotDraftSandbox {
  const base = useChatStore.getInitialState();
  const initial: ChatState = { ...base };
  for (const key of Object.keys(base)) {
    const value: unknown = Reflect.get(base, key);
    Reflect.set(
      initial,
      key,
      typeof value === 'function'
        ? ASYNC_ACTION.test(key)
          ? (): Promise<undefined> => Promise.resolve(undefined)
          : (): undefined => undefined
        : value === undefined
          ? undefined
          : structuredClone(value),
    );
  }
  const store = create<ChatState>()(() => initial);
  const key = `${NEW_BOT_DRAFT_PROJECT_ID}/${chatId}`;
  let tab: ChatTab = {
    ...createEmptyTab({ providerTypeHint: 'claude' }),
    id: chatId,
  };
  const publish = (): void =>
    store.setState({
      worktreeChats: { [key]: { tabs: [tab], activeTabId: chatId } },
    });
  const updateTab = (patch: Partial<ChatTab>): void => {
    tab = { ...tab, ...patch };
    publish();
  };
  store.setState({
    selectedWorktree: null,
    worktreeChats: {},
    pendingQuestions: {},
    tabDrafts: {},
    composerTextPresent: {},
    pendingEditorSelections: {},
    getTabDraft: (id) => store.getState().tabDrafts[id],
    saveTabDraft: (id, content) => {
      store.setState((s) => ({ tabDrafts: { ...s.tabDrafts, [id]: content } }));
      return true;
    },
    scheduleTabDraftWrite: () => {},
    clearTabDraft: (id) =>
      store.setState((s) => {
        const tabDrafts = { ...s.tabDrafts };
        delete tabDrafts[id];
        return { tabDrafts };
      }),
    setComposerTextPresent: (id, present) =>
      store.setState((s) => ({
        composerTextPresent: { ...s.composerTextPresent, [id]: present },
      })),
    loadTurnFeedback: async () => {},
    verifyStreamingTabs: async () => {},
    setThinkingLevel: (thinkingLevel) => {
      updateTab({ thinkingLevel });
      return Promise.resolve();
    },
    setModel: (model) => updateTab({ model }),
    setModelAndWait: (model) => {
      updateTab({ model });
      return Promise.resolve(true);
    },
    setTabApprovalMode: (_target, approvalMode) => {
      updateTab({ approvalMode });
      return Promise.resolve();
    },
    setPluginSelections: (pluginSelections) => {
      updateTab({ pluginSelections });
      return pluginSelections;
    },
    togglePlanMode: () => updateTab({ planMode: !tab.planMode }),
    sendMessage: (text) => {
      onSend(text);
      return Promise.resolve();
    },
  });
  publish();
  return {
    store,
    setMessages: (messages): void => updateTab({ messages: [...messages] }),
  };
}
