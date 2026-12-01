import type { FeedItemType } from '@canopy/protocol';
import type { FeedCursorPayload } from '@/lib/feed/feed-types';
import { canonicalUuidSchema } from './common';

// UUID v5 uses fixed version/variant bits, leaving 122 bits for the activity
// cursor payload: asOf(42) + occurredAt(42) + sourceId(31) + itemType(4) +
// namespace(3). Times are milliseconds after the Unix epoch, through the
// largest instant representable by 42 unsigned bits (in 2109).
const CURSOR_TIME_BITS = BigInt(42);
const CURSOR_SOURCE_ID_BITS = BigInt(31);
const CURSOR_ITEM_TYPE_BITS = BigInt(4);
const CURSOR_NAMESPACE_BITS = BigInt(3);
const CURSOR_PAYLOAD_BITS =
  CURSOR_TIME_BITS * BigInt(2) +
  CURSOR_SOURCE_ID_BITS +
  CURSOR_ITEM_TYPE_BITS +
  CURSOR_NAMESPACE_BITS;
const MAX_CURSOR_TIME_MS = (BigInt(1) << CURSOR_TIME_BITS) - BigInt(1);
const MAX_CURSOR_SOURCE_ID = (BigInt(1) << CURSOR_SOURCE_ID_BITS) - BigInt(1);
const ACTIVITY_CURSOR_NAMESPACE = BigInt(0b101);

type ActivityCursorInput = Omit<FeedCursorPayload, 'v'> & { v: number };

/**
 * Explicit stable codes. Do not derive these from FEED_ITEM_TYPES order: these
 * values are part of the opaque UUID cursor wire format.
 */
const FEED_ITEM_TYPE_CODES = {
  pr_opened: 0,
  pr_merged: 1,
  plan_approved: 2,
  plan_shared: 3,
  plan_updated: 4,
  run_shared: 5,
  worktree_started: 6,
  worktree_updated: 7,
  agent_session: 8,
  pipeline_run: 9,
  run_failed: 10,
} satisfies Record<FeedItemType, number>;

function feedItemTypeForCode(code: number): FeedItemType | null {
  switch (code) {
    case 0:
      return 'pr_opened';
    case 1:
      return 'pr_merged';
    case 2:
      return 'plan_approved';
    case 3:
      return 'plan_shared';
    case 4:
      return 'plan_updated';
    case 5:
      return 'run_shared';
    case 6:
      return 'worktree_started';
    case 7:
      return 'worktree_updated';
    case 8:
      return 'agent_session';
    case 9:
      return 'pipeline_run';
    case 10:
      return 'run_failed';
    default:
      return null;
  }
}

function feedItemTypeCode(type: FeedItemType): number {
  return FEED_ITEM_TYPE_CODES[type];
}

function timestampMilliseconds(value: string): bigint | null {
  const milliseconds = new Date(value).getTime();
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 0 ||
    BigInt(milliseconds) > MAX_CURSOR_TIME_MS
  ) {
    return null;
  }
  // Cursor payloads are produced from Date#toISOString by the feed service.
  // Requiring that canonical form makes re-encoding lossless to the millisecond.
  try {
    if (new Date(milliseconds).toISOString() !== value) return null;
  } catch {
    return null;
  }
  return BigInt(milliseconds);
}

function composePayload(payload: ActivityCursorInput): bigint | null {
  if (payload.v !== 1) return null;
  const asOf = timestampMilliseconds(payload.asOf);
  const occurredAt = timestampMilliseconds(payload.occurredAt);
  if (asOf === null || occurredAt === null) return null;
  if (occurredAt > asOf) return null;
  if (
    !Number.isSafeInteger(payload.sourceId) ||
    payload.sourceId <= 0 ||
    BigInt(payload.sourceId) > MAX_CURSOR_SOURCE_ID
  ) {
    return null;
  }

  return (
    (((((((asOf << CURSOR_TIME_BITS) | occurredAt) << CURSOR_SOURCE_ID_BITS) |
      BigInt(payload.sourceId)) <<
      CURSOR_ITEM_TYPE_BITS) |
      BigInt(feedItemTypeCode(payload.itemType))) <<
      CURSOR_NAMESPACE_BITS) |
    ACTIVITY_CURSOR_NAMESPACE
  );
}

function isFixedUuidBit(bitIndex: number): boolean {
  return (
    (bitIndex >= 48 && bitIndex <= 51) || bitIndex === 64 || bitIndex === 65
  );
}

function uuidFromPayload(payload: bigint): string {
  let value = BigInt(0);
  let payloadBitIndex = 0;
  for (let bitIndex = 0; bitIndex < 128; bitIndex += 1) {
    let bit: bigint;
    if (bitIndex >= 48 && bitIndex <= 51) {
      bit = BigInt((5 >> (51 - bitIndex)) & 1);
    } else if (bitIndex === 64) {
      bit = BigInt(1);
    } else if (bitIndex === 65) {
      bit = BigInt(0);
    } else {
      bit =
        (payload >> BigInt(Number(CURSOR_PAYLOAD_BITS) - 1 - payloadBitIndex)) &
        BigInt(1);
      payloadBitIndex += 1;
    }
    value = (value << BigInt(1)) | bit;
  }

  const hex = value.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function payloadFromUuid(cursor: string): bigint | null {
  if (cursor.length !== 36 || !canonicalUuidSchema.safeParse(cursor).success) {
    return null;
  }
  const hex = cursor.replaceAll('-', '');
  const value = BigInt(`0x${hex}`);
  if (((value >> BigInt(76)) & BigInt(0xf)) !== BigInt(5)) return null;
  if (((value >> BigInt(62)) & BigInt(0x3)) !== BigInt(0b10)) return null;

  let payload = BigInt(0);
  for (let bitIndex = 0; bitIndex < 128; bitIndex += 1) {
    if (isFixedUuidBit(bitIndex)) continue;
    payload =
      (payload << BigInt(1)) | ((value >> BigInt(127 - bitIndex)) & BigInt(1));
  }
  return payload;
}

/** Encodes a feed key as a deterministic, reversible canonical UUID v5. */
export function encodeActivityCursor(
  payload: ActivityCursorInput,
): string | null {
  const composed = composePayload(payload);
  if (composed === null) return null;
  const cursor = uuidFromPayload(composed);
  return canonicalUuidSchema.safeParse(cursor).success ? cursor : null;
}

/** Decodes only this activity cursor namespace and its supported field ranges. */
export function decodeActivityCursor(cursor: string): FeedCursorPayload | null {
  const packed = payloadFromUuid(cursor);
  if (packed === null) return null;

  let payload = packed;
  const namespace =
    payload & ((BigInt(1) << CURSOR_NAMESPACE_BITS) - BigInt(1));
  payload >>= CURSOR_NAMESPACE_BITS;
  if (namespace !== ACTIVITY_CURSOR_NAMESPACE) return null;

  const typeCode = Number(
    payload & ((BigInt(1) << CURSOR_ITEM_TYPE_BITS) - BigInt(1)),
  );
  payload >>= CURSOR_ITEM_TYPE_BITS;
  const itemType = feedItemTypeForCode(typeCode);
  if (itemType === null) return null;

  const sourceId = payload & ((BigInt(1) << CURSOR_SOURCE_ID_BITS) - BigInt(1));
  payload >>= CURSOR_SOURCE_ID_BITS;
  const occurredAt = payload & ((BigInt(1) << CURSOR_TIME_BITS) - BigInt(1));
  payload >>= CURSOR_TIME_BITS;
  const asOf = payload & ((BigInt(1) << CURSOR_TIME_BITS) - BigInt(1));

  if (
    sourceId === BigInt(0) ||
    sourceId > MAX_CURSOR_SOURCE_ID ||
    occurredAt > MAX_CURSOR_TIME_MS ||
    asOf > MAX_CURSOR_TIME_MS ||
    occurredAt > asOf
  ) {
    return null;
  }

  return {
    v: 1,
    asOf: new Date(Number(asOf)).toISOString(),
    occurredAt: new Date(Number(occurredAt)).toISOString(),
    itemType,
    sourceId: Number(sourceId),
  };
}
