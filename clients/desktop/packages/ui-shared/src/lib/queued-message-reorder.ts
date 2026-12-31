/**
 * Computes destination `beforeEntryId` anchors for single-step queued message
 * moves among movable entries. `null` appends to the tail; `undefined` disables
 * that direction (at a boundary, fewer than two movable rows, or when this row
 * itself cannot move).
 */
export interface QueuedEntryMoves {
  readonly moveUpBeforeId: string | undefined;
  readonly moveDownBeforeId: string | null | undefined;
}

export function queuedEntryMoves(
  ids: readonly string[],
  index: number,
  isUnavailable?: (id: string) => boolean,
): QueuedEntryMoves {
  const id = ids[index];
  if (id === undefined || isUnavailable?.(id) === true) {
    return { moveUpBeforeId: undefined, moveDownBeforeId: undefined };
  }
  const movable = isUnavailable
    ? ids.filter((candidate) => !isUnavailable(candidate))
    : ids;
  const pos = movable.indexOf(id);
  if (movable.length < 2 || pos === -1) {
    return { moveUpBeforeId: undefined, moveDownBeforeId: undefined };
  }
  return {
    moveUpBeforeId: pos > 0 ? movable[pos - 1] : undefined,
    moveDownBeforeId:
      pos < movable.length - 1 ? (movable[pos + 2] ?? null) : undefined,
  };
}
