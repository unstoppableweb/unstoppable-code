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
//   chats. A Cowork (standalone) chat's view reads only that transcript, not
//   the live chat store, so each Cowork chat this tab opened is read again
//   while it streams and when the computer's state changes (CAN-9882), through
//   one read slot per chat like a worktree's.
// - the selected Cowork chat's model catalog from its own scoped snapshot,
//   independently of transcript and sidebar refreshes.
//
// Rows are not kept across a reconnect: every opening is its own epoch.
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
  rememberRecentWorktree,
  WORKTREE_READ_TIMEOUT_MS,
  withReadTimeout,
} from '@/lib/remote-control-direct/computer-refresh';
import { useDirectCoworkCatalog } from './use-direct-cowork-catalog';
import { withoutPersistent } from '@/lib/remote-control/ordinary-model-catalog';

const STREAM_REFRESH_MS = 2_000;

function ordinarySummary(
  row: RemoteControlChatSummaryEntity,
): RemoteControlChatSummaryEntity {
  const availableModels =
    row.availableModels && withoutPersistent(row.availableModels);
  return availableModels === row.availableModels
    ? row
    : { ...row, availableModels };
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
  /** Reads a worktree chat's transcript. */
  readonly history: (
    target: Readonly<Record<string, string | undefined>>,
  ) => Promise<void>;
  /** Watches a Cowork chat and reads its transcript through its read slot. */
  readonly cowork: (chatId: string) => void;
  readonly resumeCowork: () => void;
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
  readonly selectedCoworkChatId: string | undefined;
  readonly persistentServed: boolean;
}): DirectChatProjection {
  const { child, open, epoch, base, selectedCoworkChatId, persistentServed } =
    input;
  const served = open && child !== null;
  const [projection, setProjection] = useState<ChatProjection | null>(null);
  const coworkRows = base?.standaloneChats;
  const selectedCowork = useMemo(
    () =>
      selectedCoworkChatId === undefined
        ? undefined
        : coworkRows?.find(
            (row) => row.localId === selectedCoworkChatId && !row.archived,
          ),
    [coworkRows, selectedCoworkChatId],
  );
  const coworkCatalog = useDirectCoworkCatalog(
    child,
    open && persistentServed,
    epoch,
    selectedCowork,
  );
  const focusedCoworkRows = useMemo(
    () =>
      selectedCowork !== undefined &&
      coworkCatalog !== undefined &&
      coworkCatalog !== selectedCowork.availableModels
        ? coworkRows?.map((row) =>
            row === selectedCowork
              ? { ...row, availableModels: coworkCatalog }
              : row,
          )
        : undefined,
    [selectedCowork, coworkCatalog, coworkRows],
  );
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
  // Every Cowork chat this tab opened on that computer. The shell asks for a
  // chat's transcript once per session, so a new connection reads them again.
  const coworkRef = useRef(new Set<string>());
  const baseRef = useRef(base);
  useEffect(() => {
    baseRef.current = base;
    readerRef.current?.resumeCowork();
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
      coworkRef.current = new Set();
    }
    const watched = openedRef.current;
    const coworkChats = coworkRef.current;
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
    let generation = 0;
    const withProof = new Set<string>();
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
      const started = generation;
      void withReadTimeout(readRows(target), WORKTREE_READ_TIMEOUT_MS)
        .then((rows) => {
          if (!persistentServed || started !== generation)
            rows = rows.map(ordinarySummary);
          else if (
            rows.some((row) =>
              row.availableModels?.some(
                (model) => model.codexPersistentAvailable,
              ),
            )
          )
            withProof.add(key);
          else withProof.delete(key);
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
    const showHistory = (read: RemoteControlChatHistoryChunk): void => {
      const views = read.messages.map((message) => messageView(read, message));
      update((current) => ({
        ...current,
        messages: { ...current.messages, [read.chatId]: views },
      }));
    };
    const history = async (
      target: Readonly<Record<string, string | undefined>>,
    ): Promise<void> => {
      if (
        target.chatLocalId === undefined ||
        target.workspaceLocalId === undefined ||
        target.worktreeLocalId === undefined
      )
        return;
      showHistory(
        await child.query('chat.history', {
          scope: 'worktree',
          chatId: target.chatLocalId,
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId: target.worktreeLocalId,
          before: null,
        }),
      );
    };
    // Where a Cowork chat is listed in the current shell rows, or null for
    // an archived chat.
    const listedAt = (
      chatId: string,
    ): {
      readonly workspaceLocalId: string | undefined;
      readonly worktreeLocalId: string;
    } | null => {
      const chat = baseRef.current?.standaloneChats.find(
        (candidate) => candidate.localId === chatId,
      );
      return chat?.workEntryId === undefined
        ? null
        : {
            workspaceLocalId: chat.projectLocalId,
            worktreeLocalId: chat.workEntryId,
          };
    };
    // A Cowork chat's transcript, read where the chat is listed when the read
    // starts, with that place to check when it lands.
    const readCoworkHistory = async (
      chatId: string,
    ): Promise<{
      readonly chunk: RemoteControlChatHistoryChunk;
      readonly at: NonNullable<ReturnType<typeof listedAt>>;
    } | null> => {
      const listed = listedAt(chatId);
      if (listed === null) return null;
      const chunk = await child.query('chat.history', {
        scope: 'standalone',
        chatId,
        ...listed,
        before: null,
      });
      return { chunk, at: listed };
    };
    // One read slot per Cowork chat, as for a worktree: the shell's ask and
    // every re-read share it. A failed read keeps the rows already shown.
    const chatSlots = new Map<string, { again: boolean }>();
    const pendingCowork = new Set<string>();
    // The newest Cowork read issued for each chat in this session. The read
    // timeout frees a slot without stopping its query, so a read can still
    // answer after a newer one started or landed. A result is shown only if
    // its read is still the newest for its chat and the chat is still listed
    // where it was read; `update` drops it after this session ends.
    const newestRead = new Map<string, number>();
    let readCount = 0;
    // The Cowork chats opened or streamed most recently, the only ones a
    // stale push re-reads (as many as the worktrees an unscoped change
    // re-reads), so chats opened long ago cost the computer no reads.
    const recent = new Map<string, string>();
    const touch = (chatId: string): void => {
      rememberRecentWorktree(recent, chatId, chatId);
    };
    const readCowork = (chatId: string): void => {
      if (listedAt(chatId) === null) {
        pendingCowork.add(chatId);
        return;
      }
      pendingCowork.delete(chatId);
      const reading = chatSlots.get(chatId);
      if (reading !== undefined) {
        reading.again = true;
        return;
      }
      const slot = { again: false };
      chatSlots.set(chatId, slot);
      readCount += 1;
      const read = readCount;
      newestRead.set(chatId, read);
      void withReadTimeout(readCoworkHistory(chatId), WORKTREE_READ_TIMEOUT_MS)
        .then((result) => {
          const listed = listedAt(chatId);
          if (
            result !== null &&
            newestRead.get(chatId) === read &&
            listed !== null &&
            listed.workspaceLocalId === result.at.workspaceLocalId &&
            listed.worktreeLocalId === result.at.worktreeLocalId
          )
            showHistory(result.chunk);
        })
        .catch(() => undefined)
        .finally(() => {
          if (chatSlots.get(chatId) === slot) chatSlots.delete(chatId);
          if (slot.again && !cancelled) readCowork(chatId);
        });
    };
    const cowork = (chatId: string): void => {
      coworkChats.add(chatId);
      touch(chatId);
      readCowork(chatId);
    };
    // Every worktree this tab opened, because the shell asks for each one
    // only once per page and could not ask again on return. Their reads are
    // cheap on the computer only because its sidebar read is shared and
    // paced (`paced-fresh-read.ts` on the desktop).
    // A Cowork chat's turn can end with no chat message (usage and control
    // frames project to none), so a stale push re-reads the recent ones too.
    const refreshWatched = (): void => {
      for (const target of watched.values()) readWorktree(target);
      for (const chatId of recent.keys()) readCowork(chatId);
    };
    // A stream refreshes only the worktrees and Cowork chats that streamed in
    // the window. A change it causes elsewhere (a chat registered, a turn
    // ending, a chat moved) arrives as a stale push, which refreshes every
    // watched worktree once the pushes go quiet.
    const streamed = new Set<string>();
    const streamedChats = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const quiet = createQuietRefresh(refreshWatched, {
      quietMs: COMPUTER_CHANGE_QUIET_MS,
      maxWaitMs: COMPUTER_CHANGE_MAX_WAIT_MS,
    });
    const stopStale = child.subscribe('session.snapshot-stale', () => {
      generation += 1;
      if (withProof.size > 0) {
        const stale = [...withProof];
        withProof.clear();
        update((current) => {
          const summaries = { ...current.summaries };
          for (const key of stale) {
            if (summaries[key])
              summaries[key] = summaries[key].map(ordinarySummary);
          }
          return { ...current, summaries };
        });
      }
      quiet.request();
    });
    const stopStreaming = child.subscribe('chat.message', (event) => {
      const key =
        event.workspaceLocalId === undefined ||
        event.worktreeLocalId === undefined
          ? null
          : keyOf({
              workspaceLocalId: event.workspaceLocalId,
              worktreeLocalId: event.worktreeLocalId,
            });
      // Matched by chat id: a Cowork project's events can arrive labelled as
      // a worktree's.
      if (coworkChats.has(event.chatId)) {
        touch(event.chatId);
        streamedChats.add(event.chatId);
      } else if (key !== null && watched.has(key)) streamed.add(key);
      else return;
      timer ??= setTimeout(() => {
        timer = null;
        const keys = [...streamed];
        const chatIds = [...streamedChats];
        streamed.clear();
        streamedChats.clear();
        for (const streamedKey of keys) {
          const target = watched.get(streamedKey);
          if (target !== undefined) readWorktree(target);
        }
        for (const chatId of chatIds) readCowork(chatId);
      }, STREAM_REFRESH_MS);
    });
    readerRef.current = {
      worktree,
      history,
      cowork,
      // Reconnect starts before its overview arrives. Resume only reads that
      // had no listed target, without re-reading chats on every overview.
      resumeCowork: (): void => {
        for (const chatId of pendingCowork) readCowork(chatId);
      },
    };
    if (lastWorktreeRef.current !== null) worktree(lastWorktreeRef.current);
    for (const chatId of coworkChats) {
      touch(chatId);
      readCowork(chatId);
    }
    if (watched.size > 1) quiet.request();
    return (): void => {
      cancelled = true;
      readerRef.current = null;
      stopStale();
      quiet.cancel();
      stopStreaming();
      if (timer !== null) clearTimeout(timer);
      streamed.clear();
      streamedChats.clear();
      slots.clear();
      chatSlots.clear();
      pendingCowork.clear();
      newestRead.clear();
      recent.clear();
    };
  }, [served, child, epoch, persistentServed]);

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
        if (target.standaloneChatLocalId !== undefined)
          reader.cowork(target.standaloneChatLocalId);
        else void reader.history(target).catch(() => undefined);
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
      const withCatalog =
        focusedCoworkRows === undefined
          ? state
          : { ...state, standaloneChats: focusedCoworkRows };
      // Every worktree's chats are read when it opens, so a worktree with
      // no read yet is still loading (`worktreeChatLists`).
      if (
        projection === null ||
        projection.child !== child ||
        projection.epoch !== epoch
      )
        return { ...withCatalog, worktreeChatLists: NO_LISTS };
      const scoped = new Set(Object.keys(projection.summaries));
      return {
        ...withCatalog,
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
    [served, projection, child, epoch, focusedCoworkRows],
  );

  return useMemo(() => ({ project, request }), [project, request]);
}
