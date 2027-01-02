import {
  withChatAddressChangedInstruction,
  type ChatForkAddress,
} from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import {
  type CopiedChatFiles,
  type CopiedChatTab,
  stripPendingBind,
} from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { CoreChatScopeReturning } from '@canopy/protocol/canopy-core';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { keepFor } from './chat-host-bundle';
import { projectChatAddress } from './chat-host-fork';
import { withWorktreeRelocationInstruction } from './chat-host-worktree-fork';

type ChatFiles = Pick<
  Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  'tabsFile' | 'archivesFile'
>;
type StoredTab = ChatFiles['tabsFile']['tabs'][number];
type ReturningChat = CoreChatScopeReturning['chats'][number];

export interface ReturningPlace {
  readonly projectId: string;
  readonly from: string;
  readonly to: string;
}

function chatAddress(
  projectId: string,
  taskId: string,
  chatId: string,
): ChatForkAddress {
  const botId = botIdForProjectId(projectId);
  return botId !== null
    ? { botId, taskId, chatId }
    : projectChatAddress(projectId, taskId, chatId);
}

function returningTab(
  tab: StoredTab,
  change: ReturningChat | undefined,
  place: ReturningPlace,
  keep: (tab: StoredTab) => StoredTab,
): CopiedChatTab {
  const next: StoredTab = { ...tab };
  if (change?.readOnly !== undefined) next.readOnly = change.readOnly;
  if (change?.readOnly === true) {
    delete next.sdkSessionId;
    delete next.claudeForkSessionOnNextSend;
    delete next.providerSessions;
    delete next.providerSwitchSeedPending;
    delete next.staleSessionDetected;
  }
  if (change?.sdkSessionId !== undefined)
    next.sdkSessionId = change.sdkSessionId;
  if (change?.claudeForkSessionOnNextSend)
    next.claudeForkSessionOnNextSend = true;
  if (change?.moved)
    next.pendingSystemInstructions = withChatAddressChangedInstruction(
      withWorktreeRelocationInstruction(
        next.pendingSystemInstructions,
        change.moved.from,
        change.moved.to,
      ),
      chatAddress(place.projectId, place.to, tab.id),
      chatAddress(place.projectId, place.from, tab.id),
    );
  return stripPendingBind(keep(next));
}

export function returningChatFiles(
  state: ChatFiles,
  returning: CoreChatScopeReturning,
  place: ReturningPlace,
): CopiedChatFiles | undefined {
  const { tabs } = state.tabsFile;
  const { archived } = state.archivesFile;
  const chats = new Map(returning.chats.map((chat) => [chat.chatId, chat]));
  const archives = new Map(
    returning.archives.map((chat) => [chat.chatId, chat]),
  );
  const archivedIds = new Set(archived.map((entry) => entry.tab.id));
  if (
    chats.size !== tabs.length ||
    tabs.some((tab) => !chats.has(tab.id)) ||
    [...archives.keys()].some((chatId) => !archivedIds.has(chatId))
  )
    return undefined;
  const keep = keepFor(returning.mcpChoices);
  return {
    tabsFile: {
      ...state.tabsFile,
      tabs: tabs.map((tab) =>
        returningTab(tab, chats.get(tab.id), place, keep),
      ),
    },
    archivesFile: {
      ...state.archivesFile,
      archived: archived.map((entry) => ({
        ...entry,
        tab: returningTab(entry.tab, archives.get(entry.tab.id), place, keep),
      })),
    },
  };
}
