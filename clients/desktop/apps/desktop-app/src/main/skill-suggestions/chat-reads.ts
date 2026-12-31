import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import {
  chatMessages,
  readOnChatDaemon,
} from '../canopy-runtime/daemon-chat-history-reads';
import { readCommittedChatTurns } from '../lib/committed-chat-scope';

export interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface ListedChat {
  readonly chatId: string;
  readonly lastActivityAt: number;
}

const isTerminalMode = (interfaceMode: string | null | undefined): boolean =>
  interfaceMode === 'claude-code' || interfaceMode === 'auto';

const wireScope = ({
  projectId,
  worktreeId,
}: ChatScope): { workspaceId: string; worktreeId: string } => ({
  workspaceId: projectId,
  worktreeId,
});

export async function listChats(
  scope: ChatScope,
  isAllowed: () => boolean,
): Promise<{
  live: ListedChat[];
  archivedChatIds: string[];
}> {
  const { live, archivedChatIds } = await readOnChatDaemon(
    'core.chat.directory.list',
    (client) =>
      client.query('core.chat.directory.list', { scope: wireScope(scope) }),
    isAllowed,
  );
  return {
    live: live.map(({ chatId, lastActivityAt, createdAt }) => ({
      chatId,
      lastActivityAt: Date.parse(lastActivityAt ?? createdAt ?? ''),
    })),
    archivedChatIds,
  };
}

export async function liveTerminalChatIds(
  scope: ChatScope,
  isAllowed: () => boolean,
): Promise<ReadonlySet<string>> {
  const { tabs } = await readOnChatDaemon(
    'core.chat.snapshot.get',
    (client) =>
      client.query('core.chat.snapshot.get', { scope: wireScope(scope) }),
    isAllowed,
  );
  return new Set(
    tabs.items
      .filter(({ settings }) => isTerminalMode(settings?.interfaceMode))
      .map(({ chatId }) => chatId),
  );
}

export async function archivedNativeChats(
  scope: ChatScope,
): Promise<ListedChat[]> {
  const committed = await readCommittedChatTurns(scope);
  if (!committed) throw new Error('The archived chats are not migrated yet.');
  return committed.archivedTabs
    .filter((tab) => tab.kind !== 'file' && !isTerminalMode(tab.interfaceMode))
    .map((tab) => ({
      chatId: tab.id,
      lastActivityAt:
        tab.transcript?.lastMessageAt ?? Date.parse(tab.createdAt),
    }));
}

export const readChatMessages = (
  {
    chatId,
    ...scope
  }: ChatScope & {
    readonly chatId: string;
  },
  isAllowed: () => boolean,
): AsyncIterable<PersistedChatMessage> =>
  chatMessages({ ...wireScope(scope), chatId }, {}, isAllowed);
