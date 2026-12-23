/**
 * The docked Bot page's chat tab strip, in the Bot window (bot conversation
 * tabs): the panel grid's own tab bar for the chat group, with the Bot's
 * conversations behind the ⌄ at its end instead of the bar's own "All tabs"
 * list.
 */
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
import {
  BOT_CONVERSATIONS_COPY,
  BotConversationsMenuButton,
  botConversationsCount,
  type BotConversation,
} from '@canopy/ui-app/bots';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { BotGlyph } from '@canopy/ui-shared/components';
import {
  PanelChatTabAttentionGlyph,
  PanelFillChatTabGlyph,
  PanelTabBar,
  type PanelTabBarProps,
} from '@canopy/ui-shared/components/panels';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import { AppAdvisorIcon } from '@canopy/ui-shared/icons/AppIcons';
import { OrchestratorConversationActions } from '@/components/app-advisor/AppAdvisorSidebarEntries';
import {
  BOT_CONVERSATIONS_TEST_ID,
  botConversationStandIn,
  botConversationStandInTab,
  botConversationTabChatId,
  chatIdOfConversationKey,
  chatsPlacedElsewhere,
  closeBotConversationTab,
  closeBotConversationTabs,
  entryKey,
  isBotConversationBusy,
  loadBotChannelThreads,
  openBotConversation,
  useBotStripConversations,
  type BotChatState,
  type BotStripConversations,
} from '@/components/bots/useBotStripConversations';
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

function BotConversationsMenu({
  model,
}: {
  readonly model: BotStripConversations;
}): JSX.Element {
  const { bot, conversations, entries, shownKey, projectId } = model;
  const orchestratorName = useOrchestratorName();
  const orchestrator = bot.botId === APP_ADVISOR_BOT_ID;
  const count = useMemo(
    () => botConversationsCount(conversations, shownKey),
    [conversations, shownKey],
  );
  const entriesByKey = useMemo(
    () => new Map(entries.map((entry) => [entryKey(entry.id), entry])),
    [entries],
  );
  // The channels' threads are read as the list opens (part C).
  const onOpenMenu = useCallback(
    (): void => loadBotChannelThreads(projectId, entries),
    [projectId, entries],
  );
  const onOpen = useCallback(
    (conversation: BotConversation): void =>
      openBotConversation(bot, conversation),
    [bot],
  );
  // The Orchestrator's Tasks keep the Archive they had under its sidebar row
  // (CAN-9018). Migrate into a Bot is no longer offered here.
  const renderRowEnd = useCallback(
    (conversation: BotConversation): ReactNode => {
      const entry = entriesByKey.get(conversation.key);
      return entry === undefined ? null : (
        <OrchestratorConversationActions
          entry={entry}
          onMigrate={null}
          testIdPrefix={BOT_CONVERSATIONS_TEST_ID}
        />
      );
    },
    [entriesByKey],
  );
  return (
    <BotConversationsMenuButton
      botName={orchestrator ? orchestratorName : bot.name}
      botGlyph={<BotStripGlyph bot={bot} />}
      conversations={conversations}
      shownKey={shownKey}
      onOpen={onOpen}
      {...(orchestrator ? { renderRowEnd } : {})}
      onOpenMenu={onOpenMenu}
      dot={count.count > 0}
      dotLabel={BOT_CONVERSATIONS_COPY.countLabel(
        count.count,
        count.needsAttention,
      )}
      testIdPrefix={BOT_CONVERSATIONS_TEST_ID}
    />
  );
}

/** The glyph a stand-in tab shows, as a real chat tab would. */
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

/**
 * The Work Entries each Bot's list has named this window session, so the
 * strip can tell an archived entry (named, then gone) from one not listed
 * yet. It holds IDs only and lives as long as the window. A list refresh
 * that briefly drops a named entry closes its tab, which the ⌄ still lists.
 */
const listedEntryIds = new Map<string, Set<string>>();

function listedEntryIdsOf(botId: string): Set<string> {
  let ids = listedEntryIds.get(botId);
  if (ids === undefined) {
    ids = new Set<string>();
    listedEntryIds.set(botId, ids);
  }
  return ids;
}

/**
 * The strip of a Bot page that lists its conversations as tabs: its Primary
 * chat first, then each open conversation in the order it opened, then any
 * file or browser tab of the shown conversation's group. A conversation the
 * page shows is the group's own tab; one in another Work Entry is a stand-in
 * tab that shows its chat when picked. Closing a conversation's tab only
 * takes it off the strip.
 */
function BotConversationStrip({
  bar,
  model,
}: {
  readonly bar: PanelTabBarProps;
  readonly model: BotStripConversations;
}): JSX.Element {
  const { bot, projectId, workEntries, shownEntryId, shownChatId, chatStates } =
    model;
  // A working chat's tab has no close, as chat tabs behave everywhere.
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
  // A chat beside the Primary takes its live label from the list.
  const besideTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const conversation of model.conversations) {
      const chatId = chatIdOfConversationKey(conversation.key);
      if (chatId !== null) titles.set(chatId, conversation.title);
    }
    return titles;
  }, [model.conversations]);
  const titleFor = useCallback(
    (entryId: string, chatId: string, stored: string): string => {
      if (entryId === BOT_PRIMARY_SCOPE_ID)
        return besideTitles.get(chatId) ?? stored;
      const entry = entriesById.get(entryId);
      // A Task with one chat goes by the Task's title.
      return entry !== undefined && entry.chatCount <= 1 ? entry.title : stored;
    },
    [besideTitles, entriesById],
  );

  // Whatever the page shows is open: picked here, from the list, the
  // sidebar, an agent or a notification, or just started with +.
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
    // Once recorded, only its title follows (an auto-title, a rename): a
    // tab closed meanwhile isn't opened again.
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

  // A chat that starts to wait on the person opens, without taking focus.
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

  // A conversation whose chat is gone (archived or deleted) leaves the strip.
  // The shown one never does: a Work Entry that was just created, or one of
  // a Bot just switched to, shows before the list names it.
  useEffect(() => {
    if (workEntries.length === 0) return;
    const seen = listedEntryIdsOf(botId);
    for (const entry of workEntries) seen.add(entry.id);
    const chats = useChatStore.getState();
    pruneBotConversations(botId, (conversation) => {
      if (conversation.chatId === shownChatId) return true;
      // An entry the list named before and no longer does was archived. One
      // it hasn't named yet (just created elsewhere) keeps its tab.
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
      // A chat placed in another group draws its tab there.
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
    // Until the shown conversation is recorded as open, its tab still shows.
    if (shownChatId !== null && !listed.has(shownChatId)) {
      const shown = realByChat.get(shownChatId);
      if (shown !== undefined) strip.push(shown);
    }
    // A chat of the shown entry that isn't open (another chat of a Task, or a
    // Slack thread) stays in the layout without a tab: the ⌄ lists it.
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
      // Never the layout's close for a chat: it would archive one with
      // history. Closing only takes the tab off the strip.
      if (chatId === null) barCloseTab(groupId, panelId);
      else void closeBotConversationTab(projectId, chatId);
    },
    [barCloseTab, projectId],
  );
  // A selection closes in one go: its conversations one after another, the
  // shown one last, and its other tabs as the group closes them.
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
  // Delegates and background work keep a chat open too: the strip follows
  // them for its stand-ins, whose entries the grid doesn't watch.
  // Each store's selector reads the open chats' busy IDs as one string, so
  // activity elsewhere doesn't re-render the strip; a chat's own turn,
  // queued input or plan exit shows in `chatStates`.
  const busyIdsOf = (
    delegationState: DelegationActivityState,
    liveTaskState: Pick<LiveBackgroundTaskState, 'byChat'>,
  ): string =>
    open
      .filter(
        (conversation) =>
          // Only a loaded chat can be busy.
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
  // A stand-in whose entry isn't loaded keeps its entry's saved state.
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
  // A Bot chat's question waits in its own turn (CAN-9517), which the
  // grid's chat tab glyph doesn't read, so every tab of a chat that waits on
  // the person shows the needs-you dot here, a real tab as a stand-in does.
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
      // A tab whose conversation isn't the shown one has no menu (design 7).
      const chatId = botConversationTabChatId(tab);
      if (chatId !== null && chatId !== shownChatIdRef.current) return;
      barContextMenu?.(groupId, panelId, clientX, clientY);
    },
    [barContextMenu],
  );

  return (
    <>
      <PanelTabBar
        groupId={bar.groupId}
        tabs={tabs}
        activePanelId={bar.activePanelId}
        draggable={false}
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
      <BotConversationsMenu model={model} />
    </>
  );
}

/**
 * The chat group's tab bar on the docked Bot page. While the page shows a
 * Bot, its conversations are the strip's tabs and its ⌄ lists them all;
 * otherwise it is the grid's own bar.
 */
export function BotConversationTabBar({
  bar,
}: {
  readonly bar: PanelTabBarProps;
}): JSX.Element {
  const model = useBotStripConversations();
  return model === null ? (
    <PanelTabBar {...bar} />
  ) : (
    <BotConversationStrip bar={bar} model={model} />
  );
}
