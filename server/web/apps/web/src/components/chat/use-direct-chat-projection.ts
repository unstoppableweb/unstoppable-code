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
//   twice a second), so chats the desktop already had appear, not a new one;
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
  readonly worktree: (worktree: WorktreeKey) => Promise<void>;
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
    const worktree = async (target: WorktreeKey): Promise<void> => {
      watched.set(keyOf(target), target);
      const snapshot = await child.query('session.snapshot', {
        includeChatSummaries: true,
        workspaceLocalId: target.workspaceLocalId,
        worktreeLocalId: target.worktreeLocalId,
      });
      const rows: RemoteControlChatSummaryEntity[] =
        snapshot.chatSummaries.flatMap((summary) =>
          summary.scope === 'worktree' &&
          summary.workspaceLocalId === target.workspaceLocalId &&
          summary.worktreeLocalId === target.worktreeLocalId
            ? [{ ...summary, scope: 'worktree' }]
            : [],
        );
      update((current) => ({
        ...current,
        summaries: { ...current.summaries, [keyOf(target)]: rows },
      }));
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
      for (const target of watched.values())
        void worktree(target).catch(() => undefined);
    };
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
      timer ??= setTimeout(() => {
        timer = null;
        refreshWatched();
      }, STREAM_REFRESH_MS);
    });
    readerRef.current = { worktree, history };
    return (): void => {
      cancelled = true;
      readerRef.current = null;
      stopStale();
      stopStreaming();
      if (timer !== null) clearTimeout(timer);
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
        void reader
          .worktree({
            workspaceLocalId: target.workspaceLocalId,
            worktreeLocalId: target.worktreeLocalId,
          })
          .catch(() => undefined);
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
