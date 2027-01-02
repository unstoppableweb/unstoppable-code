import type { ChatTurnLaunchAttemptRecord } from '../lib/chat-turn-launch-attempts';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type {
  ChatRuntimeStatus,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { CommittedChatTurns } from '../lib/committed-chat-scope';
import {
  settledDaemonTurn,
  type DaemonTurnReads,
} from './daemon-chat-turn-outcome';

interface ScopeKey {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonChatTurnEnd {
  readonly inputId: string;
  readonly resumesInputId?: string;
  readonly outcome: 'completed' | 'failed' | 'cancelled';
  readonly endReason?: 'unaccepted' | 'abandoned';
  readonly gone?: 'chat' | 'task';
  readonly acceptedAt?: number;
  readonly at?: number;
  readonly run?: string;
}

export interface DaemonChatStart {
  readonly chatId: string;
  readonly inputId: string;
  readonly at: number;
}

const RUNNING: readonly ChatRuntimeStatus[] = [
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
];

const ENDED: readonly ChatRuntimeStatus[] = [
  'completed',
  'failed',
  'cancelled',
];

const ranOrRuns = ({ state }: ChatTurnLaunchAttemptRecord): boolean =>
  state === 'accepted' || state === 'ended';

const keyOf = (scope: ScopeKey, id: string): string =>
  JSON.stringify([scope.projectId, scope.worktreeId, id]);

function launchesOf(
  state: CommittedChatTurns,
  chatId: string,
): ChatTurnLaunchAttemptRecord[] {
  return state.launchAttempts
    .filter((attempt) => attempt.chatId === chatId)
    .sort((a, b) => a.admissionGeneration - b.admissionGeneration);
}

function findTab(
  state: CommittedChatTurns,
  chatId: string,
): PersistedChatTab | undefined {
  return [...state.tabsFile.tabs, ...state.archivedTabs].find(
    ({ id, kind }) => id === chatId && kind !== 'file',
  );
}

function turnRows(
  messages: readonly PersistedChatMessage[],
  inputId: string,
): readonly PersistedChatMessage[] {
  const start = messages.findIndex(({ id }) => id === inputId);
  if (start < 0) return [];
  const next = messages.findIndex(
    (message, at) => at > start && isRootUserTurnBoundary(message),
  );
  return messages.slice(start, next < 0 ? undefined : next);
}

function closedAt(
  state: CommittedChatTurns,
  newest: ChatTurnLaunchAttemptRecord | undefined,
  promptedAt: number,
): number | undefined {
  const runtime = newest && state.runtimeByChatId[newest.chatId];
  if (newest?.state !== 'ended' || !runtime || !ENDED.includes(runtime.status))
    return undefined;
  const { current, lastEnded } = runtime.turn ?? {};
  const another =
    current !== undefined ||
    (lastEnded !== undefined &&
      lastEnded.userMessageId !== newest.messageId &&
      (lastEnded.endedAtMs ?? Infinity) >= promptedAt);
  return another ? undefined : runtime.lastActivityAt;
}

function firstPrompt(
  tab: PersistedChatTab,
  messages: readonly PersistedChatMessage[],
): PersistedChatMessage | undefined {
  const { forkedFrom } = tab;
  if (!forkedFrom) return messages.find(isRootUserTurnBoundary);
  const inherited = messages.findIndex(
    ({ id }) => id === forkedFrom.atMessageId,
  );
  if (inherited >= 0)
    return messages.slice(inherited + 1).find(isRootUserTurnBoundary);
  const forkedAt = Date.parse(tab.createdAt);
  return messages.find(
    (message) =>
      isRootUserTurnBoundary(message) && message.timestamp >= forkedAt,
  );
}

export interface DaemonChatScopeFacts {
  hasChat(chatId: string): boolean;
  mayHaveRun(chatId: string): boolean;
  isOpen(chatId: string, inputId?: string): boolean;
  endOf(chatId: string, inputId: string): Promise<DaemonChatTurnEnd | null>;
  ends(
    chatId: string,
  ): Promise<readonly (DaemonChatTurnEnd & { readonly at: number })[]>;
  startedChatIds(): readonly string[];
  startOf(chatId: string, since: number): Promise<DaemonChatStart | null>;
}

export interface DaemonChatWatcherFacts {
  of(
    scope: ScopeKey,
    state: CommittedChatTurns,
    readAt: number,
  ): DaemonChatScopeFacts;
}

export function createDaemonChatWatcherFacts(
  reads: DaemonTurnReads,
): DaemonChatWatcherFacts {
  const seenRunning = new Map<string, number>();
  const starts = new Map<string, DaemonChatStart>();

  const noteRunning = (
    scope: ScopeKey,
    state: CommittedChatTurns,
    readAt: number,
  ): void => {
    for (const {
      attemptRef,
      chatId,
      messageId,
      state: at,
    } of state.launchAttempts) {
      const runtime = state.runtimeByChatId[chatId];
      if (
        at === 'accepted' &&
        runtime?.activeTurn?.userMessageId === messageId &&
        RUNNING.includes(runtime.status)
      )
        seenRunning.set(keyOf(scope, attemptRef), readAt);
    }
  };

  return {
    of: (scope, state, readAt): DaemonChatScopeFacts => {
      noteRunning(scope, state, readAt);
      const transcripts = new Map<
        string,
        Promise<readonly PersistedChatMessage[]>
      >();
      const transcript = (
        chatId: string,
      ): Promise<readonly PersistedChatMessage[]> => {
        const known = transcripts.get(chatId);
        if (known) return known;
        const read = reads.transcript(scope, chatId);
        transcripts.set(chatId, read);
        return read;
      };
      let queue: ReturnType<DaemonTurnReads['queue']> | undefined;

      const settled = async (
        chatId: string,
        inputId: string,
      ): ReturnType<typeof settledDaemonTurn> => {
        const failures: unknown[] = [];
        const noted = <T>(read: Promise<T>): Promise<T> =>
          read.catch((error: unknown) => {
            failures.push(error);
            throw error;
          });
        const result = await settledDaemonTurn(
          { ...scope, chatId, userMessageId: inputId },
          {
            committed: () => Promise.resolve(state),
            queue: () => noted((queue ??= reads.queue(scope))),
            transcript: () => noted(transcript(chatId)),
          },
        );
        if (failures.length > 0)
          throw Object.assign(
            new Error('How a watched turn ended could not be read'),
            { cause: failures[0] },
          );
        return result;
      };

      const endOf: DaemonChatScopeFacts['endOf'] = async (chatId, asked) => {
        const { outcome, userMessageId, abandoned, endedAt, endReason } =
          await settled(chatId, asked);
        if (outcome === 'pending') return null;
        const inputId = userMessageId ?? asked;
        const rows = turnRows(await transcript(chatId), inputId);
        const times = rows
          .filter(({ role }) => role !== 'system')
          .map(({ timestamp }) => timestamp);
        const launches = launchesOf(state, chatId);
        const run = launches
          .filter(({ messageId }) => messageId === inputId)
          .pop();
        for (const { messageId, attemptRef } of launches)
          if (messageId === inputId)
            times.push(seenRunning.get(keyOf(scope, attemptRef)) ?? Number.NaN);
        const newest = launches[launches.length - 1];
        if (rows[0] && newest?.messageId === inputId)
          times.push(closedAt(state, newest, rows[0].timestamp) ?? Number.NaN);
        const known = times.filter(Number.isFinite);
        const at =
          endedAt ?? (known.length > 0 ? Math.max(...known) : undefined);
        const acceptedAt = rows[0]?.timestamp;
        const reason = endReason ?? (abandoned ? 'abandoned' : undefined);
        return {
          inputId,
          ...(inputId === asked ? {} : { resumesInputId: asked }),
          outcome,
          ...(reason === undefined ? {} : { endReason: reason }),
          ...(acceptedAt === undefined ? {} : { acceptedAt }),
          ...(at === undefined ? {} : { at }),
          ...(run === undefined ? {} : { run: run.attemptRef }),
        };
      };

      return {
        hasChat: (chatId) => findTab(state, chatId) !== undefined,
        mayHaveRun: (chatId) =>
          launchesOf(state, chatId).some(ranOrRuns) ||
          findTab(state, chatId)?.lastAcceptedUserMessageId !== undefined,
        isOpen: (chatId, inputId) => {
          const newest = new Map(
            launchesOf(state, chatId).map((launch) => [
              launch.messageId,
              launch.state,
            ]),
          );
          return [...newest].some(
            ([id, at]) =>
              (inputId === undefined || id === inputId) &&
              ['admitted', 'claimed', 'accepted', 'parked'].includes(at),
          );
        },
        endOf,
        ends: async (chatId) => {
          const ids = new Set(
            launchesOf(state, chatId)
              .filter(ranOrRuns)
              .map(({ messageId }) => messageId),
          );
          const last = findTab(state, chatId)?.lastAcceptedUserMessageId;
          if (last !== undefined) ids.add(last);
          const ends: (DaemonChatTurnEnd & { at: number })[] = [];
          for (const id of Array.from(ids)) {
            const end = await endOf(chatId, id);
            if (
              end?.at !== undefined &&
              end.endReason === undefined &&
              !ends.some(({ inputId }) => inputId === end.inputId)
            )
              ends.push({ ...end, at: end.at });
          }
          return ends;
        },
        startedChatIds: () =>
          state.tabsFile.tabs.flatMap(({ id, kind }) =>
            kind !== 'file' &&
            (launchesOf(state, id).some(ranOrRuns) ||
              findTab(state, id)?.lastAcceptedUserMessageId !== undefined)
              ? [id]
              : [],
          ),
        startOf: async (chatId, since) => {
          const key = keyOf(scope, chatId);
          const recent = (start: DaemonChatStart): DaemonChatStart | null =>
            start.at >= since ? start : null;
          const known = starts.get(key);
          if (known) return recent(known);
          const tab = findTab(state, chatId);
          if (!tab) return null;
          const marked = Date.parse(tab.newChatStartedWatcherFiredAt ?? '');
          if (marked < since) return null;
          const prompt = firstPrompt(tab, await transcript(chatId));
          if (!prompt) return null;
          const launches = launchesOf(state, chatId).filter(
            ({ messageId }) => messageId === prompt.id,
          );
          if (
            launches.length > 0
              ? !launches.some(ranOrRuns)
              : tab.lastAcceptedUserMessageId === undefined
          )
            return null;
          const start = {
            chatId,
            inputId: prompt.id,
            at: Number.isFinite(marked) ? marked : prompt.timestamp,
          };
          starts.set(key, start);
          return recent(start);
        },
      };
    },
  };
}
