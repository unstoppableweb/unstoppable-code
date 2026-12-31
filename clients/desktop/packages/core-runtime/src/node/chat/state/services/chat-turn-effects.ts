import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import {
  chatTurnPausedDurationMs,
  chatTurnTimerId,
  hydrateChatTurnState,
  initialChatTurnState,
  reduceChatTurnHostEvent,
  serializeChatTurnState,
  settleChatTurnForRestart,
  settleChatTurnForStop,
} from '@canopy/agent-transcript/turn';
import type {
  ChatTurnEffect,
  ChatTurnOutcome,
  ChatTurnRecord,
  PersistedChatTurnState,
} from '@canopy/agent-transcript/turn';
import type {
  ChatCoreMutation,
  ChatRuntimeState,
  PersistedChatMessage,
  PersistedPendingQuestion,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatBlock } from '@canopy/agent-transcript/types';
import { closeOpenPersistedTurnTimers } from '../lib/persisted-chat-settle';
import { reduceChatState, type CanonicalChatState } from './chat-state-reducer';
import type { ChatTurnOwnershipSnapshot } from '../../queue/chat-turn-ownership';
import type { ChatTurnStateHandoffSnapshot } from '../../queue/chat-turn-state-handoff';

export { chatTurnPausedDurationMs };

type TimerBlock = Extract<PersistedChatBlock, { type: 'turn_timer' }>;
type TimerEffect = Extract<ChatTurnEffect, { timerId: string }>;

function pausedDuration(record: ChatTurnRecord, through: number): number {
  const intervals = record.pauses
    .map((pause) => ({
      start: Math.max(record.startedAtMs, pause.startedAtMs),
      end: Math.min(through, pause.endedAtMs ?? through),
    }))
    .filter((interval) => interval.end > interval.start)
    .sort((left, right) => left.start - right.start);
  let total = 0;
  let end = record.startedAtMs;
  for (const interval of intervals) {
    total += Math.max(0, interval.end - Math.max(end, interval.start));
    end = Math.max(end, interval.end);
  }
  return total;
}

function applyTimerEffect(
  block: TimerBlock,
  effect: TimerEffect,
  record: ChatTurnRecord,
): TimerBlock {
  if (block.completedAt !== null || effect.type === 'timer.open') return block;
  const timerStart = block.startedAt ?? record.startedAtMs;
  if (effect.type === 'timer.pause') {
    if (
      (block.pausedAt != null && block.resumedAt == null) ||
      effect.atMs <= (block.resumedAt ?? -Infinity)
    )
      return block;
    return {
      ...block,
      pausedAt: Math.max(effect.atMs, timerStart),
      resumedAt: null,
    };
  }
  if (effect.type === 'timer.resume') {
    if (
      block.pausedAt == null ||
      block.resumedAt != null ||
      (effect.atMs < block.pausedAt && block.pausedAt !== timerStart)
    )
      return block;
    const resumedAt = Math.max(effect.atMs, block.pausedAt);
    return {
      ...block,
      resumedAt,
      accumulatedPausedDurationMs:
        (block.accumulatedPausedDurationMs ?? 0) + resumedAt - block.pausedAt,
    };
  }
  const paused =
    record.pauses.length > 0
      ? pausedDuration(record, effect.atMs)
      : (block.accumulatedPausedDurationMs ?? 0) +
        (block.pausedAt != null && block.resumedAt == null
          ? Math.max(0, effect.atMs - block.pausedAt)
          : 0);
  const duration =
    effect.durationMs ??
    record.durationMs ??
    Math.max(0, effect.atMs - record.startedAtMs - paused);
  return {
    ...block,
    startedAt:
      record.pauses.length > 0
        ? timerStart
        : effect.atMs - Math.max(0, duration) - paused,
    completedAt: effect.atMs,
    accumulatedPausedDurationMs: paused,
    ...(block.pausedAt != null && block.resumedAt == null
      ? { resumedAt: effect.atMs }
      : {}),
    pauseOwnerIds: [],
  };
}

export function applyTurnEffects(
  current: CanonicalChatState,
  mutations: ChatCoreMutation[],
  snapshot: ChatTurnStateHandoffSnapshot,
  options: { skipUnplaceable?: boolean } = {},
): string[] {
  const scratch = reduceChatState(current, mutations);
  const chatId = snapshot.scope.chatId;
  const tab = scratch.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  );
  if (!tab) throw new Error('Canonical timer targets a missing chat');
  const records = new Map<string, ChatTurnRecord>();
  for (const record of snapshot.turnRecords ?? [])
    records.set(record.id, record);
  for (const record of [snapshot.turn.lastEnded, snapshot.turn.current]) {
    if (record) records.set(record.id, record);
  }
  const skipped = new Set<string>();
  const fail = (turnId: string, message: string): void => {
    if (!options.skipUnplaceable) throw new Error(message);
    skipped.add(turnId);
  };
  const effectsByTurn = new Map<string, TimerEffect[]>();
  for (const effect of snapshot.effects ?? []) {
    if (!('timerId' in effect)) continue;
    if (effect.timerId !== chatTurnTimerId(effect.turnId)) {
      fail(effect.turnId, 'Canonical timer identity mismatch');
      continue;
    }
    if (!records.has(effect.turnId)) {
      fail(effect.turnId, 'Canonical timer is missing its turn record');
      continue;
    }
    const effects = effectsByTurn.get(effect.turnId) ?? [];
    effects.push(effect);
    effectsByTurn.set(effect.turnId, effects);
  }
  let messages = [...tab.messages];
  const turnIds = new Set([
    ...Array.from(effectsByTurn.keys()),
    ...Array.from(records.keys()),
  ]);
  const additions: ChatCoreMutation[] = [];
  for (const turnId of Array.from(turnIds)) {
    if (skipped.has(turnId)) continue;
    try {
      const record = records.get(turnId);
      if (!record) continue;
      const timerId = chatTurnTimerId(turnId);
      const index = messages.findIndex((message) => message.id === timerId);
      const existing = index < 0 ? undefined : messages[index];
      let timer = existing?.blocks.find(
        (block): block is TimerBlock =>
          block.type === 'turn_timer' && block.turnId === turnId,
      );
      if (existing && !timer)
        throw new Error('Canonical timer row has mismatched ownership');
      for (const effect of effectsByTurn.get(turnId) ?? []) {
        if (!timer) {
          if (effect.type !== 'timer.open')
            throw new Error('Canonical timer effect has no open timer');
          timer = {
            type: 'turn_timer',
            turnId,
            startedAt: effect.atMs,
            completedAt: null,
          };
        }
        timer = applyTimerEffect(timer, effect, record);
      }
      if (!timer) continue;
      if (
        timer.completedAt !== null &&
        timer.outcome === undefined &&
        record.endedAtMs !== undefined &&
        record.outcome !== undefined
      )
        timer = { ...timer, outcome: record.outcome };
      const anchorId = record.userMessageId ?? record.inputIds?.[0];
      if (anchorId !== undefined && timer.userMessageId !== anchorId)
        timer = { ...timer, userMessageId: anchorId };
      const spawnedBy =
        record.origin === 'autonomous' || record.spawnedBy?.toolsLoaded
          ? record.spawnedBy
          : undefined;
      const { spawnedBy: previous, ...rest } = timer;
      if (JSON.stringify(previous) !== JSON.stringify(spawnedBy))
        timer = spawnedBy === undefined ? rest : { ...rest, spawnedBy };
      const row: PersistedChatMessage = existing
        ? {
            ...existing,
            blocks: existing.blocks.map((block) =>
              block.type === 'turn_timer' && block.turnId === turnId
                ? timer
                : block,
            ),
          }
        : {
            id: timerId,
            role: 'system',
            timestamp: record.startedAtMs,
            blocks: [timer],
          };
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(row))
          additions.push({ type: 'message.upserted', chatId, message: row });
        messages[index] = row;
      } else {
        additions.push({ type: 'message.upserted', chatId, message: row });
        messages = [...messages, row];
      }
    } catch (error) {
      if (!options.skipUnplaceable) throw error;
      skipped.add(turnId);
    }
  }
  mutations.push(...additions);
  return Array.from(skipped);
}

export function snapshotTimerRows(
  mutations: readonly ChatCoreMutation[],
  snapshot: ChatTurnStateHandoffSnapshot,
): PersistedChatMessage[] {
  const timerIds = new Set([
    ...(snapshot.effects ?? []).flatMap((effect) =>
      'timerId' in effect ? [effect.timerId] : [],
    ),
    ...[
      ...(snapshot.turnRecords ?? []),
      snapshot.turn.lastEnded,
      snapshot.turn.current,
    ].flatMap((record) => (record ? [chatTurnTimerId(record.id)] : [])),
  ]);
  const rows = new Map<string, PersistedChatMessage>();
  for (const mutation of mutations)
    if (
      mutation.type === 'message.upserted' &&
      mutation.chatId === snapshot.scope.chatId &&
      timerIds.has(mutation.message.id)
    )
      rows.set(mutation.message.id, mutation.message);
  return Array.from(rows.values());
}

export function projectRunningTurnRuntime(
  previous: ChatRuntimeState | undefined,
  turn: PersistedChatTurnState & {
    readonly current: NonNullable<PersistedChatTurnState['current']>;
  },
): ChatRuntimeState {
  const base = previous ?? { status: 'idle', queuedMessageIds: [] };
  const current = turn.current;
  const paused =
    turn.decisionPending ||
    current.pauses.some((pause) => pause.endedAtMs === undefined);
  return {
    ...base,
    turn,
    status: paused ? 'awaiting_input' : 'streaming',
    activeTurn: current.userMessageId
      ? {
          userMessageId: current.userMessageId,
          startedAt: current.startedAtMs,
          ...(base.activeTurn?.userMessageId === current.userMessageId &&
          base.activeTurn.sessionId
            ? { sessionId: base.activeTurn.sessionId }
            : {}),
        }
      : base.activeTurn,
  };
}

export function projectTurnRuntime(
  previous: ChatRuntimeState | undefined,
  turn: PersistedChatTurnState,
  ownership: ChatTurnOwnershipSnapshot,
): ChatRuntimeState {
  const base = previous ?? { status: 'idle', queuedMessageIds: [] };
  const current = turn.current;
  if (current) return projectRunningTurnRuntime(previous, { ...turn, current });
  const dispatch = ownership.dispatchOwners.find(
    (owner) => owner.reason === 'awaiting-start',
  );
  const emptyCompletion =
    turn.lastEnded?.outcome === 'completed' &&
    base.error?.code === 'empty_completion' &&
    base.emptyCompletionRecovery?.turnUserMessageId ===
      turn.lastEnded.userMessageId;
  return {
    ...base,
    turn,
    activeTurn: ownership.dispatchOwners.some(
      (owner) =>
        owner.reason === 'awaiting-start' &&
        owner.userMessageId !== undefined &&
        owner.userMessageId === base.activeTurn?.userMessageId,
    )
      ? base.activeTurn
      : undefined,
    status: dispatch
      ? 'starting'
      : ownership.hostQueuedInputCount > 0 || base.queuedMessageIds.length > 0
        ? 'queued'
        : emptyCompletion
          ? 'failed'
          : (turn.lastEnded?.outcome ?? 'idle'),
  };
}

export function openHostChatTurn(
  runtime: ChatRuntimeState | undefined,
  turn: {
    readonly id: string;
    readonly startedAtMs: number;
  } & (
    | { readonly userMessageId: string }
    | {
        readonly userMessageId?: undefined;
        readonly spawnedBy?: ChatTurnRecord['spawnedBy'];
      }
  ),
): PersistedChatTurnState {
  const before = hydrateChatTurnState(runtime?.turn) ?? initialChatTurnState();
  return serializeChatTurnState({
    ...before,
    phase: 'foreground',
    decisionPending: false,
    catchingUp: false,
    current:
      turn.userMessageId === undefined
        ? {
            id: turn.id,
            startedAtMs: turn.startedAtMs,
            origin: 'autonomous',
            ...(turn.spawnedBy && { spawnedBy: turn.spawnedBy }),
            inputIds: [],
            pauses: [],
          }
        : {
            ...turn,
            origin: 'user',
            inputIds: [turn.userMessageId],
            pauses: [],
          },
  });
}

export function closeHostChatTurn(
  runtime: ChatRuntimeState | undefined,
  turnId: string,
  outcome: ChatTurnOutcome | 'interrupted',
  atMs: number,
): PersistedChatTurnState {
  const before = hydrateChatTurnState(runtime?.turn) ?? initialChatTurnState();
  if (before.current?.id !== turnId) return serializeChatTurnState(before);
  if (outcome === 'interrupted')
    return serializeChatTurnState(settleChatTurnForRestart(before, atMs).state);
  const { state } = settleChatTurnForStop(before, turnId, atMs);
  return serializeChatTurnState({
    ...state,
    ...(state.lastEnded && { lastEnded: { ...state.lastEnded, outcome } }),
  });
}

export interface ChatTurnPauseCommit {
  readonly type: 'PauseOpened' | 'PauseClosed';
  readonly ownerKind: 'approval' | 'question';
  readonly ownerId: string;
  readonly turnId?: string;
}

export function planChatTurnPauseCommit(
  runtime: ChatRuntimeState | undefined,
  pause: ChatTurnPauseCommit,
  atMs: number,
): ChatRuntimeState | undefined {
  const before = hydrateChatTurnState(runtime?.turn) ?? initialChatTurnState();
  const current = before.current;
  if (!current) return undefined;
  const openByOwner = current.pauses.some(
    (open) =>
      open.ownerKind === pause.ownerKind &&
      open.ownerId === pause.ownerId &&
      open.endedAtMs === undefined,
  );
  const turnId =
    pause.turnId ??
    (pause.type === 'PauseOpened' || openByOwner ? current.id : undefined);
  if (turnId !== current.id) return undefined;
  const { state } = reduceChatTurnHostEvent(before, {
    type: pause.type,
    turnId,
    ownerKind: pause.ownerKind,
    ownerId: pause.ownerId,
    atMs,
    hostSequence: (before.cursors.host ?? 0) + 1,
  });
  const turn = serializeChatTurnState(state);
  const running = turn.current;
  if (
    !running ||
    JSON.stringify(running) ===
      JSON.stringify(serializeChatTurnState(before).current)
  )
    return undefined;
  return projectRunningTurnRuntime(runtime, { ...turn, current: running });
}

export function planPendingQuestionUpsert(
  current: Readonly<Pick<CanonicalChatState, 'runtimeByChatId'>>,
  question: PersistedPendingQuestion,
  atMs: number,
): ChatCoreMutation[] {
  const { chatId, requestId } = question;
  const waiting: ChatRuntimeState = {
    ...(current.runtimeByChatId[chatId] ?? { queuedMessageIds: [] }),
    status: 'awaiting_input',
    lastActivityAt: atMs,
  };
  const paused =
    question.delivery === 'async'
      ? undefined
      : planChatTurnPauseCommit(
          waiting,
          { type: 'PauseOpened', ownerKind: 'question', ownerId: requestId },
          atMs,
        );
  return [
    { type: 'pending_question.upserted', question },
    { type: 'runtime.patched', chatId, runtime: paused ?? waiting },
  ];
}

export type PendingQuestionConsumed = 'removed' | 'retained' | 'absent';

export type PendingQuestionSettlement = Required<
  Pick<PersistedPendingQuestion, 'answers'>
> &
  Pick<PersistedPendingQuestion, 'remoteAnswerTurnId'>;

export function planPendingQuestionConsume(
  current: Readonly<CanonicalChatState>,
  chatId: string,
  requestId: string,
  atMs: number,
  settlement?: PendingQuestionSettlement,
): {
  consumed: PendingQuestionConsumed;
  question?: PersistedPendingQuestion;
  mutations: ChatCoreMutation[];
} {
  const questions = current.tabsFile.pendingQuestions ?? [];
  const question = questions.find(
    (row) => row.requestId === requestId && row.chatId === chatId,
  );
  const previous = current.runtimeByChatId[chatId];
  const close = {
    type: 'PauseClosed',
    ownerKind: 'question',
    ownerId: requestId,
  } as const;
  if (!question) {
    const closed = planChatTurnPauseCommit(previous, close, atMs);
    return {
      consumed: 'absent',
      mutations: closed
        ? [{ type: 'runtime.patched', chatId, runtime: closed }]
        : [],
    };
  }
  const stillWaiting = questions.some(
    (other) =>
      other.chatId === chatId &&
      other.requestId !== requestId &&
      other.delivery !== 'async' &&
      other.answeredAt === undefined &&
      !other.questions.some((entry) => entry.secretRequest !== undefined),
  );
  const base: ChatRuntimeState = previous ?? {
    status: 'streaming',
    queuedMessageIds: [],
  };
  const settled: ChatRuntimeState = {
    ...base,
    status:
      base.status === 'awaiting_input' && !stillWaiting
        ? 'streaming'
        : base.status,
    lastActivityAt: atMs,
  };
  const runtime =
    question.delivery === 'async'
      ? settled
      : (planChatTurnPauseCommit(settled, close, atMs) ?? settled);
  const patched: ChatCoreMutation = {
    type: 'runtime.patched',
    chatId,
    runtime,
  };
  if (question.answeredAt !== undefined)
    return { consumed: 'retained', question, mutations: [patched] };
  if (settlement === undefined)
    return {
      consumed: 'removed',
      mutations: [
        { type: 'pending_question.removed', requestId, chatId },
        patched,
      ],
    };
  const answered = { ...question, ...settlement, answeredAt: atMs };
  return {
    consumed: 'retained',
    question: answered,
    mutations: [
      { type: 'pending_question.upserted', question: answered },
      patched,
    ],
  };
}

const timerOf = (message: PersistedChatMessage): TimerBlock | undefined =>
  message.blocks.find(
    (block): block is TimerBlock => block.type === 'turn_timer',
  );

export function hostedTurnTimerMutations(
  chatId: string,
  messages: readonly PersistedChatMessage[],
  ended: ChatTurnRecord | undefined,
): ChatCoreMutation[] {
  const { userMessageId, endedAtMs } = ended ?? {};
  if (!ended || userMessageId === undefined || endedAtMs === undefined)
    return [];
  const prompt = messages.findIndex(({ id }) => id === userMessageId);
  const after = messages.slice(prompt + 1);
  const next = prompt < 0 ? -1 : after.findIndex(isRootUserTurnBoundary);
  const own = (next < 0 ? after : after.slice(0, next)).filter((message) => {
    const timer = timerOf(message);
    return (
      timer !== undefined &&
      (timer.turnId === undefined ? prompt >= 0 : timer.turnId === ended.id) &&
      (timer.completedAt === null || timer.completedAt >= ended.startedAtMs)
    );
  });
  const paused = chatTurnPausedDurationMs(ended);
  if (own.length === 0)
    return [
      {
        type: 'message.upserted',
        chatId,
        message: {
          id: chatTurnTimerId(ended.id),
          role: 'system',
          timestamp: ended.startedAtMs,
          blocks: [
            {
              type: 'turn_timer',
              turnId: ended.id,
              userMessageId,
              startedAt: ended.startedAtMs,
              completedAt: endedAtMs,
              accumulatedPausedDurationMs: paused,
              ...(ended.outcome && { outcome: ended.outcome }),
            },
          ],
        },
      },
    ];
  return closeOpenPersistedTurnTimers(own, endedAtMs).flatMap(
    (message, index): ChatCoreMutation[] =>
      message === own[index]
        ? []
        : [
            {
              type: 'message.upserted',
              chatId,
              message: {
                ...message,
                blocks: message.blocks.map((block) =>
                  block.type === 'turn_timer' && ended.pauses.length > 0
                    ? { ...block, accumulatedPausedDurationMs: paused }
                    : block,
                ),
              },
            },
          ],
  );
}
