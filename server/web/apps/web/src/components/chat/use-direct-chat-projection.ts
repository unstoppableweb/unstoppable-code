'use client';

// ---------------------------------------------------------------------------
// A directly controlled computer's chat tabs and transcripts (CAN-5985).
//
// The web worktree view lists a worktree's chats from the shell state's
// `chatSummaries` and seeds a chat's transcript from `chatMessages`; it asks
// for both with `portal.state.request` (scope `worktree`, then `chat`). A
// Portal session answers those from Portal's projection. Here the computer's
// own client answers them:
//
// - a worktree's chats from a scoped `session.snapshot` with
//   `includeChatSummaries` (the desktop lists the worktree's tabs), re-read
//   once the snapshot's stale pushes go quiet or while the worktree's chats
//   stream (at most every two seconds), so chats the desktop already had
//   appear, not a new one. Each worktree has at most one read in flight and
//   one queued behind it (CAN-9460): every scoped snapshot is a full sidebar
//   read on the computer, and re-reading on every push and stream tick kept
//   its main process busy for as long as the tab was open;
// - a chat's transcript from `chat.history`, for worktree and standalone
//   chats.
//
// Nothing is kept across a reconnect: every opening is its own epoch.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteControlChatHistoryChunk,
  RemoteControlChatMessage,
} from '@canopy/protocol/remote-control/shell';
import {
  worktreeChatListKey,
  type RemoteControlChatMessageView,
  type RemoteControlChatSummaryEntity,
  type RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import {
  COMPUTER_CHANGE_MAX_WAIT_MS,
  COMPUTER_CHANGE_QUIET_MS,
  createQuietRefresh,
  WORKTREE_READ_TIMEOUT_MS,
  withReadTimeout,
} from '@/lib/remote-control-direct/computer-refresh';

const STREAM_REFRESH_MS = 2_000;

interface ChatProjection {
  readonly child: CanopyClient;
  readonly epoch: number;
  /** Each requested worktree's chat rows, by `workspace|worktree`. */
  readonly summaries: Readonly<
    Record<string, readonly RemoteControlChatSummaryEntity[]>
  >;
  /** Each requested chat's transcript, by chat id. */
  readonly messages: Readonly<
    Record<string, readonly RemoteControlChatMessageView[]>
  >;
  /** Whether each requested worktree's chat read landed, by `workspace|worktree`. */
  readonly lists: Readonly<Record<string, 'loaded' | 'failed'>>;
}

const NO_LISTS: Readonly<Record<string, 'loaded' | 'failed'>> = {};

interface WorktreeKey {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

function keyOf(worktree: WorktreeKey): string {
  return worktreeChatListKey(
    worktree.workspaceLocalId,
    worktree.worktreeLocalId,
  );
}

function messageView(
  chunk: RemoteControlChatHistoryChunk,
  message: RemoteControlChatMessage,
): RemoteControlChatMessageView {
  return {
    scope: chunk.scope === 'standalone' ? 'standalone' : 'worktree',
    localChatId: message.chatId,
    localMessageId: message.messageId,
    ...(chunk.workspaceLocalId === undefined
      ? {}
      : { workspaceLocalId: chunk.workspaceLocalId }),
    ...(chunk.worktreeLocalId === undefined
      ? {}
      : { worktreeLocalId: chunk.worktreeLocalId }),
    role: message.role,
    status: message.status,
    content: message.text,
    occurredAt: new Date(message.createdAtMs).toISOString(),
    ...(message.presentationOrder === undefined
      ? {}
      : { presentationOrder: message.presentationOrder }),
    ...(message.parts === undefined ? {} : { parts: message.parts }),
    ...(message.hasAgentActivity === true ? { hasAgentActivity: true } : {}),
  };
}

interface ChatReader {
  /** Watches a worktree and reads its chat rows through its read slot. */
  readonly worktree: (worktree: WorktreeKey) => void;
  readonly history: (
    target: Readonly<Record<string, string | undefined>>,
  ) => Promise<void>;
}

export interface DirectChatProjection {
  readonly project: (
    state: RemoteControlSessionShellState | null,
  ) => RemoteControlSessionShellState | null;
  /**
   * Serves a worktree or chat state request; returns whether it did. The
   * request's rows land in the projected state once read.
   */
  readonly request: (
    scope: unknown,
    target: Readonly<Record<string, string | undefined>> | undefined,
  ) => boolean;
}

export function useDirectChatProjection(input: {
  readonly child: CanopyClient | null;
  readonly open: boolean;
  readonly epoch: number;
  /** The base shell state, for a standalone chat's Work Entry. */
  readonly base: RemoteControlSessionShellState | null;
}): DirectChatProjection {
  const { child, open, epoch, base } = input;
  const served = open && child !== null;
  const [projection, setProjection] = useState<ChatProjection | null>(null);
  const readerRef = useRef<ChatReader | null>(null);
  // Every worktree the shell asked for, and the last one. The shell asks for
  // each once per page, so they outlive a connection: a new connection reads
  // the last one at once and the rest in one quiet pass, or their chats would
  // stay unread (and their panes loading) after a reconnect.
  // Both belong to one computer: its client outlives reconnects, and another
  // computer's worktrees are not read here.
  const openedRef = useRef(new Map<string, WorktreeKey>());
  const lastWorktreeRef = useRef<WorktreeKey | null>(null);
  const openedForRef = useRef<CanopyClient | null>(null);
  const baseRef = useRef(base);
  useEffect(() => {
    baseRef.current = base;
  }, [base]);

  useEffect(() => {
    if (!served || child === null) {
      readerRef.current = null;
      return undefined;
    }
    let cancelled = false;
    if (openedForRef.current !== child) {
      // Another computer. The last request may already be for this one (it
      // can arrive before this effect), so only it carries over.
      openedForRef.current = child;
      const last = lastWorktreeRef.current;
      openedRef.current = new Map(last === null ? [] : [[keyOf(last), last]]);
    }
    const watched = openedRef.current;
    const update = (
      change: (current: ChatProjection) => ChatProjection,
    ): void => {
      if (cancelled) return;
      setProjection((current) =>
        change(
          current !== null && current.child === child && current.epoch === epoch
            ? current
            : { child, epoch, summaries: {}, messages: {}, lists: {} },
        ),
      );
    };
    const readRows = async (
      target: WorktreeKey,
    ): Promise<RemoteControlChatSummaryEntity[]> => {
      const snapshot = await child.query('session.snapshot', {
        includeChatSummaries: true,
        workspaceLocalId: target.workspaceLocalId,
        worktreeLocalId: target.worktreeLocalId,
      });
      return snapshot.chatSummaries.flatMap((summary) =>
        summary.scope === 'worktree' &&
        summary.workspaceLocalId === target.workspaceLocalId &&
        summary.worktreeLocalId === target.worktreeLocalId
          ? [{ ...summary, scope: 'worktree' }]
          : [],
      );
    };
    // One read slot per worktree, present while its read runs. A refresh
    // while one runs sets `again`, and one more read starts once it settles
    // either way, so every refresh gets a read that began after it, reads
    // land in request order, and a burst costs at most two reads. A failed
    // read frees the slot without retrying. The slots live in this effect,
    // which re-runs only with a new session or epoch; `cancelled` stops a
    // previous run's reads from landing or queueing another.
    const slots = new Map<string, { again: boolean }>();
    const readWorktree = (target: WorktreeKey): void => {
      const key = keyOf(target);
      const running = slots.get(key);
      if (running !== undefined) {
        running.again = true;
        return;
      }
      const slot = { again: false };
      slots.set(key, slot);
      // A read after a failure is loading again, not still failed.
      update((current) => {
        if (current.lists[key] !== 'failed') return current;
        const lists = Object.fromEntries(
          Object.entries(current.lists).filter(([listed]) => listed !== key),
        );
        return { ...current, lists };
      });
      void withReadTimeout(readRows(target), WORKTREE_READ_TIMEOUT_MS)
        .then((rows) => {
          update((current) => ({
            ...current,
            summaries: { ...current.summaries, [key]: rows },
            lists: { ...current.lists, [key]: 'loaded' },
          }));
        })
        // A failed refresh keeps rows already read; only a worktree with
        // none says its chats couldn't load.
        .catch(() => {
          update((current) =>
            current.lists[key] === 'loaded'
              ? current
              : { ...current, lists: { ...current.lists, [key]: 'failed' } },
          );
        })
        .finally(() => {
          if (slots.get(key) === slot) slots.delete(key);
          if (slot.again && !cancelled) readWorktree(target);
        });
    };
    const worktree = (target: WorktreeKey): void => {
      watched.set(keyOf(target), target);
      readWorktree(target);
    };
    const history = async (
      target: Readonly<Record<string, string | undefined>>,
    ): Promise<void> => {
      const worktreeChat = target.chatLocalId;
      const standaloneChat = target.standaloneChatLocalId;
      let chunk: RemoteControlChatHistoryChunk | null = null;
      if (
        worktreeChat !== undefined &&
        target.workspaceLocalId !== undefined &&
        target.worktreeLocalId !== undefined
      ) {
        chunk = await child.query('chat.history', {
          scope: 'worktree',
          chatId: worktreeChat,
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId: target.worktreeLocalId,
          before: null,
        });
      } else if (standaloneChat !== undefined) {
        const chat = baseRef.current?.standaloneChats.find(
          (candidate) => candidate.localId === standaloneChat,
        );
        if (chat?.workEntryId === undefined) return;
        chunk = await child.query('chat.history', {
          scope: 'standalone',
          chatId: standaloneChat,
          workspaceLocalId: chat.projectLocalId,
          worktreeLocalId: chat.workEntryId,
          before: null,
        });
      }
      if (chunk === null) return;
      const read = chunk;
      const views = read.messages.map((message) => messageView(read, message));
      update((current) => ({
        ...current,
        messages: { ...current.messages, [read.chatId]: views },
      }));
    };
    // Every worktree this tab opened, because the shell asks for each one
    // only once per page and could not ask again on return. Their reads are
    // cheap on the computer only because its sidebar read is shared and
    // paced (`paced-fresh-read.ts` on the desktop).
    const refreshWatched = (): void => {
      for (const target of watched.values()) readWorktree(target);
    };
    // A stream refreshes only the worktrees that streamed in the window. A
    // change it causes elsewhere (a chat registered, a turn ending, a chat
    // moved) arrives as a stale push, which refreshes every watched worktree
    // once the pushes go quiet.
    const streamed = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const quiet = createQuietRefresh(refreshWatched, {
      quietMs: COMPUTER_CHANGE_QUIET_MS,
      maxWaitMs: COMPUTER_CHANGE_MAX_WAIT_MS,
    });
    const stopStale = child.subscribe('session.snapshot-stale', quiet.request);
    const stopStreaming = child.subscribe('chat.message', (event) => {
      const key =
        event.workspaceLocalId === undefined ||
        event.worktreeLocalId === undefined
          ? null
          : keyOf({
              workspaceLocalId: event.workspaceLocalId,
              worktreeLocalId: event.worktreeLocalId,
            });
      if (key === null || !watched.has(key)) return;
      streamed.add(key);
      timer ??= setTimeout(() => {
        timer = null;
        const keys = [...streamed];
        streamed.clear();
        for (const streamedKey of keys) {
          const target = watched.get(streamedKey);
          if (target !== undefined) readWorktree(target);
        }
      }, STREAM_REFRESH_MS);
    });
    readerRef.current = { worktree, history };
    if (lastWorktreeRef.current !== null) worktree(lastWorktreeRef.current);
    if (watched.size > 1) quiet.request();
    return (): void => {
      cancelled = true;
      readerRef.current = null;
      stopStale();
      quiet.cancel();
      stopStreaming();
      if (timer !== null) clearTimeout(timer);
      streamed.clear();
      slots.clear();
    };
  }, [served, child, epoch]);

  const request = useCallback(
    (
      scope: unknown,
      target: Readonly<Record<string, string | undefined>> | undefined,
    ): boolean => {
      if (target === undefined) return false;
      const reader = readerRef.current;
      if (
        scope === 'worktree' &&
        target.workspaceLocalId !== undefined &&
        target.worktreeLocalId !== undefined
      ) {
        const worktree = {
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId: target.worktreeLocalId,
        };
        // Recorded before the reader exists, so the reader's first run
        // reads a worktree asked for in the same commit it opened.
        openedRef.current.set(keyOf(worktree), worktree);
        lastWorktreeRef.current = worktree;
        if (reader === null) return false;
        reader.worktree(worktree);
        return true;
      }
      if (reader === null) return false;
      if (scope === 'chat') {
        void reader.history(target).catch(() => undefined);
        return true;
      }
      return false;
    },
    [],
  );

  const project = useCallback(
    (
      state: RemoteControlSessionShellState | null,
    ): RemoteControlSessionShellState | null => {
      if (state === null || !served) return state;
      // Every worktree's chats are read when it opens, so a worktree with
      // no read yet is still loading (`worktreeChatLists`).
      if (
        projection === null ||
        projection.child !== child ||
        projection.epoch !== epoch
      )
        return { ...state, worktreeChatLists: NO_LISTS };
      const scoped = new Set(Object.keys(projection.summaries));
      return {
        ...state,
        chatSummaries: [
          ...state.chatSummaries.filter(
            (summary) =>
              summary.scope !== 'worktree' ||
              summary.workspaceLocalId === undefined ||
              summary.worktreeLocalId === undefined ||
              !scoped.has(
                keyOf({
                  workspaceLocalId: summary.workspaceLocalId,
                  worktreeLocalId: summary.worktreeLocalId,
                }),
              ),
          ),
          ...Object.values(projection.summaries).flat(),
        ],
        chatMessages: [
          ...state.chatMessages,
          ...Object.values(projection.messages).flat(),
        ],
        worktreeChatLists: projection.lists,
      };
    },
    [served, projection, child, epoch],
  );

  return useMemo(() => ({ project, request }), [project, request]);
}
