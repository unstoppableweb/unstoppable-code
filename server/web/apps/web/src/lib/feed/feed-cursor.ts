// ---------------------------------------------------------------------------
// Feed keyset cursor encode/decode (CAN-373).
//
// Cursors are opaque base64url strings. Malformed or wrong-version cursors
// decode to `null` so the caller transparently falls back to the first page
// rather than erroring.
// ---------------------------------------------------------------------------

import { FEED_ITEM_TYPES, type FeedItemType } from '@canopy/protocol';
import type { FeedCursorPayload } from './feed-types';

export function encodeFeedCursor(payload: FeedCursorPayload): string {
  const json = JSON.stringify(payload);
  return Buffer.from(json, 'utf8').toString('base64url');
}

function isFeedItemType(value: unknown): value is FeedItemType {
  return (
    typeof value === 'string' &&
    FEED_ITEM_TYPES.some((entry) => entry === value)
  );
}

function isValidIso(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

export function decodeFeedCursor(raw: string): FeedCursorPayload | null {
  let parsed: unknown;
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record: Record<string, unknown> = { ...parsed };
  if (record.v !== 1) {
    return null;
  }
  if (!isValidIso(record.asOf) || !isValidIso(record.occurredAt)) {
    return null;
  }
  if (!isFeedItemType(record.itemType)) {
    return null;
  }
  if (
    typeof record.sourceId !== 'number' ||
    !Number.isInteger(record.sourceId)
  ) {
    return null;
  }
  return {
    v: 1,
    asOf: record.asOf,
    occurredAt: record.occurredAt,
    itemType: record.itemType,
    sourceId: record.sourceId,
  };
}
