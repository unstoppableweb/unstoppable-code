import type { DigestArchiveItem } from '@/lib/digests/digest-profile-contracts';

export class InvalidMemberCursorError extends Error {
  constructor() {
    super('The member section cursor is invalid');
    this.name = 'InvalidMemberCursorError';
  }
}

/**
 * Retain the digest service's two-tier archive ordering while making every
 * tie deterministic. The service has already authorized and bounded this
 * list; this only orders and pages that returned subset, never the full store.
 */
export function orderMemberProfileDigests(
  items: readonly DigestArchiveItem[],
): DigestArchiveItem[] {
  return [...items].sort((left, right) => {
    const leftReady = left.status === 'READY';
    const rightReady = right.status === 'READY';
    if (leftReady !== rightReady) return leftReady ? 1 : -1;

    if (!leftReady) {
      const byCreatedAt = right.createdAt.localeCompare(left.createdAt);
      if (byCreatedAt !== 0) return byCreatedAt;
    } else {
      const byPeriodStart = right.periodStart.localeCompare(left.periodStart);
      if (byPeriodStart !== 0) return byPeriodStart;
      const byCreatedAt = right.createdAt.localeCompare(left.createdAt);
      if (byCreatedAt !== 0) return byCreatedAt;
    }
    return right.externalId.localeCompare(left.externalId);
  });
}

/**
 * Pages an already-authorized bounded list with an external-id cursor.
 * Unknown cursors are rejected instead of silently restarting at page one.
 */
export function pageAuthorizedMemberItems<T extends { externalId: string }>(
  items: readonly T[],
  cursor: string | null,
  limit: number,
): { items: T[]; nextCursor: string | null } {
  let startIndex = 0;
  if (cursor !== null) {
    const cursorIndex = items.findIndex((item) => item.externalId === cursor);
    if (cursorIndex < 0) throw new InvalidMemberCursorError();
    startIndex = cursorIndex + 1;
  }

  const page = items.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + page.length < items.length;
  const lastItem = page.at(-1);
  return {
    items: page,
    nextCursor: hasMore && lastItem ? lastItem.externalId : null,
  };
}

/** The browser services use opaque cursors; MCP exposes only the last UUID. */
export function externalIdNextCursor<T extends { id: string }>(
  serviceNextCursor: string | null,
  items: readonly T[],
): string | null {
  if (serviceNextCursor === null) return null;
  const lastItem = items.at(-1);
  if (!lastItem) throw new Error('A non-terminal page must have an item');
  return lastItem.id;
}
