import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { useActivePrimaryPresentationBot } from '@/components/bots/useBotWorkspace';
import { chatAwaitsQuestion } from '@/lib/bots/question-waiting';
import { shownBotPanelLayout } from '@/lib/panels/bot-work-panel';
import { chatTabLabelFor } from '@/lib/panels/tab-display';
import { isChatTabBusy, isChatTabTurnActive } from '@/stores/chat/close-guard';
import { useChatStore } from '@/stores/chatStore';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';
import { placeActiveStandaloneChatInGroup } from '@/lib/panels/startChatInGroup';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  useDelegationActivityStore,
  type DelegationActivityState,
} from '@/stores/delegationActivityStore';
import {
  useLiveBackgroundTaskStore,
  type LiveBackgroundTaskState,
} from '@/stores/liveBackgroundTaskStore';
import type { ChatTab } from '@/stores/chat/types';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  NO_OPEN_BOT_CONVERSATIONS,
  closeBotConversation,
  useBotOpenConversationsStore,
} from '@/stores/botOpenConversationsStore';

let shownStrips = 0;

export function isBotConversationStripShown(): boolean {
  return shownStrips > 0;
}

export function useBotConversationStripShown(shown: boolean): void {
  useEffect(() => {
    if (!shown) return undefined;
    shownStrips += 1;
    return (): void => {
      shownStrips = Math.max(0, shownStrips - 1);
    };
  }, [shown]);
}

export function isBotConversationBusy(
  projectId: string,
  chatId: string,
  live: {
    readonly delegationState: DelegationActivityState;
    readonly liveTaskState: Pick<LiveBackgroundTaskState, 'byChat'>;
  } = {
    delegationState: useDelegationActivityStore.getState(),
    liveTaskState: useLiveBackgroundTaskStore.getState(),
  },
  entryId?: string,
): boolean {
  const { worktreeChats } = useChatStore.getState();
  if (entryId !== undefined) {
    const tab = worktreeChats[`${projectId}/${entryId}`]?.tabs.find(
      (item) => item.id === chatId,
    );
    return (
      tab !== undefined &&
      isChatTabBusy(
        tab,
        projectId,
        entryId,
        live.delegationState,
        live.liveTaskState,
      )
    );
  }
  const prefix = `${projectId}/`;
  for (const key in worktreeChats) {
    if (!key.startsWith(prefix)) continue;
    const tab = worktreeChats[key]?.tabs.find((item) => item.id === chatId);
    if (tab !== undefined)
      return isChatTabBusy(
        tab,
        projectId,
        key.slice(prefix.length),
        live.delegationState,
        live.liveTaskState,
      );
  }
  return false;
}

const WORKING = 1;
const UNREAD = 2;
const WAITING = 4;
const HELD = 8;

export function chatsPlacedElsewhere(
  layouts: ReturnType<typeof usePanelLayoutStore.getState>['layouts'],
  projectId: string,
  entryId: string,
): string {
  const ids: string[] = [];
  const layout = layouts[makeWorktreePanelKey(projectId, entryId)];
  for (const group of layout?.viewModel.groups ?? []) {
    if (group.groupId === DEFAULT_CHAT_GROUP_ID) continue;
    for (const tab of group.tabs) {
      const chatId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
      if (chatId !== undefined) ids.push(chatId);
    }
  }
  return ids.join('\u0001');
}

function chatsPlacedElsewhereSet(
  projectId: string,
  entryId: string | null,
): ReadonlySet<string> {
  const joined =
    entryId === null
      ? ''
      : chatsPlacedElsewhere(
          usePanelLayoutStore.getState().layouts,
          projectId,
          entryId,
        );
  return new Set(joined === '' ? [] : joined.split('\u0001'));
}

type ChatStoreState = ReturnType<typeof useChatStore.getState>;

function tabBits(state: ChatStoreState, tab: ChatTab): number {
  let bits = 0;
  if (tab.status === 'streaming') bits |= WORKING;
  if (isChatTabTurnActive(tab)) bits |= HELD;
  if (tab.unread === true) bits |= UNREAD;
  if (chatAwaitsQuestion(state.runtimeByChatId[tab.id])) bits |= WAITING;
  return bits;
}

const NO_WORK_ENTRIES: readonly CoworkWorkEntryMeta[] = [];
const NO_TITLES: ReadonlyMap<string, string> = new Map();

function useBesidePrimaryTitles(
  projectId: string,
  enabled: boolean,
): ReadonlyMap<string, string> {
  const key = `${projectId}/${BOT_PRIMARY_SCOPE_ID}`;
  return useChatStore(
    useShallow((state) => {
      const tabs = state.worktreeChats[key]?.tabs;
      if (!enabled || !tabs) return NO_TITLES;
      const titles = new Map<string, string>();
      for (const tab of tabs) {
        if (tab.kind !== 'file' && tab.role !== 'primary') {
          titles.set(tab.id, chatTabLabelFor(state.worktreeChats, tab));
        }
      }
      return titles;
    }),
  );
}

export interface BotStripConversations {
  readonly bot: BotRecord;
  readonly projectId: string;
  readonly workEntries: readonly CoworkWorkEntryMeta[];
  readonly shownEntryId: string | null;
  readonly shownChatId: string | null;
  readonly chatStates: ReadonlyMap<string, BotChatState>;
  readonly besideTitles: ReadonlyMap<string, string>;
}

export function useBotStripConversations(): BotStripConversations | null {
  const bot = useActivePrimaryPresentationBot();
  const enabled = bot !== null;
  const botId = bot?.botId ?? APP_ADVISOR_BOT_ID;
  const projectId = projectIdForBotId(botId);
  const workEntries = useStandaloneChatStore((s) =>
    s.activeChatProjectId === projectId ? s.workEntries : NO_WORK_ENTRIES,
  );
  const besideTitles = useBesidePrimaryTitles(projectId, enabled);
  const chatStates = useBotChatStates(projectId, enabled);
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);
  const activeChatId = useChatStore((state) =>
    activeWorkEntryId === null
      ? null
      : (state.worktreeChats[`${projectId}/${activeWorkEntryId}`]
          ?.activeTabId ?? null),
  );
  return useMemo(
    (): BotStripConversations | null =>
      bot === null
        ? null
        : {
            bot,
            projectId,
            workEntries,
            shownEntryId: activeWorkEntryId,
            shownChatId: activeChatId,
            chatStates,
            besideTitles,
          },
    [
      bot,
      projectId,
      workEntries,
      activeWorkEntryId,
      activeChatId,
      chatStates,
      besideTitles,
    ],
  );
}

export async function startBotChatBesidePrimary(): Promise<boolean> {
  const standalone = useStandaloneChatStore.getState();
  if (standalone.activeWorkEntryId !== BOT_PRIMARY_SCOPE_ID) {
    const shown = await standalone.selectWorkEntry(BOT_PRIMARY_SCOPE_ID);
    if (!shown) return false;
  }
  const projectId = useStandaloneChatStore.getState().activeChatProjectId;
  await useStandaloneChatStore.getState().startNewChat();
  const after = useStandaloneChatStore.getState();
  if (
    after.activeChatProjectId !== projectId ||
    after.activeWorkEntryId !== BOT_PRIMARY_SCOPE_ID
  )
    return false;
  placeActiveStandaloneChatInGroup(
    `${projectId}/${BOT_PRIMARY_SCOPE_ID}`,
    DEFAULT_CHAT_GROUP_ID,
  );
  return true;
}

export interface BotChatState {
  readonly entryId: string;
  readonly working: boolean;
  readonly unread: boolean;
  readonly waiting: boolean;
}

function chatStates(state: ChatStoreState, projectId: string): string {
  const prefix = `${projectId}/`;
  const parts: string[] = [];
  for (const key in state.worktreeChats) {
    if (!key.startsWith(prefix)) continue;
    const entryId = key.slice(prefix.length);
    for (const tab of state.worktreeChats[key]?.tabs ?? []) {
      if (tab.kind === 'file') continue;
      parts.push(`${entryId}\u0001${tab.id}\u0001${tabBits(state, tab)}`);
    }
  }
  return parts.join('\u0002');
}

function useBotChatStates(
  projectId: string,
  enabled: boolean,
): ReadonlyMap<string, BotChatState> {
  const joined = useChatStore((state) =>
    enabled ? chatStates(state, projectId) : '',
  );
  return useMemo(() => {
    const states = new Map<string, BotChatState>();
    if (joined === '') return states;
    for (const record of joined.split('\u0002')) {
      const [entryId = '', chatId = '', rawBits = '0'] = record.split('\u0001');
      if (chatId === '') continue;
      const bits = Number(rawBits);
      states.set(chatId, {
        entryId,
        working: (bits & WORKING) !== 0,
        unread: (bits & UNREAD) !== 0,
        waiting: (bits & WAITING) !== 0,
      });
    }
    return states;
  }, [joined]);
}

const STAND_IN_PANEL_PREFIX = 'bot-conversation:';

export function botConversationStandInTab(
  entryId: string,
  chatId: string,
  title: string,
): PanelTabModel {
  return {
    panelId: `${STAND_IN_PANEL_PREFIX}${entryId}:${chatId}`,
    kind: 'chat',
    title,
    instance: { botConversation: '1', entryId, chatId },
  };
}

export function botConversationStandIn(
  tab: PanelTabModel,
): { readonly entryId: string; readonly chatId: string } | null {
  const instance = tab.instance;
  if (instance?.botConversation !== '1') return null;
  const entryId = instance.entryId;
  const chatId = instance.chatId;
  return entryId === undefined || chatId === undefined
    ? null
    : { entryId, chatId };
}

export function botConversationTabChatId(tab: PanelTabModel): string | null {
  if (tab.kind !== 'chat') return null;
  return botConversationStandIn(tab)?.chatId ?? tab.instance?.chatTabId ?? null;
}

function primaryChatIdOf(projectId: string): string | null {
  const scope =
    useChatStore.getState().worktreeChats[
      `${projectId}/${BOT_PRIMARY_SCOPE_ID}`
    ];
  return scope?.tabs.find((tab) => tab.role === 'primary')?.id ?? null;
}

export async function closeBotConversationTab(
  projectId: string,
  chatId: string,
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return;
  const primaryChatId = primaryChatIdOf(projectId);
  if (chatId === primaryChatId || isBotConversationBusy(projectId, chatId))
    return;
  const chats = useChatStore.getState();
  const waiting = chatAwaitsQuestion(chats.runtimeByChatId[chatId]);
  const standalone = useStandaloneChatStore.getState();
  const shownEntryId = standalone.activeWorkEntryId;
  const shownChatId =
    shownEntryId === null
      ? null
      : (chats.worktreeChats[`${projectId}/${shownEntryId}`]?.activeTabId ??
        null);
  if (shownChatId === chatId) {
    const open =
      useBotOpenConversationsStore.getState().byBot[botId] ??
      NO_OPEN_BOT_CONVERSATIONS;
    const elsewhere = chatsPlacedElsewhereSet(projectId, shownEntryId);
    const order = open
      .filter(
        (item) =>
          item.chatId !== primaryChatId &&
          !(item.entryId === shownEntryId && elsewhere.has(item.chatId)),
      )
      .map((item) => item.chatId);
    if (!order.includes(chatId)) order.push(chatId);
    const index = order.indexOf(chatId);
    const left = index > 0 ? order[index - 1] : primaryChatId;
    const shownLeft =
      left !== undefined && left !== null
        ? await standalone.selectChat(left)
        : await standalone.selectWorkEntry(BOT_PRIMARY_SCOPE_ID);
    if (!shownLeft) return;
  }
  closeBotConversation(botId, chatId, waiting);
}

export function botStripShowsOnlyPrimary(
  projectId: string,
  entryId: string,
): boolean {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return false;
  const primaryChatId = primaryChatIdOf(projectId);
  const open =
    useBotOpenConversationsStore.getState().byBot[botId] ??
    NO_OPEN_BOT_CONVERSATIONS;
  if (open.some((item) => item.chatId !== primaryChatId)) return false;
  const chatGroup = shownBotPanelLayout(
    makeWorktreePanelKey(projectId, entryId),
  )?.groups.find((group) => group.groupId === DEFAULT_CHAT_GROUP_ID);
  return (chatGroup?.tabs ?? []).every((tab) => tab.kind === 'chat');
}

export async function closeBotConversationTabs(
  projectId: string,
  chatIds: readonly string[],
): Promise<void> {
  const standalone = useStandaloneChatStore.getState();
  const shownEntryId = standalone.activeWorkEntryId;
  const shownChatId =
    shownEntryId === null
      ? null
      : (useChatStore.getState().worktreeChats[`${projectId}/${shownEntryId}`]
          ?.activeTabId ?? null);
  const ordered = [
    ...chatIds.filter((chatId) => chatId !== shownChatId),
    ...chatIds.filter((chatId) => chatId === shownChatId),
  ];
  for (const chatId of ordered)
    await closeBotConversationTab(projectId, chatId);
}

export async function closeAllBotConversationTabs(
  projectId: string,
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return;
  const open =
    useBotOpenConversationsStore.getState().byBot[botId] ??
    NO_OPEN_BOT_CONVERSATIONS;
  const shownEntryId = useStandaloneChatStore.getState().activeWorkEntryId;
  const elsewhere = chatsPlacedElsewhereSet(projectId, shownEntryId);
  await closeBotConversationTabs(
    projectId,
    open
      .filter(
        (item) =>
          !(item.entryId === shownEntryId && elsewhere.has(item.chatId)),
      )
      .map((item) => item.chatId),
  );
}
