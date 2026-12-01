// ---------------------------------------------------------------------------
// The cloud transcript's order, shared by the v2 presentation and the web
// core's transcript page (CAN-4157). Pure, with no runtime imports, so server
// code can use it.
// ---------------------------------------------------------------------------

/** The fields of a message the transcript order reads. */
interface OrderedMessage {
  readonly id: string;
  readonly seq: number;
  readonly turnId?: string | null;
  readonly historySegment?: number;
}

/** The fields of a turn the transcript order reads. */
interface OrderedTurn {
  readonly turnId: string;
  readonly status: string;
  readonly queueOrder: string;
  readonly historySegment?: number;
}

export function compareDecimal(left: string, right: string): number {
  const leftValue = BigInt(left);
  const rightValue = BigInt(right);
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

/**
 * The session of a chained transcript a row comes from (REG-3022 C3): 0 for
 * the current session, negative for earlier ones. Sequences and queue orders
 * restart in every session, so rows order by session first.
 */
export function historySegmentOf(row: {
  readonly historySegment?: number;
}): number {
  return row.historySegment ?? 0;
}

/** Transcript order: session, then Core's sequence, then id. */
export function compareMessages(
  left: OrderedMessage,
  right: OrderedMessage,
): number {
  return (
    historySegmentOf(left) - historySegmentOf(right) ||
    left.seq - right.seq ||
    left.id.localeCompare(right.id)
  );
}

export function compareTurns(left: OrderedTurn, right: OrderedTurn): number {
  return (
    historySegmentOf(left) - historySegmentOf(right) ||
    compareDecimal(left.queueOrder, right.queueOrder) ||
    left.turnId.localeCompare(right.turnId)
  );
}

/**
 * The transcript: messages of no listed turn first, then each turn's in turn
 * order, so an answer follows its own prompt even when Core wrote a later
 * prompt first. A queued turn's messages show in the queue, not here.
 */
export function orderConversationMessages<M extends OrderedMessage>(
  turns: readonly OrderedTurn[],
  messages: readonly M[],
): readonly M[] {
  const turnIds = new Set(turns.map((turn) => turn.turnId));
  const messagesByTurn = new Map<string, M[]>();
  const unowned: M[] = [];
  for (const message of messages) {
    if (typeof message.turnId !== 'string' || !turnIds.has(message.turnId)) {
      unowned.push(message);
      continue;
    }
    const owned = messagesByTurn.get(message.turnId) ?? [];
    owned.push(message);
    messagesByTurn.set(message.turnId, owned);
  }

  const owned = [...turns]
    .sort(compareTurns)
    .filter((turn) => turn.status !== 'QUEUED')
    .flatMap((turn) =>
      (messagesByTurn.get(turn.turnId) ?? []).sort(compareMessages),
    );
  const ordered = [...unowned.sort(compareMessages), ...owned];
  // A chained transcript (REG-3022 C3) reads session by session, oldest
  // first, each in that order; a chat on one session is unchanged.
  const segments = [
    ...new Set(ordered.map((message) => message.historySegment ?? 0)),
  ].sort((left, right) => left - right);
  return segments.length <= 1
    ? ordered
    : segments.flatMap((segment) =>
        ordered.filter((message) => (message.historySegment ?? 0) === segment),
      );
}

/**
 * The rows of the turns Core still has queued or running, which a snapshot
 * returns apart from its history window and its `historyCount` (REG-3112).
 */
export function outstandingRowIds(
  turns: readonly Pick<OrderedTurn, 'turnId' | 'status'>[],
  messages: readonly Pick<OrderedMessage, 'id' | 'turnId'>[],
): Set<string> {
  const open = new Set(
    turns.flatMap((turn) =>
      turn.status === 'QUEUED' || turn.status === 'RUNNING'
        ? [turn.turnId]
        : [],
    ),
  );
  return new Set(
    messages.flatMap((message) =>
      typeof message.turnId === 'string' && open.has(message.turnId)
        ? [message.id]
        : [],
    ),
  );
}
