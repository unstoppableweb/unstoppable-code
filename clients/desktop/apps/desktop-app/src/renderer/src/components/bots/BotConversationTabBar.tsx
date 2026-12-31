import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type JSX,
  type ReactNode,
} from 'react';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BOT_CONVERSATIONS_COPY } from '@canopy/ui-app/bots';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import { BotGlyph } from '@canopy/ui-shared/components';
import {
  PanelChatTabAttentionGlyph,
  PanelFillChatTabGlyph,
  PanelTabBar,
  type PanelTabAction,
  type PanelTabBarProps,
} from '@canopy/ui-shared/components/panels';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import { AppAdvisorIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  botConversationStandIn,
  botConversationStandInTab,
  botConversationTabChatId,
  chatsPlacedElsewhere,
  closeBotConversationTab,
  closeBotConversationTabs,
  isBotConversationBusy,
  useBotStripConversations,
  type BotChatState,
  type BotStripConversations,
} from '@/components/bots/useBotStripConversations';
import { botWorkTabAction } from '@/components/bots/bot-work-tab-action';
import { useDesktopBotWorkEntry } from '@/components/bots/desktop-bot-work-context';
import {
  NO_OPEN_BOT_CONVERSATIONS,
  noteBotConversationsWaiting,
  openBotConversation as openBotConversationTab,
  pruneBotConversations,
  useBotOpenConversationsStore,
  type OpenBotConversation,
} from '@/stores/botOpenConversationsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useChatStore } from '@/stores/chatStore';
import { useBusyChatIds } from '@/lib/panels/busy-chat-panels';
import {
  useDelegationActivityStore,
  type DelegationActivityState,
} from '@/stores/delegationActivityStore';
import {
  useLiveBackgroundTaskStore,
  type LiveBackgroundTaskState,
} from '@/stores/liveBackgroundTaskStore';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';

function BotStripGlyph({ bot }: { readonly bot: BotRecord }): JSX.Element {
  return bot.botId === APP_ADVISOR_BOT_ID ? (
    <OrchestratorGlyph
      size="xs"
      fallback={
        <AppAdvisorIcon
          size={16}
          aria-hidden="true"
          className="shrink-0 fg-secondary"
        />
      }
    />
  ) : (
    <BotGlyph value={bot.glyph} size="xs" />
  );
}

function StandInGlyph({
  state,
  primary,
  bot,
}: {
  readonly state: BotChatState | undefined;
  readonly primary: boolean;
  readonly bot: BotRecord;
}): JSX.Element {
  if (state?.waiting === true)
    return (
      <PanelChatTabAttentionGlyph
        label={BOT_CONVERSATIONS_COPY.questionWaiting}
      />
    );
  if (state?.working === true)
    return <PanelFillChatTabGlyph busy unread={state.unread} />;
  if (state?.unread === true)
    return <PanelFillChatTabGlyph busy={false} unread />;
  if (primary) return <BotStripGlyph bot={bot} />;
  return <PanelFillChatTabGlyph busy={false} />;
}

const listedEntryIds = new Map<string, Set<string>>();

function listedEntryIdsOf(botId: string): Set<string> {
  let ids = listedEntryIds.get(botId);
  if (ids === undefined) {
    ids = new Set<string>();
    listedEntryIds.set(botId, ids);
  }
  return ids;
}

function BotConversationStrip({
  bar,
  model,
}: {
  readonly bar: PanelTabBarProps;
  readonly model: BotStripConversations;
}): JSX.Element {
  const {
    bot,
    projectId,
    workEntries,
    shownEntryId,
    shownChatId,
    chatStates,
    besideTitles,
  } = model;
  const busyChatIds = useBusyChatIds(projectId, shownEntryId);
  const botId = bot.botId;
  const primaryChatId = bot.primaryChatId;
  const open = useBotOpenConversationsStore(
    (state) => state.byBot[botId] ?? NO_OPEN_BOT_CONVERSATIONS,
  );
  const entriesById = useMemo(
    () => new Map(workEntries.map((entry) => [entry.id, entry])),
    [workEntries],
  );
  const titleFor = useCallback(
    (entryId: string, chatId: string, stored: string): string => {
      if (entryId === BOT_PRIMARY_SCOPE_ID)
        return besideTitles.get(chatId) ?? stored;
      const entry = entriesById.get(entryId);
      return entry !== undefined && entry.chatCount <= 1 ? entry.title : stored;
    },
    [besideTitles, entriesById],
  );

  const shownTitle = useChatStore((state) => {
    if (shownEntryId === null || shownChatId === null) return '';
    return (
      state.worktreeChats[`${projectId}/${shownEntryId}`]?.tabs.find(
        (tab) => tab.id === shownChatId,
      )?.title ?? ''
    );
  });
  const lastShown = useRef<string | null>(null);
  useEffect(() => {
    if (shownEntryId === null || shownChatId === null) return;
    const key = `${shownEntryId}/${shownChatId}`;
    if (shownChatId === primaryChatId) {
      lastShown.current = key;
      return;
    }
    if (
      lastShown.current === key &&
      !(useBotOpenConversationsStore.getState().byBot[botId] ?? []).some(
        (item) => item.chatId === shownChatId,
      )
    )
      return;
    lastShown.current = key;
    openBotConversationTab(botId, {
      entryId: shownEntryId,
      chatId: shownChatId,
      title: titleFor(shownEntryId, shownChatId, shownTitle),
    });
  }, [botId, primaryChatId, shownEntryId, shownChatId, shownTitle, titleFor]);

  const waitingJoined = useMemo(() => {
    const parts: string[] = [];
    for (const [chatId, state] of chatStates)
      if (state.waiting && chatId !== primaryChatId)
        parts.push(`${state.entryId}\u0001${chatId}`);
    return parts.join('\u0002');
  }, [chatStates, primaryChatId]);
  useEffect(() => {
    const chats = useChatStore.getState();
    const waiting =
      waitingJoined === ''
        ? []
        : waitingJoined.split('\u0002').map((record): OpenBotConversation => {
            const [entryId = '', chatId = ''] = record.split('\u0001');
            const stored =
              chats.worktreeChats[`${projectId}/${entryId}`]?.tabs.find(
                (tab) => tab.id === chatId,
              )?.title ?? '';
            return {
              entryId,
              chatId,
              title: titleFor(entryId, chatId, stored),
            };
          });
    noteBotConversationsWaiting(botId, waiting);
  }, [botId, projectId, titleFor, waitingJoined]);

  useEffect(() => {
    if (workEntries.length === 0) return;
    const seen = listedEntryIdsOf(botId);
    for (const entry of workEntries) seen.add(entry.id);
    const chats = useChatStore.getState();
    pruneBotConversations(botId, (conversation) => {
      if (conversation.chatId === shownChatId) return true;
      if (
        conversation.entryId !== BOT_PRIMARY_SCOPE_ID &&
        !entriesById.has(conversation.entryId)
      )
        return !seen.has(conversation.entryId);
      const scope = chats.worktreeChats[`${projectId}/${conversation.entryId}`];
      return (
        scope === undefined ||
        scope.tabs.some((tab) => tab.id === conversation.chatId)
      );
    });
  }, [botId, projectId, entriesById, workEntries, chatStates, shownChatId]);

  const placedElsewhereJoined = usePanelLayoutStore((state) =>
    shownEntryId === null
      ? ''
      : chatsPlacedElsewhere(state.layouts, projectId, shownEntryId),
  );
  const placedElsewhere = useMemo(
    () =>
      new Set(
        placedElsewhereJoined === ''
          ? []
          : placedElsewhereJoined.split('\u0001'),
      ),
    [placedElsewhereJoined],
  );
  const tabs = useMemo((): readonly PanelTabModel[] => {
    const realByChat = new Map<string, PanelTabModel>();
    for (const tab of bar.tabs) {
      const chatId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
      if (chatId !== undefined) realByChat.set(chatId, tab);
    }
    const strip: PanelTabModel[] = [];
    const listed = new Set<string>();
    if (primaryChatId !== null) {
      listed.add(primaryChatId);
      strip.push(
        realByChat.get(primaryChatId) ??
          botConversationStandInTab(
            BOT_PRIMARY_SCOPE_ID,
            primaryChatId,
            BOT_CONVERSATIONS_COPY.primaryChat,
          ),
      );
    }
    for (const conversation of open) {
      if (listed.has(conversation.chatId)) continue;
      if (
        conversation.entryId === shownEntryId &&
        placedElsewhere.has(conversation.chatId)
      )
        continue;
      listed.add(conversation.chatId);
      strip.push(
        realByChat.get(conversation.chatId) ??
          botConversationStandInTab(
            conversation.entryId,
            conversation.chatId,
            titleFor(
              conversation.entryId,
              conversation.chatId,
              conversation.title,
            ),
          ),
      );
    }
    if (shownChatId !== null && !listed.has(shownChatId)) {
      const shown = realByChat.get(shownChatId);
      if (shown !== undefined) strip.push(shown);
    }
    for (const tab of bar.tabs) if (tab.kind !== 'chat') strip.push(tab);
    return strip;
  }, [
    bar.tabs,
    open,
    placedElsewhere,
    primaryChatId,
    shownChatId,
    shownEntryId,
    titleFor,
  ]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const shownChatIdRef = useRef(shownChatId);
  shownChatIdRef.current = shownChatId;

  const {
    onSelectTab: barSelectTab,
    onCloseTab: barCloseTab,
    canCloseTab: barCanCloseTab,
    onTabIntent: barTabIntent,
    renderTabIcon: barRenderIcon,
    renderTabLabel: barRenderLabel,
    renderTabTrailing: barRenderTrailing,
    renderTabAccessibleStatus: barRenderStatus,
    getTabTitle: barGetTitle,
    isTabTitlePrivate: barIsPrivate,
    renderTabTooltip: barRenderTooltip,
    renderTabHoverCard: barRenderHoverCard,
    onTabContextMenu: barContextMenu,
  } = bar;

  const isPrimary = useCallback(
    (tab: PanelTabModel): boolean =>
      primaryChatId !== null && botConversationTabChatId(tab) === primaryChatId,
    [primaryChatId],
  );
  const onSelectTab = useCallback(
    (groupId: string, panelId: string): void => {
      const tab = tabsRef.current.find((item) => item.panelId === panelId);
      const standIn = tab === undefined ? null : botConversationStandIn(tab);
      if (standIn === null) {
        barSelectTab(groupId, panelId);
        return;
      }
      void useStandaloneChatStore.getState().selectChat(standIn.chatId);
    },
    [barSelectTab],
  );
  const onCloseTab = useCallback(
    (groupId: string, panelId: string): void => {
      const tab = tabsRef.current.find((item) => item.panelId === panelId);
      if (tab === undefined) return;
      const chatId = botConversationTabChatId(tab);
      if (chatId === null) barCloseTab(groupId, panelId);
      else void closeBotConversationTab(projectId, chatId);
    },
    [barCloseTab, projectId],
  );
  const barCloseTabs = bar.onCloseTabs;
  const onCloseTabs = useCallback(
    (groupId: string, panelIds: readonly string[]): void => {
      const chatIds: string[] = [];
      const others: string[] = [];
      for (const panelId of panelIds) {
        const tab = tabsRef.current.find((item) => item.panelId === panelId);
        if (tab === undefined) continue;
        const chatId = botConversationTabChatId(tab);
        if (chatId === null) others.push(panelId);
        else chatIds.push(chatId);
      }
      if (others.length > 0) {
        if (barCloseTabs !== undefined) barCloseTabs(groupId, others);
        else for (const panelId of others) barCloseTab(groupId, panelId);
      }
      if (chatIds.length > 0) void closeBotConversationTabs(projectId, chatIds);
    },
    [barCloseTab, barCloseTabs, projectId],
  );
  const busyIdsOf = (
    delegationState: DelegationActivityState,
    liveTaskState: Pick<LiveBackgroundTaskState, 'byChat'>,
  ): string =>
    open
      .filter(
        (conversation) =>
          chatStates.has(conversation.chatId) &&
          isBotConversationBusy(
            projectId,
            conversation.chatId,
            { delegationState, liveTaskState },
            conversation.entryId,
          ),
      )
      .map((conversation) => conversation.chatId)
      .join('\u0001');
  const busyByDelegates = useDelegationActivityStore((delegationState) =>
    busyIdsOf(delegationState, useLiveBackgroundTaskStore.getState()),
  );
  const busyByTasks = useLiveBackgroundTaskStore((liveTaskState) =>
    busyIdsOf(useDelegationActivityStore.getState(), liveTaskState),
  );
  const busyOpen = useMemo(
    () =>
      new Set(
        [busyByDelegates, busyByTasks]
          .filter((joined) => joined !== '')
          .flatMap((joined) => joined.split('\u0001')),
      ),
    [busyByDelegates, busyByTasks],
  );
  const canCloseTab = useCallback(
    (tab: PanelTabModel): boolean => {
      const chatId = botConversationTabChatId(tab);
      return chatId === null
        ? (barCanCloseTab?.(tab) ?? true)
        : !isPrimary(tab) &&
            !busyChatIds.has(chatId) &&
            chatStates.get(chatId)?.working !== true &&
            !busyOpen.has(chatId);
    },
    [barCanCloseTab, busyChatIds, busyOpen, chatStates, isPrimary],
  );
  const onTabIntent = useCallback<NonNullable<PanelTabBarProps['onTabIntent']>>(
    (groupId, tab, phase, source): void => {
      if (botConversationStandIn(tab) === null)
        barTabIntent?.(groupId, tab, phase, source);
    },
    [barTabIntent],
  );
  const savedState = useCallback(
    (standIn: {
      readonly entryId: string;
      readonly chatId: string;
    }): BotChatState | undefined => {
      const entry = entriesById.get(standIn.entryId);
      if (entry === undefined) return undefined;
      return {
        entryId: standIn.entryId,
        working: entry.hasActiveChat === true,
        unread:
          entry.unreadChats?.some((chat) => chat.chatId === standIn.chatId) ===
          true,
        waiting: false,
      };
    },
    [entriesById],
  );
  const isWaiting = useCallback(
    (tab: PanelTabModel): boolean => {
      const chatId = botConversationTabChatId(tab);
      return chatId !== null && chatStates.get(chatId)?.waiting === true;
    },
    [chatStates],
  );
  const renderTabIcon = useCallback(
    (tab: PanelTabModel): ReactNode => {
      const standIn = botConversationStandIn(tab);
      if (standIn === null)
        return isWaiting(tab) ? (
          <PanelChatTabAttentionGlyph
            label={BOT_CONVERSATIONS_COPY.questionWaiting}
          />
        ) : (
          (barRenderIcon?.(tab) ?? null)
        );
      return (
        <StandInGlyph
          state={chatStates.get(standIn.chatId) ?? savedState(standIn)}
          primary={standIn.chatId === primaryChatId}
          bot={bot}
        />
      );
    },
    [barRenderIcon, chatStates, isWaiting, primaryChatId, bot, savedState],
  );
  const renderTabLabel = useCallback(
    (tab: PanelTabModel): ReactNode => {
      const standIn = botConversationStandIn(tab);
      if (standIn === null) return barRenderLabel?.(tab) ?? tab.title;
      return standIn.chatId === primaryChatId ? (
        tab.title
      ) : (
        <span className={REPLAY_MASK_CLASS}>{tab.title}</span>
      );
    },
    [barRenderLabel, primaryChatId],
  );
  const getTabTitle = useCallback(
    (tab: PanelTabModel): string =>
      botConversationStandIn(tab) === null
        ? (barGetTitle?.(tab) ?? tab.title)
        : tab.title,
    [barGetTitle],
  );
  const isTabTitlePrivate = useCallback(
    (tab: PanelTabModel): boolean =>
      botConversationStandIn(tab) === null
        ? (barIsPrivate?.(tab) ?? false)
        : !isPrimary(tab),
    [barIsPrivate, isPrimary],
  );
  const renderTabTrailing = useCallback(
    (tab: PanelTabModel): ReactNode =>
      botConversationStandIn(tab) === null ? barRenderTrailing?.(tab) : null,
    [barRenderTrailing],
  );
  const { canDragTab: barCanDragTab, onReorderTab: barReorderTab } = bar;
  const { onMovePanel: barMovePanel, canMovePanelHere } = bar;
  const canDragTab = useCallback(
    (tab: PanelTabModel): boolean =>
      botConversationTabChatId(tab) === null && (barCanDragTab?.(tab) ?? true),
    [barCanDragTab],
  );
  const barTabs = bar.tabs;
  const barIndex = useCallback(
    (panelId: string, stripIndex: number): number => {
      const next = tabsRef.current
        .filter((tab) => tab.panelId !== panelId)
        .slice(stripIndex)
        .find((tab) => botConversationTabChatId(tab) === null);
      const others = barTabs.filter((tab) => tab.panelId !== panelId);
      return next === undefined
        ? others.length
        : others.findIndex((tab) => tab.panelId === next.panelId);
    },
    [barTabs],
  );
  const onReorderTab = useMemo<PanelTabBarProps['onReorderTab']>(
    () =>
      barReorderTab &&
      ((groupId, panelId, toIndex): void =>
        barReorderTab(groupId, panelId, barIndex(panelId, toIndex))),
    [barIndex, barReorderTab],
  );
  const onMovePanel = useMemo<PanelTabBarProps['onMovePanel']>(
    () =>
      barMovePanel &&
      ((panelId, groupId, edge, targetIndex): void =>
        barMovePanel(
          panelId,
          groupId,
          edge,
          targetIndex === undefined
            ? undefined
            : barIndex(panelId, targetIndex),
        )),
    [barIndex, barMovePanel],
  );
  const work = useDesktopBotWorkEntry();
  const getTabAction = useCallback(
    (tab: PanelTabModel): PanelTabAction | null =>
      work !== null && isPrimary(tab) ? botWorkTabAction(work) : null,
    [isPrimary, work],
  );
  const renderTabAccessibleStatus = useCallback(
    (tab: PanelTabModel): ReactNode => {
      if (isWaiting(tab)) {
        const chatId = botConversationTabChatId(tab);
        const unread =
          chatId !== null && chatStates.get(chatId)?.unread === true;
        const waiting = BOT_CONVERSATIONS_COPY.questionWaiting.toLowerCase();
        return unread
          ? `${waiting}, ${BOT_CONVERSATIONS_COPY.unread.toLowerCase()}`
          : waiting;
      }
      return botConversationStandIn(tab) === null
        ? barRenderStatus?.(tab)
        : null;
    },
    [barRenderStatus, chatStates, isWaiting],
  );
  const renderTabTooltip = useCallback(
    (tab: PanelTabModel): ReactNode | null =>
      botConversationStandIn(tab) === null
        ? (barRenderTooltip?.(tab) ?? null)
        : null,
    [barRenderTooltip],
  );
  const renderTabHoverCard = useCallback(
    (tab: PanelTabModel): ReactNode | null =>
      botConversationStandIn(tab) === null
        ? (barRenderHoverCard?.(tab) ?? null)
        : null,
    [barRenderHoverCard],
  );
  const onTabContextMenu = useCallback(
    (
      groupId: string,
      panelId: string,
      clientX: number,
      clientY: number,
    ): void => {
      const tab = tabsRef.current.find((item) => item.panelId === panelId);
      if (tab === undefined || botConversationStandIn(tab) !== null) return;
      const chatId = botConversationTabChatId(tab);
      if (chatId !== null && chatId !== shownChatIdRef.current) return;
      barContextMenu?.(groupId, panelId, clientX, clientY);
    },
    [barContextMenu],
  );

  return (
    <PanelTabBar
      groupId={bar.groupId}
      tabs={tabs}
      activePanelId={bar.activePanelId}
      canDragTab={canDragTab}
      {...(onReorderTab === undefined ? {} : { onReorderTab })}
      {...(onMovePanel === undefined ? {} : { onMovePanel })}
      {...(canMovePanelHere === undefined ? {} : { canMovePanelHere })}
      onSelectTab={onSelectTab}
      onCloseTab={onCloseTab}
      onCloseTabs={onCloseTabs}
      {...(bar.canBatchCloseTab === undefined
        ? {}
        : { canBatchCloseTab: bar.canBatchCloseTab })}
      onTabIntent={onTabIntent}
      canCloseTab={canCloseTab}
      renderTabIcon={renderTabIcon}
      renderTabLabel={renderTabLabel}
      renderTabTrailing={renderTabTrailing}
      getTabAction={getTabAction}
      renderTabAccessibleStatus={renderTabAccessibleStatus}
      getTabTitle={getTabTitle}
      isTabTitlePrivate={isTabTitlePrivate}
      renderTabTooltip={renderTabTooltip}
      renderTabHoverCard={renderTabHoverCard}
      {...(bar.addTab === undefined ? {} : { addTab: bar.addTab })}
      {...(bar.tabStyle === undefined ? {} : { tabStyle: bar.tabStyle })}
      onTabContextMenu={onTabContextMenu}
      hideTabList
    />
  );
}

export function BotConversationTabBar({
  bar,
}: {
  readonly bar: PanelTabBarProps;
}): JSX.Element {
  const model = useBotStripConversations();
  return model === null ? (
    <PanelTabBar {...bar} hideTabList />
  ) : (
    <BotConversationStrip bar={bar} model={model} />
  );
}
