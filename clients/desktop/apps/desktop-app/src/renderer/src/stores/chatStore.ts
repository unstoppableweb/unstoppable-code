import { useLiveShareQuoteStore } from '@/live-share/live-share-comments';
import { useBotComposerContextStore } from './bots/botComposerContextStore';
import {
  createStore,
  useStore,
  type StoreApi,
  type UseBoundStore,
} from 'zustand';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import {
  useChatSurfaceScope,
  type ChatSurfaceStore,
} from './chat/surface-store';

export type {
  CodexAgentState,
  CodexAgentCallBlock,
} from '@canopy/desktop-shared/types';
import {
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
  type AppliedOrgMemoryTurn,
  type ChatBlock,
  type ChatMessage,
  type ChatTab,
  type PendingPlanExit,
  type PendingQuestion,
  type QueuedChatMessage,
  type WorktreeChatOpenArchiveTranscriptDetail,
  type WorktreeChatState,
} from './chat/types';
export {
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
  type AppliedOrgMemoryTurn,
  type ChatBlock,
  type ChatMessage,
  type ChatTab,
  type PendingPlanExit,
  type PendingQuestion,
  type QueuedChatMessage,
  type WorktreeChatOpenArchiveTranscriptDetail,
  type WorktreeChatState,
};
export { getTextBlocks } from './chat/messages';
export {
  clearResumedChatUsageLimitBanner,
  getOnlyQueuedHookPlaceholderQueueId,
} from './chat/tab-utils';
export { mapWithConcurrency } from './chat/utils';
export { getChatTabAgentResponsePreview } from './chat/unread-previews';
export { findPlanExploreTarget } from './chat/plan-explore-registry';
export { getCodeReviewOrigin } from './chat/code-review-registry';
export {
  resolveDeferredToolsAllowedDefault,
  resolveFallbackDefaultModel,
  resolveLaneForTarget,
  resolveProviderDefaults,
  resolveTabDefaults,
} from './chat/defaults';
export {
  navigateToWorktreeChat,
  type WorktreeChatNavigationTarget,
} from './chat/notifications';
import type { ChatState } from './chat/state';
import { getWorktreeChatContext, updateCapturedChatTab } from './chat/context';
import { localSendOwner } from './chat/local-send-owner';
import { useWorkspaceContextStore } from './workspaceContextStore';
import { takeSentChatDraft } from '@/lib/chatDrafts';
import { serializeEditorValue } from '@canopy/ui-rich/editor/editor-value';
import {
  clearDepartedDrafts,
  departedInput,
  type GuestMessage,
  isHandedOver,
  leavingSendsOf,
  moveGuestDrafts,
  presentOwner,
  rekeyOwnedDrafts,
  rememberReturnedInputs,
  saveUnstoredDrafts,
  shownPrivateDrafts,
  usePendingReturns,
  withoutRefusedRows,
} from './chat/local-refusal';
import { restoreUnsavedChats } from './chat/tab-lifecycle';
import { splitWorktreeKey } from './chat/utils';
import {
  hasStoppedSend,
  isGuestSignIn,
  rekeyStoppedSends,
} from '@/lib/stoppedSendCopies';
import {
  clearLocalSubmissions,
  clearAcceptedQueuedComposerAttachments,
  unansweredSends,
} from './chat/optimistic-presentation';
import { composerRecoveryStore } from './composerRecoveryStore';
import { registerChatStoreApi } from './chat/store-ref';
import { reconcileInterruptedTurnResumeSessions } from './chat/interrupted-turn-resume';
import {
  createFrameBatchedStoreView,
  type FrameBatchedStoreView,
} from './chat/frame-batched-store-view';
import {
  createChatRenderStores,
  type ChatRenderStores,
  type ChatTabRenderEntry,
  type ChatTabStripTab,
  type ReadonlyRenderStore,
} from './chat/render-stores';
import { createModelsSlice } from './chat/slices/models';
import { createTabsSlice } from './chat/slices/tabs';
import { createArchiveSlice } from './chat/slices/archive';
import { createOrderedMessagingSlice } from './chat/slices/messaging';
import { createQueueSlice } from './chat/slices/queue';
import { createEventsSlice } from './chat/slices/events';
import { createQuestionsSlice } from './chat/slices/questions';
import { createPlanSlice } from './chat/slices/plan';
import { createApprovalsSlice } from './chat/slices/approvals';
import { createStaleSessionSlice } from './chat/slices/stale-session';
import { createDiscoverySlice } from './chat/slices/discovery';
import { createUsageSlice } from './chat/slices/usage';
import {
  createAttentionSlice,
  shownPairedPanelChatKey,
} from './chat/slices/attention';
import { createComposerSlice } from './chat/slices/composer';
import { createDeferredToolsSlice } from './chat/slices/deferred-tools';
import { createRevisionedSlice } from './chat/slices/revisioned';
import { createTurnFeedbackSlice } from './chat/slices/turn-feedback';
import { getVisibleWorktreeKey } from './chat/notifications';
import {
  endClaudeTerminalSend,
  syncClaudeTerminalRuntimeStateToChatTab,
} from './chat/terminal-runtime';
import {
  type ClaudeTerminalClientState,
  useClaudeTerminalStore,
} from '@/stores/claudeTerminalStore';
import { useNavigationStore } from './navigationStore';
import { usePanelLayoutStore } from './panelLayoutStore';
import {
  lastAcknowledgedShownPairedChat,
  noteShownPairedChat,
} from './chat/shown-paired-chat';
import {
  isWorktreeSurfaceCovered,
  subscribeWorktreeSurfaceCover,
} from '@/lib/worktreeSurfaceCover';
import { setVisibleContext } from '@/lib/osNotifications';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import { subscribeStandaloneChatArchiveOverlay } from './standaloneChatVisibility';
import { subscribeMainContentCover } from './mainContentCover';

const chatStore = createStore<ChatState>()((...a) => ({
  ...createRevisionedSlice(...a),
  ...createDeferredToolsSlice(...a),
  ...createModelsSlice(...a),
  ...createTabsSlice(...a),
  ...createArchiveSlice(...a),
  ...createOrderedMessagingSlice(...a),
  ...createQueueSlice(...a),
  ...createEventsSlice(...a),
  ...createQuestionsSlice(...a),
  ...createPlanSlice(...a),
  ...createApprovalsSlice(...a),
  ...createStaleSessionSlice(...a),
  ...createDiscoverySlice(...a),
  ...createUsageSlice(...a),
  ...createAttentionSlice(...a),
  ...createComposerSlice(...a),
  ...createTurnFeedbackSlice(...a),
}));

export const chatStoreRenderView: FrameBatchedStoreView<ChatState> =
  createFrameBatchedStoreView(chatStore);

function selectChatState(state: ChatState): ChatState {
  return state;
}

function useChatStoreSelector(): ChatState;
function useChatStoreSelector<U>(selector: (state: ChatState) => U): U;
function useChatStoreSelector<U>(
  selector?: (state: ChatState) => U,
): ChatState | U {
  const select: (state: ChatState) => ChatState | U =
    selector ?? selectChatState;
  const surface = useChatSurfaceScope();
  return useStore(surface?.store ?? chatStoreRenderView, select);
}

export const useChatStore: UseBoundStore<StoreApi<ChatState>> = Object.assign(
  useChatStoreSelector,
  chatStore,
);

registerChatStoreApi(useChatStore);

export function ownSubmittedInputs(
  target: { projectId: string; worktreeId: string; chatId: string },
  owner: number,
  includeBotContext: boolean,
): () => boolean {
  const { chatId, projectId } = target;
  const state = useChatStore.getState();
  const context = getWorktreeChatContext(state, target);
  const tab = context?.activeTab;
  const selections = state.pendingEditorSelections[chatId];
  const quote = useLiveShareQuoteStore.getState().byChat[chatId];
  const chip = includeBotContext
    ? useBotComposerContextStore.getState().contexts[projectId]
    : undefined;
  rememberReturnedInputs(owner, selections ?? []);
  rememberReturnedInputs(owner, tab?.pendingAttachments ?? []);
  if (quote) rememberReturnedInputs(owner, [quote]);
  if (chip) rememberReturnedInputs(owner, [chip]);
  const path = tab?.pendingRevertAttachmentPath;
  if (context && path && tab?.returnedRevert?.path !== path) {
    useChatStore.setState((current) =>
      updateCapturedChatTab(current, context, (live) =>
        live.pendingRevertAttachmentPath === path
          ? { ...live, returnedRevert: { path, owner } }
          : live,
      ),
    );
  }
  return (): boolean => {
    const current = useChatStore.getState();
    const live = getWorktreeChatContext(current, target)?.activeTab;
    return (
      live !== undefined &&
      live.pendingAttachments === tab?.pendingAttachments &&
      live.pendingRevertAttachmentPath === path &&
      current.pendingEditorSelections[chatId] === selections &&
      useLiveShareQuoteStore.getState().byChat[chatId] === quote &&
      (!includeBotContext ||
        useBotComposerContextStore.getState().contexts[projectId] === chip)
    );
  };
}

function unansweredGuestMessages(owner: number): readonly GuestMessage[] {
  const shown = Object.entries(useChatStore.getState().worktreeChats).flatMap(
    ([key, { tabs }]) => {
      const [projectId = '', ...tree] = key.split('/');
      const worktreeId = tree.join('/');
      return tabs.flatMap(({ id: chatId, ...tab }) =>
        unansweredSends(tab, owner).map((message) => ({
          ...message,
          projectId,
          worktreeId,
          chatId,
        })),
      );
    },
  );
  const ids = new Set(shown.map(({ userMessageId }) => userMessageId));
  const { worktreeChats, getTabDraft } = useChatStore.getState();
  return [
    ...shown,
    ...leavingSendsOf(owner).filter((send) => {
      const { projectId, worktreeId, chatId, userMessageId, text } = send;
      const scope = worktreeChats[`${projectId}/${worktreeId}`];
      if (scope && !scope.tabs.some(({ id }) => id === chatId)) return false;
      if (ids.has(userMessageId)) return false;
      const stillThere = [
        getTabDraft(chatId) ?? [],
        ...usePendingReturns
          .getState()
          .entries.filter(
            ({ tabId, draft }) =>
              tabId === chatId &&
              draft.owner === owner &&
              draft.userMessageId === undefined,
          )
          .map(({ draft }) => draft.content),
      ];
      return !(
        send.whileInDraft &&
        stillThere.some(
          (content) =>
            serializeEditorValue(content).text.trim() === text.trim(),
        )
      );
    }),
  ].filter(
    (message) =>
      !hasStoppedSend(message) && !isHandedOver(message.userMessageId),
  );
}

function restoreUnsavedChatsOfAccount(): void {
  const { chatStateSync, selectedWorktree, worktreeChats } =
    useChatStore.getState();
  if (selectedWorktree) restoreUnsavedChats(selectedWorktree);
  for (const key of new Set([
    ...Object.keys(chatStateSync),
    ...Object.keys(worktreeChats),
  ]))
    restoreUnsavedChats(splitWorktreeKey(key));
}

useWorkspaceContextStore.subscribe((current, previous) => {
  if (current.accountEpoch === previous.accountEpoch) {
    const { messageOwner, messageOwnerEnrichedFrom: from } = current;
    if (messageOwner === previous.messageOwner) return;
    if (
      messageOwner !== undefined &&
      from !== undefined &&
      from === (previous.messageOwner ?? previous.displayedOwner)
    ) {
      rekeyOwnedDrafts(from, messageOwner);
      rekeyStoppedSends(from, messageOwner);
    }
    if (messageOwner !== undefined) {
      saveUnstoredDrafts();
      restoreUnsavedChatsOfAccount();
    }
    return;
  }
  const { messageOwner: guest, identityGeneration: generation } = previous;
  const { messageOwner: account } = current;
  if (
    guest !== undefined &&
    account !== undefined &&
    isGuestSignIn(guest, account) &&
    generation !== null &&
    current.identityGeneration === generation + 1
  ) {
    moveGuestDrafts(
      { owner: previous.accountEpoch, account: guest },
      { owner: current.accountEpoch, account },
      unansweredGuestMessages(previous.accountEpoch),
    );
    for (const [tabId, content] of shownPrivateDrafts())
      useChatStore.getState().saveTabDraft(tabId, content);
  }
  clearDepartedDrafts(current.accountEpoch, takeSentChatDraft);
  restoreUnsavedChatsOfAccount();
  const before = useChatStore.getState();
  for (const [key, scope] of Object.entries(before.worktreeChats)) {
    const [projectId, ...tree] = key.split('/');
    if (!projectId || localSendOwner(projectId) === undefined) continue;
    for (const tab of scope.tabs) {
      const index = tab.editingQueuedMessageIndex;
      if (index !== undefined && tab.queuedMessages[index]?.hostQueueEntryId)
        void before.setEditingQueuedMessage(null, {
          projectId,
          worktreeId: tree.join('/'),
          chatId: tab.id,
        });
    }
  }
  const quotes = useLiveShareQuoteStore.getState();
  for (const [id, quote] of Object.entries(quotes.byChat))
    if (departedInput(quote, current.accountEpoch)) quotes.clear(id);
  const chips = useBotComposerContextStore.getState();
  for (const [id, chip] of Object.entries(chips.contexts))
    if (departedInput(chip, current.accountEpoch)) chips.clear(id);
  for (const key of composerRecoveryStore.keys()) {
    const entry = composerRecoveryStore.get(key);
    if (
      entry?.settlement === 'pending' ||
      entry?.submission?.reservedInputs?.localAccountEpoch !== undefined
    )
      composerRecoveryStore.forget(key);
  }
  const droppedRows: QueuedChatMessage[] = [];
  useChatStore.setState((state) => {
    const worktreeChats = { ...state.worktreeChats };
    for (const [key, scope] of Object.entries(worktreeChats)) {
      const local = localSendOwner(key.split('/')[0] ?? '') !== undefined;
      const tabs = scope.tabs.map((tab) => {
        let next = withoutRefusedRows(
          clearLocalSubmissions(tab),
          current.accountEpoch,
        );
        const queue = next.queuedMessages.filter(
          (row) =>
            row.hostQueueEntryId !== undefined ||
            row.dispatchOptions?.localAccountEpoch === undefined ||
            row.dispatchOptions.localAccountEpoch === current.accountEpoch ||
            (isHandedOver(row.dispatchOptions.userMessageId) &&
              presentOwner(row.dispatchOptions.localAccountEpoch) ===
                current.accountEpoch),
        );
        if (local && next.editingQueuedMessageIndex !== undefined) {
          next = {
            ...next,
            editingQueuedMessageIndex: undefined,
            editingQueuedMessageFocusAllowed: undefined,
          };
        }
        if (queue.length !== next.queuedMessages.length) {
          droppedRows.push(
            ...next.queuedMessages.filter((row) => !queue.includes(row)),
          );
          const index = next.editingQueuedMessageIndex;
          const editing =
            index === undefined ? undefined : next.queuedMessages[index];
          next = {
            ...next,
            queuedMessages: queue,
            editingQueuedMessageIndex:
              editing && queue.includes(editing)
                ? queue.indexOf(editing)
                : undefined,
          };
        }
        if (
          next.returnedRevert &&
          presentOwner(next.returnedRevert.owner) !== current.accountEpoch &&
          next.returnedRevert.path === next.pendingRevertAttachmentPath
        )
          next = {
            ...next,
            pendingRevertAttachmentPath: undefined,
            returnedRevert: undefined,
          };
        const files = next.pendingAttachments?.filter((file) =>
          departedInput(file, current.accountEpoch),
        );
        return files?.length
          ? clearAcceptedQueuedComposerAttachments(
              next,
              files,
              files.some(
                (file) =>
                  file.absolutePath === next.pendingRevertAttachmentPath,
              )
                ? next.pendingRevertAttachmentPath
                : undefined,
            )
          : next;
      });
      if (tabs.some((tab, index) => tab !== scope.tabs[index]))
        worktreeChats[key] = { ...scope, tabs };
    }
    const pendingEditorSelections = { ...state.pendingEditorSelections };
    for (const [id, selections] of Object.entries(pendingEditorSelections))
      if (
        selections.some((selection) =>
          departedInput(selection, current.accountEpoch),
        )
      ) {
        const kept = selections.filter(
          (selection) => !departedInput(selection, current.accountEpoch),
        );
        if (kept.length) pendingEditorSelections[id] = kept;
        else delete pendingEditorSelections[id];
      }
    const unsavedQueuedEdits = state.unsavedQueuedEdits.flatMap((edit) => {
      if (edit.localAccountEpoch === undefined) return edit;
      const localAccountEpoch = presentOwner(edit.localAccountEpoch);
      return localAccountEpoch === current.accountEpoch
        ? { ...edit, localAccountEpoch }
        : [];
    });
    return { worktreeChats, pendingEditorSelections, unsavedQueuedEdits };
  });
  for (const { dispatchOptions } of droppedRows)
    if (dispatchOptions?.textKeptByCaller)
      dispatchOptions.onDispatchRejected?.();
});

useChatStore.subscribe((state, previous) => {
  if (state.worktreeChats !== previous.worktreeChats) {
    reconcileInterruptedTurnResumeSessions();
  }
});

export type { ChatTabRenderEntry, ChatTabStripTab };

export const chatRenderStores: ChatRenderStores =
  createChatRenderStores(chatStoreRenderView);

const surfaceRenderStores = new WeakMap<ChatSurfaceStore, ChatRenderStores>();
function useChatRenderStores(): ChatRenderStores {
  const surface = useChatSurfaceScope();
  if (!surface) return chatRenderStores;
  const cached = surfaceRenderStores.get(surface.store);
  if (cached) return cached;
  const stores = createChatRenderStores(surface.store);
  surfaceRenderStores.set(surface.store, stores);
  return stores;
}

export interface ChatRenderTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

const NO_CHAT_TAB_ENTRY: ChatTabRenderEntry = {
  tab: undefined,
  runtime: undefined,
};

function staticRenderStore<T>(value: T): ReadonlyRenderStore<T> {
  return {
    getState: (): T => value,
    getInitialState: (): T => value,
    subscribe: (): (() => void) => (): void => undefined,
  };
}

const NO_CHAT_TAB_STORE = staticRenderStore(NO_CHAT_TAB_ENTRY);
const NO_WORKTREE_CHAT_STORE = staticRenderStore<WorktreeChatState | undefined>(
  undefined,
);
const NO_TAB_STRIP: readonly ChatTabStripTab[] = [];
const NO_TAB_STRIP_STORE = staticRenderStore(NO_TAB_STRIP);

export function useChatTabRenderStore(
  target: ChatRenderTarget | null,
): ReadonlyRenderStore<ChatTabRenderEntry> {
  const renderStores = useChatRenderStores();
  return target
    ? renderStores.chatTab(
        `${target.projectId}/${target.worktreeId}`,
        target.chatId,
      )
    : NO_CHAT_TAB_STORE;
}

export function useChatTabRenderState<U>(
  target: ChatRenderTarget | null,
  selector: (entry: ChatTabRenderEntry) => U,
  equalityFn?: (left: U, right: U) => boolean,
): U {
  return useStoreWithEqualityFn(
    useChatTabRenderStore(target),
    selector,
    equalityFn,
  );
}

export function useActiveChatTabRenderState<U>(
  worktreeKey: string | null,
  selector: (entry: ChatTabRenderEntry) => U,
  equalityFn?: (left: U, right: U) => boolean,
): U {
  const renderStores = useChatRenderStores();
  const activeTabId = useWorktreeChatRenderState(
    worktreeKey,
    (chatState) => chatState?.activeTabId,
  );
  const store =
    worktreeKey !== null && activeTabId !== undefined
      ? renderStores.chatTab(worktreeKey, activeTabId)
      : NO_CHAT_TAB_STORE;
  return useStoreWithEqualityFn(store, selector, equalityFn);
}

export function useWorktreeChatRenderState<U>(
  worktreeKey: string | null,
  selector: (chatState: WorktreeChatState | undefined) => U,
  equalityFn?: (left: U, right: U) => boolean,
): U {
  const renderStores = useChatRenderStores();
  const store =
    worktreeKey === null
      ? NO_WORKTREE_CHAT_STORE
      : renderStores.worktreeChat(worktreeKey);
  return useStoreWithEqualityFn(store, selector, equalityFn);
}

export function useChatTabStrip(
  worktreeKey: string | null,
): readonly ChatTabStripTab[] {
  return useChatTabStripSelector(worktreeKey, (tabs) => tabs);
}

export function useChatTabStripSelector<T>(
  worktreeKey: string | null,
  selector: (tabs: readonly ChatTabStripTab[]) => T,
): T {
  const renderStores = useChatRenderStores();
  const store =
    worktreeKey === null
      ? NO_TAB_STRIP_STORE
      : renderStores.tabStrip(worktreeKey);
  return useStoreWithEqualityFn(store, selector);
}

export function useChatTabStripTabById(
  tabId: string,
): ChatTabStripTab | undefined {
  const renderStores = useChatRenderStores();
  return useStore(renderStores.stripTabById(tabId));
}

function isClaudeTerminalTurnCompletion(
  previous: ClaudeTerminalClientState | undefined,
  current: ClaudeTerminalClientState,
): boolean {
  if (previous?.turnState !== 'running') {
    return false;
  }
  return (
    current.turnState === 'idle' ||
    current.turnState === 'error' ||
    current.turnState === 'exited'
  );
}

function isClaudeTerminalInputReadyTransition(
  previous: ClaudeTerminalClientState | undefined,
  current: ClaudeTerminalClientState,
): boolean {
  return (
    previous !== undefined &&
    previous.readyForInput !== true &&
    current.readyForInput === true &&
    current.turnState === 'idle'
  );
}

function claudeTerminalChatHasMessageToSend(
  snapshot: ClaudeTerminalClientState,
): boolean {
  const key = `${snapshot.projectId}/${snapshot.worktreeId}`;
  const tab = useChatStore
    .getState()
    .worktreeChats[key]?.tabs.find((entry) => entry.id === snapshot.chatId);
  return (
    tab?.queuedMessages.some(
      (message) => message.queuedHookQueueId === undefined,
    ) === true
  );
}

function emitClaudeTerminalTurnResult(
  snapshot: ClaudeTerminalClientState,
): void {
  useChatStore.getState().handleChatEvent({
    projectId: snapshot.projectId,
    worktreeId: snapshot.worktreeId,
    chatId: snapshot.chatId,
    data: {
      type: 'result',
      is_error: snapshot.turnState === 'error',
      result: snapshot.errorMessage ?? 'Claude Code turn completed',
    },
  });
}

let disposeClaudeTerminalChatSync: (() => void) | null = null;

export function initializeClaudeTerminalChatSync(): () => void {
  if (disposeClaudeTerminalChatSync) {
    return disposeClaudeTerminalChatSync;
  }

  for (const snapshot of Object.values(
    useClaudeTerminalStore.getState().byChat,
  )) {
    syncClaudeTerminalRuntimeStateToChatTab(snapshot);
  }

  const unsubscribe = useClaudeTerminalStore.subscribe((state, previous) => {
    for (const [key, snapshot] of Object.entries(state.byChat)) {
      const previousSnapshot = previous.byChat[key];
      if (
        previousSnapshot?.turnState !== snapshot.turnState ||
        previousSnapshot?.terminalId !== snapshot.terminalId ||
        previousSnapshot?.sessionKey !== snapshot.sessionKey ||
        previousSnapshot?.sdkSessionId !== snapshot.sdkSessionId ||
        previousSnapshot?.launchStatus !== snapshot.launchStatus ||
        previousSnapshot?.autoSendPending !== snapshot.autoSendPending ||
        previousSnapshot?.readyForInput !== snapshot.readyForInput ||
        previousSnapshot?.lastLaunchConsumedInitialPrompt !==
          snapshot.lastLaunchConsumedInitialPrompt ||
        previousSnapshot?.errorMessage !== snapshot.errorMessage
      ) {
        syncClaudeTerminalRuntimeStateToChatTab(snapshot);
      }
      if (isClaudeTerminalTurnCompletion(previousSnapshot, snapshot)) {
        emitClaudeTerminalTurnResult(snapshot);
      } else if (
        isClaudeTerminalInputReadyTransition(previousSnapshot, snapshot)
      ) {
        if (claudeTerminalChatHasMessageToSend(snapshot))
          emitClaudeTerminalTurnResult(snapshot);
        else if (snapshot.lastLaunchConsumedInitialPrompt !== true)
          endClaudeTerminalSend(snapshot, 'idle');
      }
    }
  });

  disposeClaudeTerminalChatSync = (): void => {
    unsubscribe();
    disposeClaudeTerminalChatSync = null;
  };

  return disposeClaudeTerminalChatSync;
}

function computeVisibleContext(state: ChatState): {
  worktreeKey: string | null;
  chatId: string | null;
} {
  const worktreeKeyValue = getVisibleWorktreeKey(activeChatSelection(state));
  if (!worktreeKeyValue) {
    return { worktreeKey: null, chatId: null };
  }
  const activeTabId = state.worktreeChats[worktreeKeyValue]?.activeTabId ?? '';
  return {
    worktreeKey: worktreeKeyValue,
    chatId: activeTabId || null,
  };
}

let disposeVisibleContextSync: (() => void) | null = null;

export function acknowledgeWorktreeChatPageEntry(
  previousPage: string,
  page: string,
): void {
  if (page !== 'main' || previousPage === 'main') return;
  useChatStore.getState().acknowledgeSelectedWorktreeAttention();
}

export function initializeVisibleContextSync(): () => void {
  if (disposeVisibleContextSync) {
    return disposeVisibleContextSync;
  }

  const initialVisibleContext = computeVisibleContext(useChatStore.getState());
  setVisibleContext(
    initialVisibleContext.worktreeKey,
    initialVisibleContext.chatId,
  );

  let lastVisibleWorktreeKey: string | null = initialVisibleContext.worktreeKey;
  let lastVisibleChatId: string | null = initialVisibleContext.chatId;

  const unsubscribeChatStore = useChatStore.subscribe((state) => {
    const next = computeVisibleContext(state);
    if (
      next.worktreeKey !== lastVisibleWorktreeKey ||
      next.chatId !== lastVisibleChatId
    ) {
      lastVisibleWorktreeKey = next.worktreeKey;
      lastVisibleChatId = next.chatId;
      setVisibleContext(next.worktreeKey, next.chatId);
    }
  });

  const unsubscribeNavigationStore = useNavigationStore.subscribe(
    (state, prev) => {
      if (
        state.activePage !== prev.activePage ||
        state.settingsOpen !== prev.settingsOpen
      ) {
        const next = computeVisibleContext(useChatStore.getState());
        lastVisibleWorktreeKey = next.worktreeKey;
        lastVisibleChatId = next.chatId;
        setVisibleContext(next.worktreeKey, next.chatId);
      }
      if (prev.settingsOpen && !state.settingsOpen)
        useChatStore.getState().acknowledgeSelectedWorktreeAttention();
    },
  );

  const unsubscribeStandaloneChatArchiveOverlay =
    subscribeStandaloneChatArchiveOverlay(() => {
      const next = computeVisibleContext(useChatStore.getState());
      if (
        next.worktreeKey !== lastVisibleWorktreeKey ||
        next.chatId !== lastVisibleChatId
      ) {
        lastVisibleWorktreeKey = next.worktreeKey;
        lastVisibleChatId = next.chatId;
        setVisibleContext(next.worktreeKey, next.chatId);
      }
    });

  const unsubscribeMainContentCover = subscribeMainContentCover(() => {
    const next = computeVisibleContext(useChatStore.getState());
    if (
      next.worktreeKey !== lastVisibleWorktreeKey ||
      next.chatId !== lastVisibleChatId
    ) {
      lastVisibleWorktreeKey = next.worktreeKey;
      lastVisibleChatId = next.chatId;
      setVisibleContext(next.worktreeKey, next.chatId);
    }
  });

  const unsubscribeShownPairedPanel = usePanelLayoutStore.subscribe(() => {
    const state = useChatStore.getState();
    const next = shownPairedPanelChatKey(state);
    if (next === lastAcknowledgedShownPairedChat()) return;
    if (next === null) noteShownPairedChat(null);
    else state.acknowledgeShownPairedChat();
  });

  let surfaceCovered = isWorktreeSurfaceCovered();
  const unsubscribeSurfaceCover = subscribeWorktreeSurfaceCover(() => {
    const wasCovered = surfaceCovered;
    surfaceCovered = isWorktreeSurfaceCovered();
    if (!wasCovered || surfaceCovered) return;
    setTimeout(() => {
      useChatStore.getState().acknowledgeSelectedWorktreeAttention();
    }, 0);
  });

  disposeVisibleContextSync = (): void => {
    unsubscribeSurfaceCover();
    unsubscribeShownPairedPanel();
    unsubscribeChatStore();
    unsubscribeMainContentCover();
    unsubscribeNavigationStore();
    unsubscribeStandaloneChatArchiveOverlay();
    disposeVisibleContextSync = null;
  };

  return disposeVisibleContextSync;
}
