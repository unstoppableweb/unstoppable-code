import { getAllActiveSessionInfos } from '@canopy/core-runtime/node/agent/session';
import {
  readCommittedChatMetadata,
  readCommittedChatScope,
  type CommittedChatScope,
} from '../lib/committed-chat-scope';
import type { ForeignActivityOperation } from '@canopy/core-runtime/node/workspace/foreign-activity-ledger';
import { publishForeignChatActivity } from './foreign-activity-sources';

async function runsOnDaemon(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<boolean> {
  const [{ readStandaloneDaemonQueue }, { isChatScopeRefusal }] =
    await Promise.all([
      import('./standalone-chat-service'),
      import('../canopy-runtime/daemon-chat-session'),
    ]);
  try {
    const queue = await readStandaloneDaemonQueue({
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
    });
    return queue?.runningChatIds.has(chat.chatId) === true;
  } catch (error) {
    if (isChatScopeRefusal(error)) return false;
    throw error;
  }
}

export interface SavedChat {
  readonly tab: CommittedChatScope['tabsFile']['tabs'][number] | undefined;
  readonly runtime: CommittedChatScope['runtimeByChatId'][string] | undefined;
  readonly alive: boolean;
}

function savedChat(
  state: Pick<CommittedChatScope, 'tabsFile' | 'runtimeByChatId'>,
  operation: ForeignActivityOperation,
  chatId: string,
  runs: () => boolean,
): SavedChat {
  const runtime = state.runtimeByChatId[chatId];
  return {
    tab: state.tabsFile.tabs.find(({ id }) => id === chatId),
    runtime,
    alive:
      runtime?.queuedMessageIds.includes(operation.operationId) === true ||
      (runtime?.activeTurn?.userMessageId === operation.operationId && runs()),
  };
}

function runsInMain(
  operation: ForeignActivityOperation,
  chatId: string,
): boolean {
  return getAllActiveSessionInfos().some(
    (session): boolean =>
      session.projectId === operation.workspaceId &&
      session.worktreeId === operation.worktreeId &&
      session.chatId === chatId &&
      session.turnActive,
  );
}

export function savedChatInMain(
  state: Pick<CommittedChatScope, 'tabsFile' | 'runtimeByChatId'>,
  operation: ForeignActivityOperation,
  chatId: string,
): SavedChat {
  return savedChat(state, operation, chatId, () =>
    runsInMain(operation, chatId),
  );
}

function sameTurns(
  left: SavedChat['runtime'],
  right: SavedChat['runtime'],
): boolean {
  return (
    left?.status === right?.status &&
    left?.activeTurn?.userMessageId === right?.activeTurn?.userMessageId &&
    left?.queuedMessageIds.join() === right?.queuedMessageIds.join()
  );
}

const SAVED_CHAT_READS = 5;

export async function savedChatOnDaemon(
  operation: ForeignActivityOperation,
  chatId: string,
  current: () => boolean,
): Promise<SavedChat | null> {
  const scope = {
    projectId: operation.workspaceId,
    worktreeId: operation.worktreeId,
  };
  let state = await readCommittedChatScope(scope);
  if (!state || !current()) return null;
  let runs = runsInMain(operation, chatId);
  if (
    !runs &&
    state.runtimeByChatId[chatId]?.activeTurn?.userMessageId ===
      operation.operationId
  ) {
    runs = await runsOnDaemon({ ...scope, chatId });
    if (!current()) return null;
    state = await readCommittedChatScope(scope);
  }
  let published = false;
  for (let read = 1; ; read += 1) {
    if (!state || !current()) return null;
    const chat = savedChat(state, operation, chatId, () => runs);
    if ((chat.alive || published) && chat.tab && chat.runtime) {
      publishForeignChatActivity({
        ...scope,
        tabs: [chat.tab],
        runtimeByChatId: { [chatId]: chat.runtime },
        removedTabIds: [],
      });
      published = true;
    }
    if (!chat.alive || read >= SAVED_CHAT_READS) return chat;
    const newer = await readCommittedChatMetadata(scope);
    if (newer && sameTurns(newer.runtimeByChatId[chatId], chat.runtime))
      return chat;
    state = newer && (await readCommittedChatScope(scope));
  }
}
