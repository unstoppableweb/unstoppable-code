interface OrderedMessage {
  readonly id: string;
  readonly seq: number;
  readonly turnId?: string | null;
  readonly historySegment?: number;
}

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

export function historySegmentOf(row: {
  readonly historySegment?: number;
}): number {
  return row.historySegment ?? 0;
}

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
  const segments = [
    ...new Set(ordered.map((message) => message.historySegment ?? 0)),
  ].sort((left, right) => left - right);
  return segments.length <= 1
    ? ordered
    : segments.flatMap((segment) =>
        ordered.filter((message) => (message.historySegment ?? 0) === segment),
      );
}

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
