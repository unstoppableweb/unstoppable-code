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
//   when the snapshot goes stale or the worktree's chats stream (at most
//   twice a second), so chats the desktop already had appear, not a new one.
//   Each worktree has at most one read in flight and one queued behind it
//   (CAN-9460): a full snapshot is costly on the computer, and unbounded
//   re-reads during a long stream ran its main process out of memory;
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
import type {
  RemoteControlChatMessageView,
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';

const STREAM_REFRESH_MS = 500;
/**
 * How long a worktree read may hold its slot. The transport rejects pending
 * reads when the session closes but sets no deadline of its own, so a read
 * stuck on the computer would otherwise block that worktree's refreshes for
 * the rest of the session. Well above a normal read; a late result is
 * dropped, and the computer may briefly run the old read and the next one.
 */
const WORKTREE_READ_TIMEOUT_MS = 30_000;

/** Rejects after `ms`; the read keeps running and its result is dropped. */
function withReadTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('The worktree chat read timed out.')),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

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
}

interface WorktreeKey {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

function keyOf(worktree: WorktreeKey): string {
  return `${worktree.workspaceLocalId}|${worktree.worktreeLocalId}`;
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
  /** Refreshes a worktree's chat rows through its read slot. */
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
    const watched = new Map<string, WorktreeKey>();
    const update = (
      change: (current: ChatProjection) => ChatProjection,
    ): void => {
      if (cancelled) return;
      setProjection((current) =>
        change(
          current !== null && current.child === child && current.epoch === epoch
            ? current
            : { child, epoch, summaries: {}, messages: {} },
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
    const worktree = (target: WorktreeKey): void => {
      const key = keyOf(target);
      watched.set(key, target);
      const running = slots.get(key);
      if (running !== undefined) {
        running.again = true;
        return;
      }
      const slot = { again: false };
      slots.set(key, slot);
      void withReadTimeout(readRows(target), WORKTREE_READ_TIMEOUT_MS)
        .then((rows) => {
          update((current) => ({
            ...current,
            summaries: { ...current.summaries, [key]: rows },
          }));
        })
        .catch(() => undefined)
        .finally(() => {
          if (slots.get(key) === slot) slots.delete(key);
          if (slot.again && !cancelled) worktree(target);
        });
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
    const refreshWatched = (): void => {
      for (const target of watched.values()) worktree(target);
    };
    // A stream refreshes only the worktrees that streamed in the window. A
    // change it causes elsewhere (a chat registered, a turn ending, a chat
    // moved) arrives as a stale push, which refreshes every watched worktree.
    const streamed = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stopStale = child.subscribe('session.snapshot-stale', refreshWatched);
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
          if (target !== undefined) worktree(target);
        }
      }, STREAM_REFRESH_MS);
    });
    readerRef.current = { worktree, history };
    return (): void => {
      cancelled = true;
      readerRef.current = null;
      stopStale();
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
      const reader = readerRef.current;
      if (reader === null || target === undefined) return false;
      if (
        scope === 'worktree' &&
        target.workspaceLocalId !== undefined &&
        target.worktreeLocalId !== undefined
      ) {
        reader.worktree({
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId: target.worktreeLocalId,
        });
        return true;
      }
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
      if (
        state === null ||
        !served ||
        projection === null ||
        projection.child !== child ||
        projection.epoch !== epoch
      )
        return state;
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
      };
    },
    [served, projection, child, epoch],
  );

  return useMemo(() => ({ project, request }), [project, request]);
}
