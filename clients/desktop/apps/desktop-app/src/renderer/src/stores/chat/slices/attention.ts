import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { useNavigationStore } from '../../navigationStore';
import { isMainContentCoveredByAppAdvisorDock } from '../../appAdvisorDockCover';
import { getCurrentChatPanelVisible } from '@/lib/worktree-layout-prefs';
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
import { scheduleIdleChatUnload } from '../hydration';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatAttentionSlice } from '../state';
import {
  dropPendingUnread,
  isScopeRevisionedLive,
  persistUnreadWhenScopeLive,
} from './revisioned';
import { CHAT_READ_STATE_FAILED_TITLE } from '../revisioned-copy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { dispatchPairedReadState } from '../paired-computer';
import { mintFenceTokenFor } from '../paired-computer/dispatch-fence';
import type { PairedReadStateCommandType } from '../paired-computer/translate';
import type { ChatTab } from '../types';

/** The user's own read, unread or card dismissal: a refusal says so. */
const READ_STATE_FAILURE_OPTIONS = {
  failureNotice: { title: CHAT_READ_STATE_FAILED_TITLE, scope: 'worktree' },
} as const;

const READ_AND_ATTENTION: readonly PairedReadStateCommandType[] = [
  'chat.mark_read',
  'chat.dismiss_attention',
];

/** A landed attention marker stays: its chat is acknowledged read only. */
function acknowledgementsFor(
  key: string,
  chatId: string,
): readonly PairedReadStateCommandType[] {
  return preservesLandedAttention(key, chatId)
    ? ['chat.mark_read']
    : READ_AND_ATTENTION;
}

/**
 * Whether this window shows a chat's transcript as its computer committed
 * it: loaded, and not left behind by pushes that omitted its rows.
 */
function showsCommittedTranscript(tab: ChatTab): boolean {
  return tab.transcriptLoaded !== false && tab.transcriptStale !== true;
}

type ChatStoreAccess = {
  readonly get: () => ChatState;
  readonly set: (update: (state: ChatState) => Partial<ChatState>) => void;
};

/** Records, or with `only` set forgets, a paired chat's acknowledged pair. */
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

/** A revision from the other computer: a whole number, never negative. */
function isWholeRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Acknowledges the paired computer's chat this window shows (CAN-7866),
 * naming the marker and committed transcript revisions it shows, so that
 * computer clears nothing raised or written since. Only a transcript shown
 * as committed is acknowledged. The same pair goes once: it is kept while
 * out, and after an answer, applied or stale (a stale one's raise arrives
 * as a push with a new pair). One dropped, refused or failed is forgotten,
 * so the next view sends it again. The one path a paired acknowledgement
 * takes.
 */
function acknowledgeOnPairedComputer(
  store: ChatStoreAccess,
  scope: { readonly projectId: string; readonly worktreeId: string },
  tab: ChatTab,
  types: readonly PairedReadStateCommandType[],
): void {
  if (!showsCommittedTranscript(tab)) return;
  const attentionVersion = tab.markerRevision ?? 0;
  const transcriptRevision = tab.transcript?.transcriptRevision ?? 0;
  // Both come from the other computer: anything else acknowledges nothing.
  if (
    !isWholeRevision(attentionVersion) ||
    !isWholeRevision(transcriptRevision)
  )
    return;
  const pair = `${attentionVersion}:${transcriptRevision}`;
  const key = worktreeKey(scope);
  const held = store
    .get()
    .worktreeChats[key]?.tabs.find((entry) => entry.id === tab.id);
  if (held === undefined || held.pairedReadAcknowledged === pair) return;
  const fence = mintFenceTokenFor(scope.projectId);
  if (fence === undefined) return;
  recordPairedAcknowledgement(store, key, tab.id, pair);
  const forget = (): void =>
    recordPairedAcknowledgement(store, key, tab.id, undefined, pair);
  void Promise.all(
    types.map((type) =>
      dispatchPairedReadState(fence, {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: tab.id,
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

/**
 * The task on screen, a paired computer's included (CAN-8042), while its
 * chat panel is in view: no archive or shared-container page covers it.
 */
function shownChatSelection(
  state: ChatState,
): ReturnType<typeof activeChatSelection> {
  const selected = activeChatSelection(state);
  const navigation = useNavigationStore.getState();
  if (
    !selected ||
    navigation.activePage !== 'main' ||
    navigation.settingsOpen ||
    !getCurrentChatPanelVisible() ||
    isMainContentCoveredByAppAdvisorDock() ||
    isWorktreeSurfaceCovered()
  ) {
    return null;
  }
  return selected;
}

/**
 * The paired chat this window's panels show, as `<task>/<chat>`: the task in
 * view is a paired computer's, and its active chat is focused in the task's
 * panel layout. Null otherwise. Each time it changes to a chat, that chat is
 * acknowledged (`acknowledgeShownPairedChat`): on a first open the panels
 * are laid out after the chat loads, and a maximized or collapsed group can
 * hide the chat and show it again. A transcript commit doesn't change it.
 */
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
        // Hydrated worktrees carry authoritative live tab state.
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
      // What this window saw of it, before it clears.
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
    // A paired chat in view is acknowledged there whether or not it is
    // marked here, which an earlier view may already have cleared.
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
    // A minimized or hidden window shows nothing: its next view sends it.
    if (document.visibilityState !== 'visible') return;
    const selected = shownChatSelection(get());
    if (!selected || !isPairedComputerId(selected.projectId)) return;
    const key = worktreeKey(selected);
    const chats = get().worktreeChats[key];
    const tab = chats?.tabs.find((entry) => entry.id === chats.activeTabId);
    if (!tab || get().hiddenChatTabIds.has(tab.id)) return;
    // A tab selection names its chat: only that chat, shown here, is read,
    // never another one this window happens to show.
    if (
      target !== undefined &&
      (worktreeKey(target) !== key || target.chatId !== tab.id)
    )
      return;
    if (hasPendingAttentionLanding(key)) return;
    // Only a chat its panel shows: a maximized group, or a collapsed one,
    // can hide it while it stays the task's active chat.
    const layout = usePanelLayoutStore.getState().layouts[key];
    if (!layout || !layoutFocusedChatIds(layout.viewModel).includes(tab.id))
      return;
    noteShownPairedChat(`${key}/${tab.id}`);
    acknowledgeOnPairedComputer(
      { get, set },
      selected,
      tab,
      acknowledgementsFor(key, tab.id),
    );
  },

  dismissOverviewChatCard: (projectId, worktreeId, tabId): void => {
    const key = `${projectId}/${worktreeId}`;
    clearRecordedUnreadChatAgentResponsePreview(projectId, worktreeId, tabId);
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      const tab = wc.tabs.find((t) => t.id === tabId);
      if (!tab) return state;
      const now = Date.now();
      const tabs = wc.tabs.map((t) =>
        t.id === tabId ? { ...t, unread: false, attentionDismissedAt: now } : t,
      );
      const updated = { ...wc, tabs };
      const worktreeStillNeedsAttention = tabsStillNeedAttention(updated.tabs);
      let nextUnread = state.unreadWorktreeKeys;
      if (!worktreeStillNeedsAttention && nextUnread.has(key)) {
        nextUnread = new Set(Array.from(nextUnread).filter((k) => k !== key));
      }

      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
        unreadWorktreeKeys: nextUnread,
      };
    });
    // A paired chat's card clears here only (CAN-8362).
    if (
      !isPairedComputerId(projectId) &&
      isScopeRevisionedLive(get(), projectId, worktreeId)
    ) {
      void Promise.all([
        get().dispatchChatCommand(
          { projectId, worktreeId },
          { type: 'chat.mark_read', chatId: tabId },
          READ_STATE_FAILURE_OPTIONS,
        ),
        get().dispatchChatCommand(
          { projectId, worktreeId },
          { type: 'chat.dismiss_attention', chatId: tabId },
          READ_STATE_FAILURE_OPTIONS,
        ),
      ]);
    }
    scheduleIdleChatUnload();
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
    // A paired chat's own mark clears here only (CAN-8362).
    if (
      acknowledgedChatIds.length > 0 &&
      !isPairedComputerId(projectId) &&
      isScopeRevisionedLive(get(), projectId, worktreeId)
    ) {
      const scope = { projectId, worktreeId };
      // Reads from focus or selection are background; the user's own mark
      // says so when it is refused.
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
      // A mark queued during a refresh must not re-unread the chat later.
      dropPendingUnread(projectId, worktreeId, chatId);
      get().markTargetRead(projectId, worktreeId, {
        tabId: chatId,
        manual: true,
      });
      return;
    }
    // The viewed chat stays unread: no read path runs on this action, so
    // only a later re-acknowledgement (leaving and returning) clears it.
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      const tabs = wc.tabs.map((t) =>
        t.id === chatId
          ? {
              ...t,
              unread: true,
              unreadMarkedManually: true,
              // The user's mark, not a question, now owns the unread, so
              // answering an earlier question must not clear it.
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
    if (isScopeRevisionedLive(get(), projectId, worktreeId)) {
      void persistUnreadWhenScopeLive(projectId, worktreeId, chatId, {
        manual: true,
      });
    }
  },
});
