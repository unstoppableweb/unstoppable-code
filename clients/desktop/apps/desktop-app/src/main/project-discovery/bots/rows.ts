import type {
  BotChatRow,
  BotTaskRow,
  BotsListTasksAction,
  BotsListTaskChatsAction,
} from '@canopy/desktop-shared/lib/bot-discovery';
import type {
  ChatStateSnapshot,
  CoworkWorkEntryData,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import { isBotPrimaryScopeTask, readBotPrimary } from '../../bots/primary-chat';
import { matchesChatFilters, projectChatRow } from '../chats-list';
import { workEntryBase, matchesTaskFilters } from '../tasks-list';
import { hasRunningChats, readTaskRuntimeSnapshot } from '../runtime-state';
import { DiscoveryError } from '../errors';
import { requireBot } from './registry';
import { readBotEntries } from './target';

/** Reuse metadata projection, never project authorization or mutation capability. */
export function botChatRow(
  botId: string,
  taskId: string,
  tab: PersistedChatTab,
  snapshot: ChatStateSnapshot,
): BotChatRow {
  const bot = requireBot(botId);
  // The Orchestrator's Primary too, while Bots are on (BOTS-20 slice 3).
  const role: BotChatRow['role'] =
    taskId === BOT_PRIMARY_SCOPE_ID && readBotPrimary(botId)?.chatId === tab.id
      ? 'primary'
      : undefined;
  const { projectId, ...row } = projectChatRow(
    bot.projectId,
    taskId,
    tab,
    snapshot,
  );
  void projectId;
  return {
    ...row,
    botId,
    ...(role ? { role } : {}),
    capabilities: {
      canRead: true,
      canSend: row.capabilities.canSend,
      canWatch: true,
      canSteerQueuedMessage: false,
      unavailableReason: 'Steering Orchestrator chats is not available yet.',
    },
  };
}

export function botTaskRow(
  botId: string,
  entry: CoworkWorkEntryData,
): BotTaskRow {
  const bot = requireBot(botId);
  const { projectId, ...row } = workEntryBase(bot.projectId, entry);
  void projectId;
  return { ...row, botId };
}

export async function listBotTaskRows(
  action: BotsListTasksAction,
): Promise<BotTaskRow[]> {
  const bot = requireBot(action.botId);
  assertRetained(action.retentionStates);
  const entries = await readBotEntries(bot.botId);
  const items: BotTaskRow[] = [];
  for (const entry of entries) {
    const base = workEntryBase(bot.projectId, entry);
    if (!matchesTaskFilters(action, base, 'cowork', entry.id)) continue;
    const snapshot = await readTaskRuntimeSnapshot(bot.projectId, entry.id);
    const chatIds = snapshot.tabsFile.tabs
      .filter((tab) => tab.kind !== 'file')
      .map((tab) => tab.id);
    const running = hasRunningChats(snapshot, chatIds);
    if (
      action.hasRunningChats !== undefined &&
      action.hasRunningChats !== running
    )
      continue;
    items.push({
      ...botTaskRow(bot.botId, entry),
      chatCount: chatIds.length,
      hasRunningChats: running,
    });
  }
  return items;
}

export async function listBotChatRows(
  action: BotsListTaskChatsAction,
): Promise<BotChatRow[]> {
  const bot = requireBot(action.botId);
  assertRetained(action.retentionStates);
  const entries = await readBotEntries(bot.botId);
  const homeOnly =
    action.taskId !== undefined &&
    isBotPrimaryScopeTask(bot.botId, action.taskId);
  const selected =
    action.taskId && !homeOnly
      ? entries.filter((entry) => entry.id === action.taskId)
      : homeOnly
        ? []
        : entries;
  if (action.taskId && !homeOnly && selected.length === 0)
    throw new DiscoveryError('not_found', 'Task was not found.');
  const items: BotChatRow[] = [];

  // A Bot's home chats: its Primary first, then the chat tabs a person added
  // beside it (owner decision 2026-12-03). The Orchestrator's home lists
  // only while Bots are on and the Primary is named (BOTS-20).
  const defaultBotHome =
    bot.kind === 'default' &&
    isBotPrimaryScopeTask(bot.botId, BOT_PRIMARY_SCOPE_ID);
  if (bot.kind === 'custom' || defaultBotHome) {
    const homeRows: BotChatRow[] = [];
    const snapshot = await readTaskRuntimeSnapshot(
      bot.projectId,
      BOT_PRIMARY_SCOPE_ID,
    );
    for (const tab of snapshot.tabsFile.tabs) {
      if (tab.kind === 'file') continue;
      const row = botChatRow(bot.botId, BOT_PRIMARY_SCOPE_ID, tab, snapshot);
      if (matchesChatFilters(action, row)) homeRows.push(row);
    }
    homeRows.sort(
      (left, right): number =>
        Number(right.role === 'primary') - Number(left.role === 'primary'),
    );
    items.push(...homeRows);
  }

  for (const entry of selected) {
    const snapshot = await readTaskRuntimeSnapshot(bot.projectId, entry.id);
    for (const tab of snapshot.tabsFile.tabs) {
      if (tab.kind === 'file') continue;
      const row = botChatRow(bot.botId, entry.id, tab, snapshot);
      if (matchesChatFilters(action, row)) items.push(row);
    }
  }
  return items;
}

function assertRetained(states: readonly string[]): void {
  if (states.includes('archived'))
    throw new DiscoveryError(
      'unsupported_filter',
      'Archived bot listing is not supported.',
    );
}
