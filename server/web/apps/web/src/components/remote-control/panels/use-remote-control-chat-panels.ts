'use client';

/**
 * Chat ⇄ panel sync bridge for Remote Control.
 *
 * Keeps the chat group's panels in step with the worktree's chat list so the
 * panel tab strip renders the chats themselves — the desktop model. This is the
 * portal's much smaller counterpart to the desktop's `chat-panel-sync.ts`: the
 * portal has no auxiliary windows, browser hosts, terminals, or file tabs bound
 * to chatStore, so the bridge only has to reconcile chat panels.
 *
 * Reconciliation is one-directional (chat list → panels) and idempotent:
 *  - a chat with no panel gets one, titled with the chat's title
 *  - a panel whose chat disappeared is closed
 *  - a title change is pushed to the bound panel
 *  - the active chat's panel is selected without stealing the active group
 *
 * It deliberately does NOT create panels while the chat list is still empty
 * (a cold hydrate), which would otherwise close the seeded panel and leave the
 * group empty for a frame.
 */
import { useCallback, useEffect, useRef } from 'react';
import {
  getPanelLayoutViewModel,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import {
  REMOTE_CONTROL_CHAT_GROUP_ID,
  remoteControlChatIdFromInstance,
  remoteControlChatPanelId,
} from './chat-panel-binding';
import type { ChatSelectionChangeHandler } from '../chat-selection-change';
import { revealRemoteControlPanelLocation } from './remote-control-panel-activation';

export interface RemoteControlChatPanelSummary {
  readonly chatId: string;
  readonly title: string;
}

export interface UseRemoteControlChatPanelsInput {
  /** Layout-store key for the active worktree scope. */
  readonly worktreeKey: string;
  /** Ordered chats to mirror into the chat group. */
  readonly chats: readonly RemoteControlChatPanelSummary[];
  /** Chat the transcript is rendering, selected in the strip. */
  readonly activeChatId: string | undefined;
  /**
   * A chat the user explicitly asked to open from outside the worktree. While
   * it is the active chat and its panel has not been shown yet, the restored
   * layout's active panel is not adopted over it.
   */
  readonly requestedChatId?: string;
  /**
   * Report the chat the user activated in the panel strip. Clicking a panel
   * tab only moves the panel group's active tab; without this the shell would
   * keep rendering the previous chat and the activity rail would not follow.
   * Called with no chat once the worktree's last chat has closed.
   */
  readonly onChatActivated: ChatSelectionChangeHandler;
  /**
   * Whether the worktree is still listed. One that outlives its chats (a
   * cloud repository worktree, REG-3022) keeps its row when its last chat
   * closes; a cloud task whose first chat closed moved to its next chat, and
   * its old row is gone.
   */
  readonly worktreeListed: boolean;
}

export interface UseRemoteControlChatPanelsResult {
  /**
   * Notes that the user closed `chatId` from the strip, and answers a cancel
   * for a close the host refused. Only such a close tells "the worktree's
   * last tab closed" from any other chat list that empties (a cold hydrate, a
   * projection that drops the chats for a moment, a task that moved).
   */
  readonly noteChatClosing: (
    chatId: string,
    closingGroupId?: string,
  ) => () => void;
}

/**
 * The unbound chat pane a fresh worktree layout starts with
 * (`REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT`): it renders whichever chat the shell has
 * selected, or a new one when none is.
 */
const UNBOUND_CHAT_PANE = {
  panelId: 'panel-chat',
  kind: 'chat',
  instance: { chatTabId: 'current' },
} as const;

export function useRemoteControlChatPanels({
  worktreeKey,
  chats,
  activeChatId,
  requestedChatId,
  onChatActivated,
  worktreeListed,
}: UseRemoteControlChatPanelsInput): UseRemoteControlChatPanelsResult {
  const addTab = usePanelLayoutStore((s) => s.addTab);
  const closeTabs = usePanelLayoutStore((s) => s.closeTabs);
  const selectTab = usePanelLayoutStore((s) => s.selectTab);
  const updateTabInstanceTitle = usePanelLayoutStore(
    (s) => s.updateTabInstanceTitle,
  );
  const reorderTab = usePanelLayoutStore((s) => s.reorderTab);
  const replaceTab = usePanelLayoutStore((s) => s.replaceTab);
  const focusGroup = usePanelLayoutStore((s) => s.focusGroup);
  // Panel strip → shell. Subscribed separately from the reconcile effect so a
  // user's tab click is not racing panel creation in the same pass.
  // Scan EVERY group, not just `REMOTE_CONTROL_CHAT_GROUP_ID`: the shared panel surface
  // lets a user split or drag a chat pane into another group, and a bound pane
  // that moved would otherwise stop reporting its activation entirely.
  // Resolve from the FOCUSED group, not the first group that happens to hold an
  // active chat: once a chat is split into a second group, scanning in order
  // reported a chat from the earlier group while the user was working in the
  // focused one. Returns a primitive, so no shallow comparison is needed.
  const activePanelId = usePanelLayoutStore((s) => {
    const view = s.layouts[worktreeKey]?.viewModel;
    if (!view) return null;
    const focused =
      view.groups.find((g) => g.groupId === view.activeGroupId) ??
      view.groups.find((g) => g.groupId === REMOTE_CONTROL_CHAT_GROUP_ID);
    const active = focused?.activePanelId;
    if (!active) return null;
    const tab = focused?.tabs.find((t) => t.panelId === active);
    return tab?.kind === 'chat' ? active : null;
  });
  // Report an INITIAL materialized selection or a TRANSITION, never a plain
  // mismatch. Reporting whenever the active panel and the shell's chat merely
  // differ re-fires on every render the shell does not adopt the value (a
  // cowork chat is selected, say, so there is no worktree chat to adopt it
  // into) — which is an update loop. Observing initialization/change instead
  // fires exactly once per restore or user tab switch.
  // Scoped to the worktree: a bare panel id survived a worktree switch, so the
  // first panel seen after returning to a retained layout looked like a user
  // transition from the PREVIOUS worktree. It is initialization, but the
  // restored panel is authoritative and must be adopted by that worktree's
  // shell before shell-to-panel reconciliation can replace it with a fallback.
  const seenActivePanelRef = useRef<
    { worktreeKey: string; panelId: string | null } | undefined
  >(undefined);
  const pendingPanelActivationRef = useRef<
    { worktreeKey: string; chatId: string } | undefined
  >(undefined);
  // The explicit request whose panel has been shown, after which the strip
  // drives selection as usual again.
  const shownRequestRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = seenActivePanelRef.current;
    seenActivePanelRef.current = { worktreeKey, panelId: activePanelId };
    const changedWorktree =
      previous === undefined || previous.worktreeKey !== worktreeKey;
    if (changedWorktree) {
      pendingPanelActivationRef.current = undefined;
    }
    const request =
      requestedChatId !== undefined && requestedChatId === activeChatId
        ? `${worktreeKey}\u0000${requestedChatId}`
        : undefined;
    if (!changedWorktree && previous.panelId === activePanelId) return;
    if (!activePanelId) return;
    const activated = chats.find(
      (chat) => remoteControlChatPanelId(chat.chatId) === activePanelId,
    );
    if (!activated || activated.chatId === activeChatId) return;
    // A chat opened from outside the worktree (CAN-4958) is not replaced by
    // the restored layout's panel; reconciliation below selects its panel.
    if (request !== undefined && shownRequestRef.current !== request) return;
    pendingPanelActivationRef.current = {
      worktreeKey,
      chatId: activated.chatId,
    };
    // A restored layout's panel is adopted on arrival, not picked by the user.
    onChatActivated(activated.chatId, { automatic: changedWorktree });
  }, [
    worktreeKey,
    activePanelId,
    chats,
    activeChatId,
    requestedChatId,
    onChatActivated,
  ]);

  // The previous authoritative chat inventory lets reconciliation distinguish
  // one real live→removed transition from a stale shell/panel mismatch. That
  // distinction matters when another group owns focus: the focused-panel
  // subscription above remains null and cannot report the chat group's new
  // neighboring selection.
  const previousChatsRef = useRef<
    { worktreeKey: string; chatIds: readonly string[] } | undefined
  >(undefined);

  // Keep the panel-close intent until the host acknowledges the chat close.
  // A tab close alone leaves a place to start the next chat.
  const closingChatIdsRef = useRef(new Map<string, string | undefined>());
  const noteChatClosing = useCallback(
    (chatId: string, closingGroupId?: string): (() => void) => {
      closingChatIdsRef.current.set(chatId, closingGroupId);
      return () => {
        closingChatIdsRef.current.delete(chatId);
      };
    },
    [],
  );

  const reconciledSelectionRef = useRef<
    { worktreeKey: string; activeChatId: string | undefined } | undefined
  >(undefined);

  // Reconciliation READS the layout, so it must also depend on it. Without this
  // a direct panel-store mutation (a drag between groups, a close from the
  // strip) left the effect un-rerun: titles, cleanup and selection all went
  // stale until some unrelated chat change happened to retrigger it. The
  // inventory is a primitive string, so it only changes when panels or groups
  // actually do.
  const layoutInventory = usePanelLayoutStore((s) =>
    (s.layouts[worktreeKey]?.viewModel.groups ?? [])
      .map((g) => `${g.groupId}:${g.tabs.map((t) => t.panelId).join(',')}`)
      .join('|'),
  );

  useEffect(() => {
    // An empty list is a cold hydrate, not "the user closed every chat":
    // reconciling it would close the seeded panel and leave the group blank.
    // This is the ONLY suspension — gating on the shell's `hydrating` flag as
    // well looked safer but silently dropped every selection change that
    // arrived while a scope re-hydrated.
    // The exception is the user closing this worktree's last tab from the
    // strip while its row stays listed (a cloud repository worktree outlives
    // its chats, REG-3022). Closing the last tab leaves an empty chat in its
    // place. Closing the panel removes the group when another group remains.
    // Other empty lists can be transient while the projection catches up.
    if (chats.length === 0) {
      const previous = previousChatsRef.current;
      const closing = closingChatIdsRef.current;
      if (
        !worktreeListed ||
        previous?.worktreeKey !== worktreeKey ||
        previous.chatIds.length === 0 ||
        !previous.chatIds.every((chatId) => closing.has(chatId))
      ) {
        return;
      }
      const emptied = getPanelLayoutViewModel(worktreeKey);
      if (!emptied) return;
      previousChatsRef.current = { worktreeKey, chatIds: [] };
      const closed = emptied.groups.flatMap((group) =>
        group.tabs.flatMap((tab) => {
          const chatId =
            tab.kind === 'chat'
              ? remoteControlChatIdFromInstance(tab.instance)
              : undefined;
          return chatId !== undefined && previous.chatIds.includes(chatId)
            ? [{ groupId: group.groupId, panelId: tab.panelId, chatId }]
            : [];
        }),
      );
      const hasUnboundPane = emptied.groups.some((group) =>
        group.tabs.some(
          (tab) =>
            tab.kind === 'chat' &&
            remoteControlChatIdFromInstance(tab.instance) === undefined,
        ),
      );
      const [first, ...rest] = closed;
      const closingPanel =
        first !== undefined &&
        emptied.groups.length > 1 &&
        closing.get(first.chatId) === first.groupId;
      for (const chatId of previous.chatIds) closing.delete(chatId);
      const replaced =
        first !== undefined &&
        !closingPanel &&
        !hasUnboundPane &&
        replaceTab(
          worktreeKey,
          first.groupId,
          first.panelId,
          UNBOUND_CHAT_PANE,
        );
      const leftover = replaced ? rest : closed;
      const byGroup = new Map<string, string[]>();
      for (const pane of leftover) {
        byGroup.set(pane.groupId, [
          ...(byGroup.get(pane.groupId) ?? []),
          pane.panelId,
        ]);
      }
      for (const [groupId, panelIds] of byGroup) {
        closeTabs(worktreeKey, groupId, panelIds);
      }
      if (
        activeChatId !== undefined &&
        previous.chatIds.includes(activeChatId)
      ) {
        onChatActivated(undefined, { automatic: true });
      }
      return;
    }

    const view = getPanelLayoutViewModel(worktreeKey);
    if (!view) return;
    const previousSelection = reconciledSelectionRef.current;
    const shellSelectionChanged =
      previousSelection?.worktreeKey === worktreeKey &&
      previousSelection.activeChatId !== activeChatId;
    reconciledSelectionRef.current = { worktreeKey, activeChatId };

    // A bound pane can be split or dragged into another group, so ownership is
    // tracked per panel rather than assumed to be the chat group. Scanning only
    // the chat group made a moved pane invisible here: it was neither updated
    // nor closed, and a DUPLICATE pane was added for the same chat.
    const boundByChatId = new Map<string, string>();
    const groupByPanelId = new Map<string, string>();
    const strays: string[] = [];
    for (const scanned of view?.groups ?? []) {
      for (const tab of scanned.tabs) {
        if (tab.kind !== 'chat') continue;
        groupByPanelId.set(tab.panelId, scanned.groupId);
        const chatId = remoteControlChatIdFromInstance(tab.instance);
        if (chatId) boundByChatId.set(chatId, tab.panelId);
        // Every unbound chat pane is a v1 generic placeholder. A user could
        // move one outside group-chat before migration, so its current group
        // does not make it owned by another lifecycle.
        else strays.push(tab.panelId);
      }
    }

    // Where NEW panes go. Normally the designated chat group, but moving the
    // last chat out of it removes that (now empty) group; falling back to a
    // surviving group that already holds chat panes keeps reconciliation alive
    // instead of wedging every later title update, cleanup and selection.
    const targetGroupId =
      view.groups.find((g) => g.groupId === REMOTE_CONTROL_CHAT_GROUP_ID)
        ?.groupId ??
      view.groups.find((g) => g.tabs.some((t) => t.kind === 'chat'))?.groupId ??
      view.groups[0]?.groupId;
    if (!targetGroupId) return;

    const live = new Set(chats.map((chat) => chat.chatId));
    const previousChats = previousChatsRef.current;
    // A closed chat that left a sibling behind needs no note any more.
    for (const chatId of previousChats?.chatIds ?? []) {
      if (!live.has(chatId)) closingChatIdsRef.current.delete(chatId);
    }
    const selectedChatWasRemoved =
      activeChatId !== undefined &&
      previousChats?.worktreeKey === worktreeKey &&
      previousChats.chatIds.includes(activeChatId) &&
      !live.has(activeChatId);
    previousChatsRef.current = {
      worktreeKey,
      chatIds: chats.map((chat) => chat.chatId),
    };

    // Match the layout store's active-tab fallback: prefer the next surviving
    // bound chat in the selected panel's group, then the previous one. If the
    // group has no survivor (for example, its last chat was split away), fall
    // back to the first authoritative chat. Report this transition once from
    // the inventory edge above; a focused non-chat group otherwise hides it.
    if (selectedChatWasRemoved) {
      const selectedPanelId = remoteControlChatPanelId(activeChatId);
      const selectedGroup = view.groups.find((group) =>
        group.tabs.some((tab) => tab.panelId === selectedPanelId),
      );
      const selectedIndex =
        selectedGroup?.tabs.findIndex(
          (tab) => tab.panelId === selectedPanelId,
        ) ?? -1;
      const survivingChatId = (
        selectedGroup === undefined || selectedIndex < 0
          ? []
          : [
              ...selectedGroup.tabs.slice(selectedIndex + 1),
              ...selectedGroup.tabs.slice(0, selectedIndex).reverse(),
            ]
      )
        .map((tab) => remoteControlChatIdFromInstance(tab.instance))
        .find((chatId) => chatId !== undefined && live.has(chatId));
      const replacementChatId = survivingChatId ?? chats[0]?.chatId;
      if (replacementChatId !== undefined) {
        onChatActivated(replacementChatId, { automatic: true });
      }
    }
    const removable = [
      ...strays,
      ...[...boundByChatId.entries()]
        .filter(([chatId]) => !live.has(chatId))
        .map(([, panelId]) => panelId),
    ];

    for (const chat of chats) {
      const existing = boundByChatId.get(chat.chatId);
      if (existing) {
        updateTabInstanceTitle(worktreeKey, existing, chat.title);
        continue;
      }
      addTab(worktreeKey, targetGroupId, 'chat', {
        panelId: remoteControlChatPanelId(chat.chatId),
        title: chat.title,
        instance: { chatTabId: chat.chatId },
        // Selection is driven below from the active chat, so adding must not
        // steal focus for whichever chat happens to be reconciled last.
        activate: false,
      });
    }

    // Close AFTER adding: closing the group's last tab is a no-op in the store,
    // so a cold layout whose only tab is the legacy `panel-chat` would keep it
    // if we removed before the real chats existed.
    if (removable.length > 0) {
      // Close each pane in the group that actually holds it.
      const byGroup = new Map<string, string[]>();
      for (const panelId of removable) {
        const groupId = groupByPanelId.get(panelId) ?? targetGroupId;
        byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), panelId]);
      }
      for (const [groupId, panelIds] of byGroup) {
        closeTabs(worktreeKey, groupId, panelIds);
      }
    }

    // Existing panes adopt the authoritative order too. Reconciling only
    // additions/removals/titles left a materialized strip frozen in whatever
    // order the panes were first created, so a desktop reorder never reached
    // the portal.
    const desired = chats
      .map((chat) => remoteControlChatPanelId(chat.chatId))
      .filter((panelId) => groupByPanelId.get(panelId) === targetGroupId);
    if (desired.length > 0) {
      const current = (
        view.groups.find((g) => g.groupId === targetGroupId)?.tabs ?? []
      )
        .filter((tab) => desired.includes(tab.panelId))
        .map((tab) => tab.panelId);
      // Only touch the store when the relative order actually differs.
      if (current.join('|') !== desired.join('|')) {
        // `reorderTab` focuses the reordered tab's group, so syncing order
        // yanked focus out of whatever group the user was actually working in
        // (an activity card, a file pane, a split). Restore the pre-sync focus
        // afterwards; a background reorder must be invisible.
        const focusedGroupId = view.activeGroupId ?? undefined;
        desired.forEach((panelId, index) => {
          reorderTab(worktreeKey, targetGroupId, panelId, index);
        });
        if (focusedGroupId !== undefined && focusedGroupId !== targetGroupId) {
          // `focusGroup`, not `selectTab(..., { focus: false })`: that option
          // is precisely what SUPPRESSES the refocus, so the previous attempt
          // captured the right group and then declined to restore it.
          focusGroup(worktreeKey, focusedGroupId);
        }
      }
    }

    const pendingPanelActivation = pendingPanelActivationRef.current;
    if (
      pendingPanelActivation?.worktreeKey === worktreeKey &&
      (pendingPanelActivation.chatId === activeChatId ||
        !live.has(pendingPanelActivation.chatId))
    ) {
      pendingPanelActivationRef.current = undefined;
    }
    const waitsForPanelActivation =
      pendingPanelActivationRef.current?.worktreeKey === worktreeKey;
    if (activeChatId && live.has(activeChatId) && !waitsForPanelActivation) {
      const activePanel = remoteControlChatPanelId(activeChatId);
      const chatGroupId = groupByPanelId.get(activePanel) ?? targetGroupId;
      const chatGroup = view.groups.find(
        (group) => group.groupId === chatGroupId,
      );
      const selectedTab = chatGroup?.tabs.find(
        (tab) => tab.panelId === chatGroup.activePanelId,
      );
      const request =
        requestedChatId === activeChatId
          ? `${worktreeKey}\u0000${activeChatId}`
          : undefined;
      if (request !== undefined && shownRequestRef.current !== request) {
        revealRemoteControlPanelLocation({
          layoutKey: worktreeKey,
          groupId: chatGroupId,
          panelId: activePanel,
        });
        shownRequestRef.current = request;
        return;
      }
      // Opening a saved file adds/replaces a tab in the chat group. Inventory
      // reconciliation must not immediately reactivate the unchanged chat.
      // A new explicit shell chat selection still takes precedence.
      if (selectedTab && selectedTab.kind !== 'chat' && !shellSelectionChanged)
        return;
      selectTab(
        worktreeKey,
        groupByPanelId.get(activePanel) ?? targetGroupId,
        activePanel,
        // Never clobber a restored active group during hydration.
        { focus: false },
      );
    }
  }, [
    worktreeKey,
    chats,
    activeChatId,
    requestedChatId,
    layoutInventory,
    addTab,
    closeTabs,
    selectTab,
    updateTabInstanceTitle,
    reorderTab,
    replaceTab,
    focusGroup,
    onChatActivated,
    worktreeListed,
  ]);

  return { noteChatClosing };
}
