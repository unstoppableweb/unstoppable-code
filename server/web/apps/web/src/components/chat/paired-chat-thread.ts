'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';
import { useChatStore, useChatStoreApi } from '@canopy/app-state';
import {
  bindCloudChatThread,
  type CloudChatThread,
  type CloudChatThreadTarget,
} from '@canopy/app-state/core-cowork';
import {
  createPairedChatInvoker,
  PAIRED_CHAT_NOT_CONNECTED,
  PAIRED_CHAT_UPDATES_UNSUPPORTED,
} from '@/lib/remote-control-direct/chat-invoker';
import { projectWebCoreCloudChatMessages } from '@/lib/web-core-client/cloud-chat-threads';
import { usePageVisible } from './use-page-visible';
import type { PairedChats, PairedCore } from './use-paired-chats';

export interface PairedChatSource {
  readonly core: PairedCore;
  readonly chats: PairedChats;
  readonly sharesChats: boolean;
  serves(workspaceId: string): boolean;
}

export const PairedChatsContext = createContext<PairedChatSource | null>(null);

export const PairedChatUpdatingContext = createContext(true);

export function usePairedChatsServed(
  workspaceId: string | undefined,
): boolean | undefined {
  const source = useContext(PairedChatsContext);
  return source === null || workspaceId === undefined
    ? undefined
    : source.serves(workspaceId);
}

export function useRunningPairedChatIds(): readonly string[] {
  const summaries = useContext(PairedChatsContext)?.chats.summaries;
  return useMemo(
    () =>
      (summaries ?? []).flatMap(({ chatId, turnActive }) =>
        turnActive === true ? [chatId] : [],
      ),
    [summaries],
  );
}

interface Following {
  readonly thread: CloudChatThread | null;
  readonly updating: boolean;
  readonly running: boolean | null;
  readonly failure: string | null;
  readonly reason: string | undefined;
}

export interface PairedChatFollowing extends Following {
  readonly listed: boolean;
  readonly loading: boolean;
}

const NOT_READ: Following = {
  thread: null,
  updating: true,
  running: null,
  failure: null,
  reason: undefined,
};

const FAILED = "Couldn't load this chat.";
const OWN_SENTENCES: ReadonlySet<string> = new Set([
  PAIRED_CHAT_NOT_CONNECTED,
  PAIRED_CHAT_UPDATES_UNSUPPORTED,
]);

const STAYS_CLOSED = (): (() => void) => () => undefined;
const notFollowed = (): Following => NOT_READ;

export function followPairedChat({
  core,
  target,
  chatStore,
}: {
  readonly core: PairedCore;
  readonly target: CloudChatThreadTarget;
  readonly chatStore: ReturnType<typeof useChatStoreApi>;
}): {
  readonly subscribe: (changed: () => void) => () => void;
  readonly current: () => Following;
  readonly pageShown: (shown: boolean) => void;
} {
  let following = NOT_READ;
  let endStream = (): void => undefined;
  return {
    current: () => following,
    pageShown: (shown) => {
      following.thread?.setFollowing(shown);
      if (!shown) endStream();
    },
    subscribe: (changed) => {
      const change = (next: Partial<Following>): void => {
        if (following.thread === null) return;
        following = { ...following, ...next };
        changed();
      };
      const invoker = createPairedChatInvoker(core, (updating) => {
        if (following.updating !== updating) change({ updating });
      });
      const thread = bindCloudChatThread({
        invoker,
        target,
        chatStore,
        project: projectWebCoreCloudChatMessages,
        hostOwnsRuntime: true,
        failureText: (error) => {
          const text = error instanceof Error ? error.message : '';
          const own = OWN_SENTENCES.has(text);
          change({ reason: own ? undefined : text });
          return own ? text : FAILED;
        },
      });
      following = { ...NOT_READ, thread };
      endStream = invoker.endStream;
      const tell = (): void => {
        const running =
          thread.getSession() === undefined ? null : thread.isTurnRunning();
        const shown = chatStore.getState().threads[target.key];
        const unread = running === null ? following.failure : null;
        const failure = shown?.status === 'error' ? shown.error : unread;
        if (following.running !== running || following.failure !== failure)
          change({ running, failure });
      };
      const unsubscribe = [
        thread.subscribeTurnRunning(tell),
        thread.subscribeSession(tell),
        chatStore.subscribe(tell),
      ];
      return (): void => {
        for (const stop of unsubscribe) stop();
        thread.close();
        invoker.endStream();
        following = NOT_READ;
      };
    },
  };
}

export function usePairedChatThread(
  chatId: string | null | undefined,
  visible: boolean,
): PairedChatFollowing {
  const pageVisible = usePageVisible();
  const source = useContext(PairedChatsContext);
  const chatStore = useChatStoreApi();
  const core = source?.core ?? null;
  const refresh = source?.chats.refresh;
  const place = chatId ? (source?.chats.placeOf(chatId) ?? null) : null;
  const workspaceId = place?.workspaceId;
  const worktreeId = place?.worktreeId;
  const evicted = useChatStore((state) =>
    chatId ? state.threads[chatId]?.historyIncomplete === true : false,
  );
  const followed = useMemo(
    () =>
      core === null ||
      !visible ||
      !chatId ||
      workspaceId === undefined ||
      worktreeId === undefined
        ? null
        : {
            evicted,
            ...followPairedChat({
              core,
              target: { key: chatId, chatId, workspaceId, worktreeId },
              chatStore,
            }),
          },
    [core, visible, chatId, workspaceId, worktreeId, evicted, chatStore],
  );
  const following = useSyncExternalStore(
    followed?.subscribe ?? STAYS_CLOSED,
    followed?.current ?? notFollowed,
    notFollowed,
  );
  useEffect(() => {
    followed?.pageShown(pageVisible);
  }, [followed, pageVisible]);
  const { running, failure } = following;
  useEffect(() => {
    if (running !== null) refresh?.();
  }, [running, refresh]);
  return {
    ...following,
    reason: failure === FAILED ? following.reason : undefined,
    listed: place !== null,
    loading: place !== null && failure === null && running === null,
  };
}
