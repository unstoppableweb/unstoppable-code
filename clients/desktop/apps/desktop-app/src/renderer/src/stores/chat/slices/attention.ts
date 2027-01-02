import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { useNavigationStore } from '../../navigationStore';
import { isMainContentCovered } from '../../mainContentCover';
import { isWorktreeSurfaceCovered } from '@/lib/worktreeSurfaceCover';
import { layoutFocusedChatIds } from '@/lib/chat-interest/layout-focused-chats';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import { noteShownPairedChat } from '../shown-paired-chat';
import { worktreeKey } from '../utils';
import { activeChatSelection } from '../active-chat-selection';
import {
  hasPendingAttentionLanding,
  preservesLandedAttention,
} from '../attention-landing-intent';
import {
  tabNeedsVisibleAcknowledgement,
  tabsStillNeedAttention,
} from '../notifications';
import { clearRecordedUnreadChatAgentResponsePreview } from '../unread-previews';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatAttentionSlice } from '../state';
import {
  dropPendingUnread,
  isScopeRevisionedLive,
  persistUnreadWhenScopeLive,
  refreshChatScopeRevisioned,
} from './revisioned';
import {
  CHAT_READ_STATE_FAILED_TITLE,
  CHAT_STATE_COMMAND_FAILED_NOTICE,
} from '../revisioned-copy';
import { withCommandFailedNotice } from '../chat-state-notices';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  dispatchPairedMarkUnread,
  dispatchPairedReadState,
  pairedComputerChatBackend,
} from '../paired-computer';
import { mintFenceTokenFor } from '../paired-computer/dispatch-fence';
import { chatScopeKey } from '../revisioned-sync';
import {
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
} from '../paired-computer/connection-store';
import type { PairedFenceToken } from '../paired-computer/account-generation';
import {
  isPairedCallTimeout,
  rereadPairedChat,
  showUnconfirmedPairedChange,
} from '../paired-call-timeout';
import { pendingPairedUnread } from '../paired-unread-holds';
import type { PairedReadStateCommandType } from '../paired-computer/translate';
import type { ChatTab } from '../types';

const READ_STATE_FAILURE_OPTIONS = {
  failureNotice: { title: CHAT_READ_STATE_FAILED_TITLE, scope: 'worktree' },
} as const;

const READ_AND_ATTENTION: readonly PairedReadStateCommandType[] = [
  'chat.mark_read',
  'chat.dismiss_attention',
];

function acknowledgementsFor(
  key: string,
  chatId: string,
): readonly PairedReadStateCommandType[] {
  return preservesLandedAttention(key, chatId)
    ? ['chat.mark_read']
    : READ_AND_ATTENTION;
}

function showsCommittedTranscript(tab: ChatTab): boolean {
  return tab.transcriptLoaded !== false && tab.transcriptStale !== true;
}

type ChatStoreAccess = {
  readonly get: () => ChatState;
  readonly set: (update: (state: ChatState) => Partial<ChatState>) => void;
};

function recordPairedAcknowledgement(
  store: ChatStoreAccess,
  key: string,
  chatId: string,
  pair: string | undefined,
  only?: string,
): void {
  store.set((state) => {
    const chats = state.worktreeChats[key];
    const tab = chats?.tabs.find((entry) => entry.id === chatId);
    if (!chats || !tab) return {};
    if (only !== undefined && tab.pairedReadAcknowledged !== only) return {};
    const tabs = chats.tabs.map((entry) => {
      if (entry.id !== chatId) return entry;
      const next = { ...entry };
      if (pair === undefined) delete next.pairedReadAcknowledged;
      else next.pairedReadAcknowledged = pair;
      return next;
    });
    return {
      worktreeChats: { ...state.worktreeChats, [key]: { ...chats, tabs } },
    };
  });
}

function isWholeRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sendPairedAcknowledgement(
  store: ChatStoreAccess,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  types: readonly PairedReadStateCommandType[],
  fence: PairedFenceToken,
  attentionVersion: number,
  transcriptRevision: number,
): void {
  if (
    !isWholeRevision(attentionVersion) ||
    !isWholeRevision(transcriptRevision)
  )
    return;
  const pair = `${attentionVersion}:${transcriptRevision}:${types.join(',')}`;
  const key = worktreeKey(scope);
  const held = store
    .get()
    .worktreeChats[key]?.tabs.find((entry) => entry.id === chatId);
  if (held === undefined || held.pairedReadAcknowledged === pair) return;
  recordPairedAcknowledgement(store, key, chatId, pair);
  const forget = (): void =>
    recordPairedAcknowledgement(store, key, chatId, undefined, pair);
  void Promise.all(
    types.map((type) =>
      dispatchPairedReadState(fence, {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId,
        type,
        attentionVersion,
        transcriptRevision,
      }),
    ),
  ).then(
    (outcomes) => {
      if (
        outcomes.some(
          (outcome) => outcome !== 'applied' && outcome !== 'conflict',
        )
      )
        forget();
    },
    (error: unknown) => {
      forget();
      reportClientAppError(error, { source: 'chat_attention.paired_read' });
    },
  );
}

function acknowledgePairedChatRead(
  store: ChatStoreAccess,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  types: readonly PairedReadStateCommandType[],
  mode: 'implicit' | 'explicit',
): void {
  const tab = store
    .get()
    .worktreeChats[worktreeKey(scope)]?.tabs.find(
      (entry) => entry.id === chatId,
    );
  if (tab === undefined) return;
  const committed = showsCommittedTranscript(tab);
  if (!committed && mode === 'implicit') return;
  const fence = mintFenceTokenFor(scope.projectId);
  if (fence === undefined) return;
  const attentionVersion = tab.markerRevision ?? 0;
  if (committed) {
    sendPairedAcknowledgement(
      store,
      scope,
      chatId,
      types,
      fence,
      attentionVersion,
      tab.transcript?.transcriptRevision ?? 0,
    );
    return;
  }
  void pairedComputerChatBackend()
    .chat.getTranscriptPage({ ...scope, chatId, view: 'turns' })
    .then(
      (page) =>
        sendPairedAcknowledgement(
          store,
          scope,
          chatId,
          types,
          fence,
          attentionVersion,
          page.transcriptRevision,
        ),
      (error: unknown) =>
        reportClientAppError(error, { source: 'chat_attention.paired_read' }),
    );
}

function pairedConnection(
  projectId: string,
): ReturnType<typeof pairedComputerConnectionForProject> {
  return pairedComputerConnectionForProject(
    usePairedComputerConnectionStore.getState(),
    projectId,
  );
}

export function awaitsPairedUnreadCommit(
  state: Pick<ChatState, 'chatStateSync'>,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
): boolean {
  const key = `${worktreeKey(scope)}/${chatId}`;
  const pending = pendingPairedUnread.get(key);
  if (pending === undefined) return false;
  const sync =
    state.chatStateSync[chatScopeKey(scope.projectId, scope.worktreeId)];
  const installed = sync?.revision ?? 0;
  const waiting =
    pending.resyncing === true
      ? sync?.phase !== 'live'
      : pending.commit === undefined || installed < pending.commit;
  if (waiting && pairedConnection(scope.projectId) !== undefined) return true;
  pendingPairedUnread.delete(key);
  return false;
}

function markUnreadOnPairedComputer(
  store: ChatStoreAccess,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
): void {
  const refused = (): void => {
    store.set((state) =>
      withCommandFailedNotice(state.chatStateNotices, worktreeKey(scope), {
        kind: 'command_failed',
        message: CHAT_STATE_COMMAND_FAILED_NOTICE,
        title: CHAT_READ_STATE_FAILED_TITLE,
      }),
    );
    refreshChatScopeRevisioned(scope.projectId, scope.worktreeId);
  };
  const fence = mintFenceTokenFor(scope.projectId);
  if (
    fence === undefined ||
    pairedConnection(scope.projectId)?.state.status !== 'connected'
  ) {
    refused();
    return;
  }
  const key = `${worktreeKey(scope)}/${chatId}`;
  const { projectId } = scope;
  pendingPairedUnread.set(key, { projectId });
  void dispatchPairedMarkUnread(fence, { ...scope, chatId }).then(
    ({ outcome, revision }) => {
      if (outcome !== 'applied') {
        pendingPairedUnread.delete(key);
        if (fence.isCurrent()) refused();
      } else if (pendingPairedUnread.has(key))
        pendingPairedUnread.set(key, { projectId, commit: revision });
    },
    (error: unknown) => {
      reportClientAppError(error, { source: 'chat_attention.paired_unread' });
      if (!pendingPairedUnread.has(key)) return;
      pendingPairedUnread.set(key, { projectId, lost: true });
      const reread = isPairedCallTimeout(error)
        ? showUnconfirmedPairedChange
        : rereadPairedChat;
      void reread(fence, { ...scope, chatId }).then((outcome) => {
        if (!pendingPairedUnread.has(key)) return;
        if (outcome === 'reading')
          pendingPairedUnread.set(key, { projectId, resyncing: true });
        else if (outcome === 'gone') pendingPairedUnread.delete(key);
        else
          pendingPairedUnread.set(key, {
            projectId,
            lost: true,
            awaitsAccount: { worktreeId: scope.worktreeId },
          });
      });
    },
  );
}

function shownChatSelection(
  state: ChatState,
): ReturnType<typeof activeChatSelection> {
  const selected = activeChatSelection(state);
  const navigation = useNavigationStore.getState();
  if (
    !selected ||
    navigation.activePage !== 'main' ||
    navigation.settingsOpen ||
    isMainContentCovered() ||
    isWorktreeSurfaceCovered()
  ) {
    return null;
  }
  return selected;
}

export function shownPairedPanelChatKey(state: ChatState): string | null {
  const selected = activeChatSelection(state);
  if (!selected || !isPairedComputerId(selected.projectId)) return null;
  const key = worktreeKey(selected);
  const chatId = state.worktreeChats[key]?.activeTabId;
  const layout = usePanelLayoutStore.getState().layouts[key];
  if (!chatId || !layout) return null;
  return layoutFocusedChatIds(layout.viewModel).includes(chatId)
    ? `${key}/${chatId}`
    : null;
}

export const createAttentionSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatAttentionSlice
> = (set, get) => ({
  unreadWorktreeKeys: new Set<string>(),
  persistedWorktreeBadges: {},

  seedPersistedWorktreeBadges: (byKey): void => {
    set((state) => {
      let nextBadges: ChatState['persistedWorktreeBadges'] | null = null;
      let nextUnread: Set<string> | null = null;
      for (const [key, summary] of Object.entries(byKey)) {
        if (state.worktreeChats[key] !== undefined) {
          continue;
        }
        if (!nextBadges) {
          nextBadges = { ...state.persistedWorktreeBadges };
        }
        nextBadges[key] = summary;
        if (
          summary.unreadChats.length > 0 &&
          !(nextUnread ?? state.unreadWorktreeKeys).has(key)
        ) {
          nextUnread = nextUnread ?? new Set(state.unreadWorktreeKeys);
          nextUnread.add(key);
        }
      }
      if (!nextBadges && !nextUnread) {
        return state;
      }
      return {
        ...(nextBadges ? { persistedWorktreeBadges: nextBadges } : {}),
        ...(nextUnread ? { unreadWorktreeKeys: nextUnread } : {}),
      };
    });
  },

  acknowledgeSelectedWorktreeAttention: (): void => {
    const selected = shownChatSelection(get());
    if (!selected) return;

    const key = worktreeKey(selected);
    if (hasPendingAttentionLanding(key)) return;
    let acknowledgedTab: ChatTab | undefined;

    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;

      const activeTab = wc.tabs.find((tab) => tab.id === wc.activeTabId);
      const activeTabVisible =
        activeTab !== undefined && !state.hiddenChatTabIds.has(activeTab.id);
      const needsTabClear =
        activeTabVisible && tabNeedsVisibleAcknowledgement(activeTab);
      if (needsTabClear) acknowledgedTab = activeTab;

      const dismissedAt = Date.now();
      const tabs = needsTabClear
        ? wc.tabs.map((tab) =>
            tab.id === wc.activeTabId
              ? {
                  ...tab,
                  unread: false,
                  ...(preservesLandedAttention(key, tab.id)
                    ? {}
                    : { attentionDismissedAt: dismissedAt }),
                }
              : tab,
          )
        : wc.tabs;
      const updated = needsTabClear ? { ...wc, tabs } : wc;

      const stillNeedsAttention = tabsStillNeedAttention(updated.tabs);
      const nextUnread =
        !stillNeedsAttention && state.unreadWorktreeKeys.has(key)
          ? new Set(
              Array.from(state.unreadWorktreeKeys).filter(
                (entry) => entry !== key,
              ),
            )
          : state.unreadWorktreeKeys;

      if (!needsTabClear && nextUnread === state.unreadWorktreeKeys) {
        return state;
      }

      return {
        ...(needsTabClear
          ? { worktreeChats: { ...state.worktreeChats, [key]: updated } }
          : {}),
        unreadWorktreeKeys: nextUnread,
      };
    });
    const acknowledgedChatId = acknowledgedTab?.id;
    if (acknowledgedChatId) {
      clearRecordedUnreadChatAgentResponsePreview(
        selected.projectId,
        selected.worktreeId,
        acknowledgedChatId,
      );
    }
    if (isPairedComputerId(selected.projectId)) {
      get().acknowledgeShownPairedChat();
    } else if (
      acknowledgedChatId &&
      isScopeRevisionedLive(get(), selected.projectId, selected.worktreeId)
    ) {
      void Promise.all([
        get().dispatchChatCommand(selected, {
          type: 'chat.mark_read',
          chatId: acknowledgedChatId,
        }),
        ...(preservesLandedAttention(key, acknowledgedChatId)
          ? []
          : [
              get().dispatchChatCommand(selected, {
                type: 'chat.dismiss_attention',
                chatId: acknowledgedChatId,
              }),
            ]),
      ]);
    }
  },

  acknowledgeShownPairedChat: (target): void => {
    if (document.visibilityState !== 'visible') return;
    const selected = shownChatSelection(get());
    if (!selected || !isPairedComputerId(selected.projectId)) return;
    const key = worktreeKey(selected);
    const chats = get().worktreeChats[key];
    const tab = chats?.tabs.find((entry) => entry.id === chats.activeTabId);
    if (!tab || get().hiddenChatTabIds.has(tab.id)) return;
    if (
      target !== undefined &&
      (worktreeKey(target) !== key || target.chatId !== tab.id)
    )
      return;
    if (hasPendingAttentionLanding(key)) return;
    const layout = usePanelLayoutStore.getState().layouts[key];
    if (!layout || !layoutFocusedChatIds(layout.viewModel).includes(tab.id))
      return;
    noteShownPairedChat(`${key}/${tab.id}`);
    acknowledgePairedChatRead(
      { get, set },
      selected,
      tab.id,
      acknowledgementsFor(key, tab.id),
      'implicit',
    );
  },

  markTargetRead: (projectId, worktreeId, options): void => {
    const key = `${projectId}/${worktreeId}`;
    const allTabs = options?.allTabs === true;
    const specificTabId = options?.tabId;
    if (!allTabs && !specificTabId) return;
    const existing = get().worktreeChats[key];
    const acknowledgedChatIds = (existing?.tabs ?? [])
      .filter((tab) => allTabs || tab.id === specificTabId)
      .filter(
        (tab) => tab.unread === true || tab.attentionDismissedAt === undefined,
      )
      .map((tab) => tab.id);
    if (allTabs) {
      for (const tab of existing?.tabs ?? []) {
        clearRecordedUnreadChatAgentResponsePreview(
          projectId,
          worktreeId,
          tab.id,
        );
      }
    } else if (specificTabId) {
      clearRecordedUnreadChatAgentResponsePreview(
        projectId,
        worktreeId,
        specificTabId,
      );
    }
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;

      const now = Date.now();
      let tabsChanged = false;
      const tabs = wc.tabs.map((t) => {
        const shouldClear = allTabs || t.id === specificTabId;
        if (!shouldClear) return t;
        const alreadyCleared =
          t.unread !== true && t.attentionDismissedAt !== undefined;
        if (alreadyCleared) return t;
        tabsChanged = true;
        return {
          ...t,
          unread: false,
          unreadMarkedManually: undefined,
          attentionDismissedAt: now,
        };
      });

      const stillNeedsAttention = tabsStillNeedAttention(tabs);
      let nextUnread = state.unreadWorktreeKeys;
      if (!stillNeedsAttention && nextUnread.has(key)) {
        nextUnread = new Set(Array.from(nextUnread).filter((k) => k !== key));
      }

      if (!tabsChanged && nextUnread === state.unreadWorktreeKeys) {
        return state;
      }

      const updated = tabsChanged ? { ...wc, tabs } : wc;
      return {
        ...(tabsChanged
          ? { worktreeChats: { ...state.worktreeChats, [key]: updated } }
          : {}),
        ...(nextUnread !== state.unreadWorktreeKeys
          ? { unreadWorktreeKeys: nextUnread }
          : {}),
      };
    });
    if (isPairedComputerId(projectId)) {
      for (const chatId of acknowledgedChatIds)
        acknowledgePairedChatRead(
          { get, set },
          { projectId, worktreeId },
          chatId,
          READ_AND_ATTENTION,
          options?.manual === true ? 'explicit' : 'implicit',
        );
    } else if (
      acknowledgedChatIds.length > 0 &&
      isScopeRevisionedLive(get(), projectId, worktreeId)
    ) {
      const scope = { projectId, worktreeId };
      const readOptions =
        options?.manual === true ? READ_STATE_FAILURE_OPTIONS : undefined;
      void Promise.all(
        acknowledgedChatIds.flatMap((chatId) => [
          get().dispatchChatCommand(
            scope,
            { type: 'chat.mark_read', chatId },
            readOptions,
          ),
          get().dispatchChatCommand(
            scope,
            { type: 'chat.dismiss_attention', chatId },
            readOptions,
          ),
        ]),
      );
    }
  },

  setChatUnread: (projectId, worktreeId, chatId, unread): void => {
    const key = worktreeKey({ projectId, worktreeId });
    const tab = get().worktreeChats[key]?.tabs.find((t) => t.id === chatId);
    if (!tab || (tab.unread === true) === unread) return;
    if (!unread) {
      dropPendingUnread(projectId, worktreeId, chatId);
      get().markTargetRead(projectId, worktreeId, {
        tabId: chatId,
        manual: true,
      });
      return;
    }
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      const tabs = wc.tabs.map((t) =>
        t.id === chatId
          ? {
              ...t,
              unread: true,
              unreadMarkedManually: true,
              unreadRaisedByQuestion: undefined,
              attentionDismissedAt: undefined,
            }
          : t,
      );
      return {
        worktreeChats: { ...state.worktreeChats, [key]: { ...wc, tabs } },
        ...(state.unreadWorktreeKeys.has(key)
          ? {}
          : {
              unreadWorktreeKeys: new Set(state.unreadWorktreeKeys).add(key),
            }),
      };
    });
    if (isPairedComputerId(projectId)) {
      markUnreadOnPairedComputer(
        { get, set },
        { projectId, worktreeId },
        chatId,
      );
    } else if (isScopeRevisionedLive(get(), projectId, worktreeId)) {
      void persistUnreadWhenScopeLive(projectId, worktreeId, chatId, {
        manual: true,
      });
    }
  },
});
