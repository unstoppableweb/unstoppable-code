'use client';

import {
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useRef,
} from 'react';
import { PairedChatsContext } from '@/components/chat/paired-chat-thread';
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
  readonly worktreeKey: string;
  readonly chats: readonly RemoteControlChatPanelSummary[];
  readonly activeChatId: string | undefined;
  readonly requestedChatId?: string;
  readonly onChatActivated: ChatSelectionChangeHandler;
  readonly worktreeListed: boolean;
}

export interface UseRemoteControlChatPanelsResult {
  readonly noteChatClosing: (
    chatId: string,
    closingGroupId?: string,
  ) => () => void;
}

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
  const seenActivePanelRef = useRef<
    { worktreeKey: string; panelId: string | null } | undefined
  >(undefined);
  const pendingPanelActivationRef = useRef<
    { worktreeKey: string; chatId: string } | undefined
  >(undefined);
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
    if (request !== undefined && shownRequestRef.current !== request) return;
    pendingPanelActivationRef.current = {
      worktreeKey,
      chatId: activated.chatId,
    };
    onChatActivated(activated.chatId, { automatic: changedWorktree });
  }, [
    worktreeKey,
    activePanelId,
    chats,
    activeChatId,
    requestedChatId,
    onChatActivated,
  ]);

  const previousChatsRef = useRef<
    { worktreeKey: string; chatIds: readonly string[] } | undefined
  >(undefined);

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

  const layoutInventory = usePanelLayoutStore((s) =>
    (s.layouts[worktreeKey]?.viewModel.groups ?? [])
      .map((g) => {
        const tabs = g.tabs.map((t) => {
          const untitled = t.kind === 'chat' && t.title === t.kind;
          return untitled ? `${t.panelId}:untitled` : t.panelId;
        });
        return `${g.groupId}:${tabs.join(',')}`;
      })
      .join('|'),
  );

  const paired = useContext(PairedChatsContext)?.chats;
  const pairedEmpty =
    paired?.read === true &&
    paired.failure === null &&
    paired.summaries.length === 0;
  const shownWorktreeKey = useDeferredValue<string | null>(worktreeKey, null);
  const pairedChatsGone = pairedEmpty && shownWorktreeKey === worktreeKey;

  useEffect(() => {
    if (chats.length === 0) {
      const previous = previousChatsRef.current;
      const closing = closingChatIdsRef.current;
      const emptied = getPanelLayoutViewModel(worktreeKey);
      const restored = pairedChatsGone
        ? (emptied?.groups ?? []).flatMap((group) =>
            group.tabs.flatMap(
              (tab) =>
                (tab.kind === 'chat' &&
                  remoteControlChatIdFromInstance(tab.instance)) ||
                [],
            ),
          )
        : [];
      const goneBefore =
        previous?.worktreeKey === worktreeKey &&
        previous.chatIds.every((chatId) => closing.has(chatId))
          ? previous.chatIds
          : [];
      const gone = restored.length > 0 ? restored : goneBefore;
      if (!worktreeListed || gone.length === 0) return;
      if (!emptied) return;
      previousChatsRef.current = { worktreeKey, chatIds: [] };
      const closed = emptied.groups.flatMap((group) =>
        group.tabs.flatMap((tab) => {
          const chatId =
            tab.kind === 'chat'
              ? remoteControlChatIdFromInstance(tab.instance)
              : undefined;
          return chatId !== undefined && gone.includes(chatId)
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
      for (const chatId of gone) closing.delete(chatId);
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
      if (activeChatId !== undefined && gone.includes(activeChatId)) {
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

    const boundByChatId = new Map<string, string>();
    const groupByPanelId = new Map<string, string>();
    const strays: string[] = [];
    for (const scanned of view?.groups ?? []) {
      for (const tab of scanned.tabs) {
        if (tab.kind !== 'chat') continue;
        groupByPanelId.set(tab.panelId, scanned.groupId);
        const chatId = remoteControlChatIdFromInstance(tab.instance);
        if (chatId) boundByChatId.set(chatId, tab.panelId);
        else strays.push(tab.panelId);
      }
    }

    const targetGroupId =
      view.groups.find((g) => g.groupId === REMOTE_CONTROL_CHAT_GROUP_ID)
        ?.groupId ??
      view.groups.find((g) => g.tabs.some((t) => t.kind === 'chat'))?.groupId ??
      view.groups[0]?.groupId;
    if (!targetGroupId) return;

    const live = new Set(chats.map((chat) => chat.chatId));
    const previousChats = previousChatsRef.current;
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

    const activeChat = chats.find((chat) => chat.chatId === activeChatId);
    const placeholderId =
      strays.find((panelId) =>
        view.groups.some((group) => group.activePanelId === panelId),
      ) ?? strays[0];
    const placeholderGroupId =
      placeholderId === undefined
        ? undefined
        : groupByPanelId.get(placeholderId);
    let boundInPlace = false;
    if (
      activeChat !== undefined &&
      !boundByChatId.has(activeChat.chatId) &&
      placeholderId !== undefined &&
      placeholderGroupId !== undefined
    ) {
      const panelId = remoteControlChatPanelId(activeChat.chatId);
      boundInPlace = replaceTab(
        worktreeKey,
        placeholderGroupId,
        placeholderId,
        {
          panelId,
          kind: 'chat',
          title: activeChat.title,
          instance: { chatTabId: activeChat.chatId },
        },
        { keepContent: true },
      );
      if (boundInPlace) {
        boundByChatId.set(activeChat.chatId, panelId);
        groupByPanelId.set(panelId, placeholderGroupId);
        strays.splice(strays.indexOf(placeholderId), 1);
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
      const added = addTab(worktreeKey, targetGroupId, 'chat', {
        panelId: remoteControlChatPanelId(chat.chatId),
        title: chat.title,
        instance: { chatTabId: chat.chatId },
        activate: false,
      });
      if (boundInPlace && added !== null)
        groupByPanelId.set(added, targetGroupId);
    }

    if (removable.length > 0) {
      const byGroup = new Map<string, string[]>();
      for (const panelId of removable) {
        const groupId = groupByPanelId.get(panelId) ?? targetGroupId;
        byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), panelId]);
      }
      for (const [groupId, panelIds] of byGroup) {
        closeTabs(worktreeKey, groupId, panelIds);
      }
    }

    const desired = chats
      .map((chat) => remoteControlChatPanelId(chat.chatId))
      .filter((panelId) => groupByPanelId.get(panelId) === targetGroupId);
    if (desired.length > 0) {
      const strip = boundInPlace
        ? (getPanelLayoutViewModel(worktreeKey) ?? view)
        : view;
      const current = (
        strip.groups.find((g) => g.groupId === targetGroupId)?.tabs ?? []
      )
        .filter((tab) => desired.includes(tab.panelId))
        .map((tab) => tab.panelId);
      if (current.join('|') !== desired.join('|')) {
        const focusedGroupId = view.activeGroupId ?? undefined;
        desired.forEach((panelId, index) => {
          reorderTab(worktreeKey, targetGroupId, panelId, index);
        });
        if (focusedGroupId !== undefined && focusedGroupId !== targetGroupId) {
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
      if (selectedTab && selectedTab.kind !== 'chat' && !shellSelectionChanged)
        return;
      selectTab(
        worktreeKey,
        groupByPanelId.get(activePanel) ?? targetGroupId,
        activePanel,
        { focus: false },
      );
    }
  }, [
    worktreeKey,
    chats,
    activeChatId,
    requestedChatId,
    layoutInventory,
    pairedChatsGone,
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
