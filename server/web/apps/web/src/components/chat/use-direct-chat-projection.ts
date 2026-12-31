'use client';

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
import { reportWebAppError } from '@/lib/web-app-error';

const STREAM_REFRESH_MS = 2_000;
const TURN_READ_RETRIES = 3;
const TURN_READ_DEADLINE_MS = 120_000;

function ordinarySummary(
  row: RemoteControlChatSummaryEntity,
): RemoteControlChatSummaryEntity {
  const availableModels =
    row.availableModels && withoutPersistent(row.availableModels);
  return availableModels === row.availableModels
    ? row
    : { ...row, availableModels };
}

export function keepKnownPluginLists(
  rows: readonly RemoteControlChatSummaryEntity[],
  known: readonly RemoteControlChatSummaryEntity[] = [],
): RemoteControlChatSummaryEntity[] {
  return rows.map((row) => {
    if (row.pluginSelectionsUnread !== true) return row;
    const before = known.find(({ chatId }) => chatId === row.chatId);
    return before?.pluginSelectionsDetail === undefined
      ? row
      : {
          ...row,
          pluginSelections: before.pluginSelections,
          pluginSelectionsDetail: before.pluginSelectionsDetail,
          pluginSelectionsUnread: undefined,
        };
  });
}

interface ChatProjection {
  readonly child: CanopyClient;
  readonly epoch: number;
  readonly summaries: Readonly<
    Record<string, readonly RemoteControlChatSummaryEntity[]>
  >;
  readonly messages: Readonly<
    Record<string, readonly RemoteControlChatMessageView[]>
  >;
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
    ...(message.continuesTurn === true ? { continuesTurn: true } : {}),
    ...(message.agentSent === undefined
      ? {}
      : { agentSent: message.agentSent }),
  };
}

function turnOf(row: RemoteControlChatSummaryEntity): string {
  return `${row.turnActive === true} ${row.lastTurnEnd?.endedAt} ${row.messageCount}`;
}

export type WorktreeReadOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: unknown };

type OnWorktreeRead = (outcome: WorktreeReadOutcome) => void;

interface ReadSlot {
  again: boolean;
  readonly waiting: OnWorktreeRead[];
}

interface ChatReader {
  readonly worktree: (worktree: WorktreeKey, onRead?: OnWorktreeRead) => void;
  readonly history: (
    target: Readonly<Record<string, string | undefined>>,
  ) => void;
  readonly cowork: (chatId: string) => void;
  readonly resumeCowork: () => void;
}

export interface DirectChatProjection {
  readonly project: (
    state: RemoteControlSessionShellState | null,
  ) => RemoteControlSessionShellState | null;
  readonly request: (
    scope: unknown,
    target: Readonly<Record<string, string | undefined>> | undefined,
    onRead?: OnWorktreeRead,
  ) => boolean;
}

export function useDirectChatProjection(input: {
  readonly child: CanopyClient | null;
  readonly open: boolean;
  readonly epoch: number;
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
  const openedRef = useRef(new Map<string, WorktreeKey>());
  const lastWorktreeRef = useRef<WorktreeKey | null>(null);
  const openedForRef = useRef<CanopyClient | null>(null);
  const openChatsRef = useRef(new Map<string, WorktreeKey>());
  const turnsRef = useRef(new Map<string, string>());
  const chatRowsRef = useRef(
    new Map<string, readonly RemoteControlChatMessageView[]>(),
  );
  const turnsEpochRef = useRef(epoch);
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
      openedForRef.current = child;
      const last = lastWorktreeRef.current;
      openedRef.current = new Map(last === null ? [] : [[keyOf(last), last]]);
      coworkRef.current = new Set();
      openChatsRef.current = new Map();
      turnsRef.current = new Map();
      chatRowsRef.current = new Map();
    }
    if (turnsEpochRef.current !== epoch) {
      turnsEpochRef.current = epoch;
      turnsRef.current = new Map();
    }
    const openChats = openChatsRef.current;
    const turns = turnsRef.current;
    const chatRows = chatRowsRef.current;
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
      const worktreeReadAt = performance.now();
      const snapshot = await child.query('session.snapshot', {
        includeChatSummaries: true,
        workspaceLocalId: target.workspaceLocalId,
        worktreeLocalId: target.worktreeLocalId,
      });
      return snapshot.chatSummaries.flatMap((summary) =>
        summary.scope === 'worktree' &&
        summary.workspaceLocalId === target.workspaceLocalId &&
        summary.worktreeLocalId === target.worktreeLocalId
          ? [{ ...summary, scope: 'worktree', worktreeReadAt }]
          : [],
      );
    };
    const slots = new Map<string, ReadSlot>();
    let generation = 0;
    const withProof = new Set<string>();
    const readWorktree = (
      target: WorktreeKey,
      waiting: readonly OnWorktreeRead[] = [],
    ): void => {
      const key = keyOf(target);
      const running = slots.get(key);
      if (running !== undefined) {
        running.again = true;
        running.waiting.push(...waiting);
        return;
      }
      const slot: ReadSlot = { again: false, waiting: [] };
      slots.set(key, slot);
      update((current) => {
        if (current.lists[key] !== 'failed') return current;
        const lists = Object.fromEntries(
          Object.entries(current.lists).filter(([listed]) => listed !== key),
        );
        return { ...current, lists };
      });
      const started = generation;
      let outcome: WorktreeReadOutcome = { ok: true };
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
            summaries: {
              ...current.summaries,
              [key]: keepKnownPluginLists(rows, current.summaries[key]),
            },
            lists: { ...current.lists, [key]: 'loaded' },
          }));
          for (const row of rows) {
            newestTurns.set(row.chatId, turnOf(row));
            readTurn(row.chatId, TURN_READ_RETRIES);
          }
        })
        .catch((error: unknown) => {
          outcome = { ok: false, error };
          update((current) =>
            current.lists[key] === 'loaded'
              ? current
              : { ...current, lists: { ...current.lists, [key]: 'failed' } },
          );
        })
        .finally(() => {
          if (slots.get(key) === slot) slots.delete(key);
          if (cancelled) return;
          for (const done of waiting) done(outcome);
          if (slot.again) readWorktree(target, slot.waiting);
        });
    };
    const worktree = (target: WorktreeKey, onRead?: OnWorktreeRead): void => {
      watched.set(keyOf(target), target);
      readWorktree(target, onRead === undefined ? [] : [onRead]);
    };
    const newestTurns = new Map<string, string>();
    const readingTurns = new Set<string>();
    const latestTurnReads = new Map<string, symbol>();
    const rereadTurns = new Set<string>();
    const reopenedChats = new Set<string>();
    const turnRetries = new Map<string, ReturnType<typeof setTimeout>>();
    const turnDeadlines = new Map<string, ReturnType<typeof setTimeout>>();
    const showHistory = (
      read: RemoteControlChatHistoryChunk,
      turnRunning: boolean,
    ): readonly RemoteControlChatMessageView[] => {
      const views = read.messages.map((message) => messageView(read, message));
      const ids = new Set(views.map((view) => view.localMessageId));
      const known = chatRows.get(read.chatId) ?? [];
      const overlap = known.findIndex((row) => ids.has(row.localMessageId));
      const earlier =
        read.nextCursor === null
          ? []
          : known.slice(0, overlap === -1 ? known.length : overlap);
      const turnStart = views.reduce(
        (start, view, index) =>
          view.role === 'user' && view.continuesTurn !== true ? index : start,
        -1,
      );
      update((current) => {
        const shown = new Map(
          (current.messages[read.chatId] ?? []).map((view) => [
            view.localMessageId,
            view,
          ]),
        );
        const hideReplies =
          turnRunning && current.messages[read.chatId] !== undefined;
        return {
          ...current,
          messages: {
            ...current.messages,
            [read.chatId]: [
              ...earlier,
              ...views.flatMap((view, index) =>
                hideReplies && index > turnStart && view.role !== 'user'
                  ? (shown.get(view.localMessageId) ?? [])
                  : view,
              ),
            ],
          },
        };
      });
      return [...earlier, ...views];
    };
    const readMissedMessages = async (
      chatId: string,
      target: WorktreeKey,
    ): Promise<{
      readonly chunk: RemoteControlChatHistoryChunk;
      readonly complete: boolean;
    }> => {
      const page = (
        before: RemoteControlChatHistoryChunk['nextCursor'],
      ): Promise<RemoteControlChatHistoryChunk> =>
        child.query('chat.history', {
          scope: 'worktree',
          chatId,
          ...target,
          before,
        });
      const newest = await page(null);
      const known = new Set(
        chatRows.get(chatId)?.map((row) => row.localMessageId),
      );
      let messages = newest.messages;
      let cursor = newest.nextCursor;
      while (
        !cancelled &&
        cursor !== null &&
        known.size > 0 &&
        !messages.some(({ messageId }) => known.has(messageId))
      ) {
        try {
          const older = await page(cursor);
          messages = [...older.messages, ...messages];
          cursor = older.nextCursor === cursor ? null : older.nextCursor;
        } catch (error) {
          reportWebAppError(error);
          return {
            chunk: { ...newest, messages, nextCursor: cursor },
            complete: false,
          };
        }
      }
      return {
        chunk: { ...newest, messages, nextCursor: cursor },
        complete: true,
      };
    };
    const turnRunning = (turn: string | undefined): boolean =>
      turn?.startsWith('true ') === true;
    const readTurn = (chatId: string, retries: number): void => {
      const target = openChats.get(chatId);
      const turn = newestTurns.get(chatId) ?? '';
      if (
        cancelled ||
        target === undefined ||
        turns.get(chatId) === turn ||
        readingTurns.has(chatId)
      )
        return;
      clearTimeout(turnRetries.get(chatId));
      const read = Symbol(chatId);
      latestTurnReads.set(chatId, read);
      readingTurns.add(chatId);
      const reopened = reopenedChats.delete(chatId);
      const changedSince = (): boolean =>
        rereadTurns.delete(chatId) || (newestTurns.get(chatId) ?? '') !== turn;
      const retry = (): void => {
        if (reopened) reopenedChats.add(chatId);
        const left = changedSince() ? TURN_READ_RETRIES : retries;
        if (left > 0)
          turnRetries.set(
            chatId,
            setTimeout(() => readTurn(chatId, left - 1), STREAM_REFRESH_MS),
          );
      };
      const overdue = setTimeout(() => {
        readingTurns.delete(chatId);
        reportWebAppError(new Error('The chat history read timed out.'));
        if (reopened) reopenedChats.add(chatId);
        if (changedSince()) readTurn(chatId, TURN_READ_RETRIES);
      }, TURN_READ_DEADLINE_MS);
      turnDeadlines.set(chatId, overdue);
      const settle = (): boolean => {
        clearTimeout(overdue);
        if (cancelled || latestTurnReads.get(chatId) !== read) return false;
        readingTurns.delete(chatId);
        return true;
      };
      void readMissedMessages(chatId, target).then(
        ({ chunk, complete }) => {
          if (!settle()) return;
          const rows = showHistory(
            chunk,
            !reopened &&
              (turnRunning(turn) || turnRunning(newestTurns.get(chatId))),
          );
          if (!complete) {
            retry();
            return;
          }
          chatRows.set(chatId, rows);
          if (rereadTurns.delete(chatId)) turns.delete(chatId);
          else turns.set(chatId, turn);
          readTurn(chatId, TURN_READ_RETRIES);
        },
        (error: unknown) => {
          if (!settle()) return;
          reportWebAppError(error);
          retry();
        },
      );
    };
    const history = (
      target: Readonly<Record<string, string | undefined>>,
    ): void => {
      const { chatLocalId, workspaceLocalId, worktreeLocalId } = target;
      if (
        chatLocalId === undefined ||
        workspaceLocalId === undefined ||
        worktreeLocalId === undefined
      )
        return;
      openChats.set(chatLocalId, { workspaceLocalId, worktreeLocalId });
      turns.delete(chatLocalId);
      reopenedChats.add(chatLocalId);
      if (readingTurns.has(chatLocalId)) rereadTurns.add(chatLocalId);
      readTurn(chatLocalId, TURN_READ_RETRIES);
    };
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
    const chatSlots = new Map<string, { again: boolean }>();
    const pendingCowork = new Set<string>();
    const newestRead = new Map<string, number>();
    let readCount = 0;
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
            showHistory(result.chunk, false);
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
    const refreshWatched = (): void => {
      for (const target of watched.values()) readWorktree(target);
      for (const chatId of recent.keys()) readCowork(chatId);
    };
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
      for (const retry of turnRetries.values()) clearTimeout(retry);
      for (const deadline of turnDeadlines.values()) clearTimeout(deadline);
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
      onRead?: OnWorktreeRead,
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
        openedRef.current.set(keyOf(worktree), worktree);
        lastWorktreeRef.current = worktree;
        if (reader === null) return false;
        reader.worktree(worktree, onRead);
        return true;
      }
      if (reader === null) return false;
      if (scope === 'chat') {
        if (target.standaloneChatLocalId !== undefined)
          reader.cowork(target.standaloneChatLocalId);
        else reader.history(target);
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
