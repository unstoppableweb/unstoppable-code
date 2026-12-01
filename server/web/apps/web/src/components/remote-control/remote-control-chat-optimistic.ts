import type { RemoteControlChatMessageView } from './remote-control-types';

const AUTHORITATIVE_EVENT_SKEW_MS = 1_000;

export function createOptimisticRemoteControlTurn(input: {
  scope: 'worktree' | 'standalone';
  localChatId: string;
  text: string;
  nowMs?: number;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
}): RemoteControlChatMessageView[] {
  const nowMs = input.nowMs ?? Date.now();
  const occurredAt = new Date(nowMs).toISOString();
  const base = `optimistic-${String(nowMs)}`;
  const route = {
    scope: input.scope,
    localChatId: input.localChatId,
    workspaceLocalId: input.workspaceLocalId,
    worktreeLocalId: input.worktreeLocalId,
  };

  return [
    {
      ...route,
      localMessageId: `${base}-user`,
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

/**
 * A per-turn timer row. Two shapes exist: the synthetic live row the
 * desktop emits for portal-initiated turns (`<userMessageId>:turn-timer`)
 * and the desktop renderer's own persisted timer message (arbitrary id, a
 * single turn_timer part, no content). Neither may be hoisted next to its
 * user message like other `<userMessageId>:*` children: while streaming the
 * timer is the "agent is working" indicator and belongs at the bottom of
 * the transcript; once complete it belongs at the END of its turn.
 */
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

/**
 * The timer that heads a turn the agent started on its own (a wake, or the
 * continuation after a tools load), read as the shared turn grouping reads
 * it: a timer naming its cause and not anchored to a prompt in the
 * transcript. It opens its turn rather than closing one, so it keeps its
 * place while running and starts a new timer segment.
 */
function isTurnHeadTimer(
  message: RemoteControlChatMessageView,
  userMessageIds: ReadonlySet<string>,
): boolean {
  if (!isTurnTimerMessage(message)) return false;
  const part: unknown = Array.isArray(message.parts)
    ? message.parts[0]
    : undefined;
  if (!isPlainRecord(part) || !isPlainRecord(part.data)) return false;
  const { data } = part;
  if (typeof data.turnId !== 'string') return false;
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

/** Largest completed timestamp among a message's turn_timer parts. */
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

/**
 * Whether `messages` contains a live streaming turn-timer row — one that
 * {@link orderRemoteControlChatMessagesForDisplay} pushes to the transcript tail and
 * whose renderer shows its own ticking "Working…" spinner. Used to suppress
 * the transcript-level fallback `<TurnTimer isStreaming />` so the working
 * indicator never doubles up (CAN-2342); the fallback still covers the
 * send→timer-frame gap, when no timer row exists yet.
 */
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

/**
 * Chronological sort key. The desktop renderer creates its timer message at
 * turn START (its `occurredAt` is the start time) and only mutates the
 * block's `completedAt` — sorting that row by `occurredAt` would pin the
 * "Completed in M:SS" line directly under the user message, ABOVE the
 * turn's content. Completed timers therefore sort by completion time.
 */
function messageSortKey(message: RemoteControlChatMessageView): string {
  const completedAt = timerCompletedAtMs(message);
  if (completedAt === null) return message.occurredAt;
  const completedIso = new Date(completedAt).toISOString();
  return completedIso > message.occurredAt ? completedIso : message.occurredAt;
}

/**
 * A turn has exactly one timer, but up to two rows can arrive for it: the
 * synthetic live `:turn-timer` row and the desktop renderer's persisted
 * timer message. Keep one per turn segment — the completed one with the
 * latest completion (drop in-flight rows once their turn has completed) —
 * besides a wake's own head timer, which always stays.
 */
function dedupeTurnTimers(
  messages: RemoteControlChatMessageView[],
  userMessageIds: ReadonlySet<string>,
): RemoteControlChatMessageView[] {
  const result: RemoteControlChatMessageView[] = [];
  let segmentStart = 0;

  const flushSegment = (end: number): void => {
    const segment = result.slice(segmentStart, end);
    // A wake's own timer heads its segment and carries its cause, which the
    // wake row is built from; it is never deduplicated away. The segment's
    // other timers still reduce to one.
    const head =
      segment[0] !== undefined && isTurnHeadTimer(segment[0], userMessageIds)
        ? segment[0]
        : undefined;
    const timers = segment.filter(
      (message) => isTurnTimerMessage(message) && message !== head,
    );
    if (timers.length <= 1) return;
    const completed = timers.filter((t) => timerCompletedAtMs(t) !== null);
    const keep =
      completed.length > 0
        ? completed.reduce((best, t) =>
            (timerCompletedAtMs(t) ?? 0) >= (timerCompletedAtMs(best) ?? 0)
              ? t
              : best,
          )
        : timers[timers.length - 1];
    const filtered = segment.filter(
      (m) => !isTurnTimerMessage(m) || m === keep || m === head,
    );
    result.splice(segmentStart, segment.length, ...filtered);
  };

  for (const message of messages) {
    if (
      (message.role === 'user' || isTurnHeadTimer(message, userMessageIds)) &&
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
  // A wake's own timer opens its turn, so it sorts by its start: sorted by
  // its completion, a reply written before the wake's run completed would
  // come first and fall into the previous turn.
  const promptIds = new Set(
    messages
      .filter((message) => message.role === 'user')
      .map((message) => message.localMessageId),
  );
  // Each key once: the comparator runs O(n log n) times, and reading a
  // timer's parts each time is what a long transcript pays for.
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
