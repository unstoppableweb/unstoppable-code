import type { RemoteControlChatMessageView } from './remote-control-types';

const AUTHORITATIVE_EVENT_SKEW_MS = 1_000;

export function createOptimisticRemoteControlTurn(input: {
  scope: 'worktree' | 'standalone';
  localChatId: string;
  text: string;
  nowMs?: number;
  userMessageId?: string;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}): RemoteControlChatMessageView[] {
  const nowMs = input.nowMs ?? Date.now();
  const occurredAt = new Date(nowMs).toISOString();
  const base = `optimistic-${input.userMessageId ?? String(nowMs)}`;
  const route = {
    scope: input.scope,
    ...(input.userMessageId
      ? { optimisticUserMessageId: input.userMessageId }
      : {}),
    localChatId: input.localChatId,
    workspaceLocalId: input.workspaceLocalId,
    worktreeLocalId: input.worktreeLocalId,
  };

  return [
    {
      ...route,
      localMessageId: input.userMessageId ?? `${base}-user`,
      role: 'user',
      status: 'complete',
      content: input.text,
      occurredAt,
    },
    {
      ...route,
      localMessageId: `${base}-assistant`,
      role: 'assistant',
      status: 'pending',
      content: '',
      occurredAt,
    },
  ];
}

function occurredAtMs(message: RemoteControlChatMessageView): number {
  const value = Date.parse(message.occurredAt);
  return Number.isFinite(value) ? value : 0;
}

function sameChat(
  left: RemoteControlChatMessageView,
  right: RemoteControlChatMessageView,
): boolean {
  return left.scope === right.scope && left.localChatId === right.localChatId;
}

function hasAuthoritativeReplacement(
  optimistic: RemoteControlChatMessageView,
  authoritative: readonly RemoteControlChatMessageView[],
): boolean {
  const optimisticAt = occurredAtMs(optimistic);
  return authoritative.some((message) => {
    if (!sameChat(optimistic, message)) return false;
    if (optimistic.optimisticUserMessageId !== undefined) {
      return (
        message.role === 'user' &&
        message.localMessageId === optimistic.optimisticUserMessageId
      );
    }
    if (message.localMessageId === optimistic.localMessageId) return true;
    if (message.role !== optimistic.role) return false;
    if (occurredAtMs(message) < optimisticAt - AUTHORITATIVE_EVENT_SKEW_MS) {
      return false;
    }
    if (optimistic.role === 'user') {
      return message.content === optimistic.content;
    }
    return true;
  });
}

export function pruneOptimisticChatMessages(
  optimistic: readonly RemoteControlChatMessageView[],
  authoritative: readonly RemoteControlChatMessageView[],
): RemoteControlChatMessageView[] {
  return optimistic.filter(
    (message) => !hasAuthoritativeReplacement(message, authoritative),
  );
}

export function mergeOptimisticChatMessages(
  authoritative: readonly RemoteControlChatMessageView[],
  optimistic: readonly RemoteControlChatMessageView[],
): RemoteControlChatMessageView[] {
  return orderRemoteControlChatMessagesForDisplay([
    ...authoritative,
    ...pruneOptimisticChatMessages(optimistic, authoritative),
  ]);
}

function parentUserMessageId(
  message: RemoteControlChatMessageView,
): string | null {
  if (message.role === 'user') return null;
  const separatorIndex = message.localMessageId.indexOf(':');
  if (separatorIndex <= 0) return null;
  return message.localMessageId.slice(0, separatorIndex);
}

function partKindOf(part: unknown): string | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const record = part as Record<string, unknown>;
  const kind = record.kind ?? record.type;
  return typeof kind === 'string' ? kind : undefined;
}

function isTurnTimerMessage(message: RemoteControlChatMessageView): boolean {
  if (message.localMessageId.endsWith(':turn-timer')) return true;
  if (message.content) return false;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return (
    parts.length > 0 && parts.every((part) => partKindOf(part) === 'turn_timer')
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timerData(
  message: RemoteControlChatMessageView,
): Record<string, unknown> | undefined {
  const part: unknown = Array.isArray(message.parts)
    ? message.parts[0]
    : undefined;
  return isPlainRecord(part) && isPlainRecord(part.data)
    ? part.data
    : undefined;
}

function isTurnHeadTimer(
  message: RemoteControlChatMessageView,
  userMessageIds: ReadonlySet<string>,
): boolean {
  if (!isTurnTimerMessage(message)) return false;
  const data = timerData(message);
  if (typeof data?.turnId !== 'string') return false;
  let spawnedBy: unknown = data.spawnedBy;
  if (typeof spawnedBy === 'string') {
    try {
      spawnedBy = JSON.parse(spawnedBy);
    } catch {
      return false;
    }
  }
  if (!isPlainRecord(spawnedBy)) return false;
  const anchor = data.userMessageId;
  return (
    typeof anchor !== 'string' ||
    !userMessageIds.has(anchor) ||
    spawnedBy.toolsLoaded === true
  );
}

function timerCompletedAtMs(
  message: RemoteControlChatMessageView,
): number | null {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  let max: number | null = null;
  for (const part of parts) {
    if (partKindOf(part) !== 'turn_timer') continue;
    const record = part as Record<string, unknown>;
    const data =
      typeof record.data === 'object' && record.data !== null
        ? (record.data as Record<string, unknown>)
        : {};
    if (typeof data.completedAt === 'number') {
      max = max === null ? data.completedAt : Math.max(max, data.completedAt);
    }
  }
  return max;
}

export function hasLiveStreamingTimer(
  messages: readonly RemoteControlChatMessageView[],
): boolean {
  return messages.some(
    (message) =>
      isTurnTimerMessage(message) &&
      message.status === 'streaming' &&
      timerCompletedAtMs(message) === null,
  );
}

function messageSortKey(message: RemoteControlChatMessageView): string {
  const completedAt = timerCompletedAtMs(message);
  if (completedAt === null) return message.occurredAt;
  const completedIso = new Date(completedAt).toISOString();
  return completedIso > message.occurredAt ? completedIso : message.occurredAt;
}

function startsAfterRun(
  message: RemoteControlChatMessageView,
  previous: RemoteControlChatMessageView,
): boolean {
  const end = timerCompletedAtMs(previous);
  if (end === null || previous === message) return false;
  const current = timerData(message);
  if (typeof current?.startedAt !== 'number' || current.startedAt < end)
    return false;
  return (
    typeof current.turnId !== 'string' ||
    timerData(previous)?.turnId !== current.turnId
  );
}

function dedupeTurnTimers(
  messages: RemoteControlChatMessageView[],
  userMessageIds: ReadonlySet<string>,
): RemoteControlChatMessageView[] {
  const result: RemoteControlChatMessageView[] = [];
  let segmentStart = 0;

  const flushSegment = (end: number): void => {
    const segment = result.slice(segmentStart, end);
    const head =
      segment[0] !== undefined && isTurnHeadTimer(segment[0], userMessageIds)
        ? segment[0]
        : undefined;
    const timers = segment.filter(
      (message) => isTurnTimerMessage(message) && message !== head,
    );
    if (timers.length <= 1) return;
    const completed = timers.filter((t) => timerCompletedAtMs(t) !== null);
    const latest = completed.reduce<RemoteControlChatMessageView | undefined>(
      (best, t) =>
        !best || (timerCompletedAtMs(t) ?? 0) >= (timerCompletedAtMs(best) ?? 0)
          ? t
          : best,
      undefined,
    );
    const last = timers[timers.length - 1];
    const keep = latest && !startsAfterRun(last, latest) ? latest : last;
    const resumed = completed.some((previous) =>
      startsAfterRun(keep, previous),
    );
    const filtered = segment.flatMap<RemoteControlChatMessageView>(
      (message) => {
        if (message === keep)
          return [resumed ? { ...keep, resumedTurnTimer: true } : keep];
        return !isTurnTimerMessage(message) || message === head
          ? [message]
          : [];
      },
    );
    result.splice(segmentStart, segment.length, ...filtered);
  };

  for (const message of messages) {
    if (
      ((message.role === 'user' && !message.continuesTurn) ||
        isTurnHeadTimer(message, userMessageIds)) &&
      result.length > segmentStart
    ) {
      flushSegment(result.length);
      segmentStart = result.length;
    }
    result.push(message);
  }
  flushSegment(result.length);
  return result;
}

export function orderRemoteControlChatMessagesForDisplay(
  messages: readonly RemoteControlChatMessageView[],
): RemoteControlChatMessageView[] {
  const promptIds = new Set(
    messages
      .filter((message) => message.role === 'user')
      .map((message) => message.localMessageId),
  );
  const sortKeys = new Map(
    messages.map((message) => [
      message,
      isTurnHeadTimer(message, promptIds)
        ? message.occurredAt
        : messageSortKey(message),
    ]),
  );
  const sortKey = (message: RemoteControlChatMessageView): string =>
    sortKeys.get(message) ?? messageSortKey(message);
  const chronological = messages
    .slice()
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  const presentationOrdered = messages
    .filter((message) => message.presentationOrder !== undefined)
    .sort(
      (a, b) =>
        (a.presentationOrder ?? 0) - (b.presentationOrder ?? 0) ||
        sortKey(a).localeCompare(sortKey(b)),
    );
  let presentationIndex = 0;
  for (let index = 0; index < chronological.length; index++) {
    if (chronological[index]?.presentationOrder === undefined) continue;
    const orderedMessage = presentationOrdered[presentationIndex++];
    if (orderedMessage !== undefined) chronological[index] = orderedMessage;
  }
  const userMessageIds = new Set(
    chronological
      .filter((message) => message.role === 'user')
      .map((message) => message.localMessageId),
  );
  const groupedByUser = new Map<string, RemoteControlChatMessageView[]>();

  for (const message of chronological) {
    if (isTurnTimerMessage(message)) continue;
    const parentId = parentUserMessageId(message);
    if (!parentId || !userMessageIds.has(parentId)) continue;
    const grouped = groupedByUser.get(parentId) ?? [];
    grouped.push(message);
    groupedByUser.set(parentId, grouped);
  }

  const emitted = new Set<string>();
  const ordered: RemoteControlChatMessageView[] = [];
  const streamingTimers: RemoteControlChatMessageView[] = [];
  for (const message of chronological) {
    const messageKey = `${message.scope}:${message.localChatId}:${message.localMessageId}`;
    if (emitted.has(messageKey)) continue;
    if (isTurnTimerMessage(message)) {
      emitted.add(messageKey);
      if (
        message.status === 'streaming' &&
        timerCompletedAtMs(message) === null &&
        !isTurnHeadTimer(message, userMessageIds)
      ) {
        streamingTimers.push(message);
      } else {
        ordered.push(message);
      }
      continue;
    }
    const parentId = parentUserMessageId(message);
    if (parentId && userMessageIds.has(parentId)) continue;

    ordered.push(message);
    emitted.add(messageKey);

    if (message.role !== 'user') continue;
    for (const grouped of groupedByUser.get(message.localMessageId) ?? []) {
      const groupedKey = `${grouped.scope}:${grouped.localChatId}:${grouped.localMessageId}`;
      if (emitted.has(groupedKey)) continue;
      ordered.push(grouped);
      emitted.add(groupedKey);
    }
  }

  return dedupeTurnTimers([...ordered, ...streamingTimers], userMessageIds);
}
