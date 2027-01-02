import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  provisionalTurnIds,
  turnMessages,
} from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import type {
  ChatTurnLaunchAttemptRecord,
  ChatTurnRunOutcome,
} from './chat-host-ports';
import type {
  PersistedChatMessage,
  PersistedChatTab,
} from './voice-chat-reads';

interface ChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonServedChats {
  readonly repository: () => ChatStateV2Repository | undefined;
  readonly dispatchingUserMessageId: (target: ChatTarget) => string | undefined;
}

export interface DaemonChatRunEnd {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly outcome: ChatTurnRunOutcome;
  readonly transcriptIncomplete?: true;
  readonly markedBefore?: true;
}

type RunEndListener = (end: DaemonChatRunEnd) => void;

export function createDaemonChatRunEnds(): {
  tell(
    scope: DaemonChatRunEnd['scope'],
    record: ChatTurnLaunchAttemptRecord | undefined,
  ): void;
  readonly listen: (listener: RunEndListener) => () => void;
} {
  const listeners = new Set<RunEndListener>();
  return {
    tell: ({ projectId, worktreeId }, record): void => {
      if (record?.state !== 'ended' || record.outcome === undefined) return;
      const { chatId, messageId, outcome, transcriptIncomplete, claim } =
        record;
      for (const listener of [...listeners])
        try {
          listener({
            scope: { projectId, worktreeId },
            chatId,
            messageId,
            outcome,
            ...(transcriptIncomplete && { transcriptIncomplete }),
            ...(claim?.markedBefore && { markedBefore: true }),
          });
        } catch {}
    },
    listen: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

interface ServedRoot {
  chats?: DaemonServedChats;
  readonly listeners: Set<RunEndListener>;
}

const roots = new Map<string, ServedRoot>();

function rootOf(dataRoot: string): ServedRoot {
  const root = roots.get(dataRoot) ?? { listeners: new Set<RunEndListener>() };
  roots.set(dataRoot, root);
  return root;
}

function dropUnused(dataRoot: string, root: ServedRoot): void {
  if (!root.chats && root.listeners.size === 0) roots.delete(dataRoot);
}

export function serveDaemonChats(
  dataRoot: string,
  chats: DaemonServedChats,
): { readonly ended: RunEndListener; readonly release: () => void } {
  const root = rootOf(dataRoot);
  root.chats = chats;
  return {
    ended: (end): void => {
      if (root.chats !== chats) return;
      for (const listener of [...root.listeners]) listener(end);
    },
    release: (): void => {
      if (root.chats === chats) delete root.chats;
      dropUnused(dataRoot, root);
    },
  };
}

export function daemonServedChats(
  dataRoot: string,
): DaemonServedChats | undefined {
  return roots.get(dataRoot)?.chats;
}

export function onDaemonChatRunEnded(
  dataRoot: string,
  listener: RunEndListener,
): () => void {
  const root = rootOf(dataRoot);
  root.listeners.add(listener);
  return (): void => {
    root.listeners.delete(listener);
    dropUnused(dataRoot, root);
  };
}

export interface DaemonServedTurn {
  readonly tab: PersistedChatTab | undefined;
  readonly opening: PersistedChatMessage | undefined;
  readonly replies: readonly PersistedChatMessage[];
}

export async function readServedTurn(
  chats: DaemonServedChats,
  target: ChatTarget,
  userMessageId: string,
): Promise<DaemonServedTurn> {
  const repository = chats.repository();
  if (!repository) throw new Error('The daemon chat host is not running.');
  const { chatId } = target;
  const opens = ({ id, role }: PersistedChatMessage): boolean =>
    role === 'user' && id === userMessageId;
  const {
    value: { tab, provisional },
    messages,
  } = await repository.readTranscriptTail(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    chatId,
    { chatIds: [chatId], pageOnly: true },
    {
      fromState: (state) => ({
        tab:
          state.tabsFile.tabs.find(({ id }) => id === chatId) ??
          state.archivesFile.archived.find((entry) => entry.tab.id === chatId)
            ?.tab,
        provisional: provisionalTurnIds(
          state,
          chatId,
          chats.dispatchingUserMessageId(target),
        ),
      }),
      reachedStart: (_value, page) => page.some(opens),
    },
  );
  return {
    tab,
    opening: messages.find(opens),
    replies: turnMessages(messages, userMessageId, provisional) ?? [],
  };
}
