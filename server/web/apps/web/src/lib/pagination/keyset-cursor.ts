// ---------------------------------------------------------------------------
// Generic keyset (timestamp + id) cursor encode/decode.
//
// Cursors are opaque base64url strings carrying the last row's sort timestamp
// (`ts`, ISO) and public id (`id`). Malformed or wrong-version cursors decode
// to `null` so the caller transparently falls back to the first page rather
// than erroring (same contract as `decodeFeedCursor`).
// ---------------------------------------------------------------------------

import { isUuid } from '@/lib/uuid';

export interface KeysetCursor {
  ts: string;
  id: string;
}

interface KeysetCursorPayload extends KeysetCursor {
  v: 1;
}

export function encodeKeysetCursor(cursor: KeysetCursor): string {
  const payload: KeysetCursorPayload = { v: 1, ts: cursor.ts, id: cursor.id };
  const json = JSON.stringify(payload);
  return Buffer.from(json, 'utf8').toString('base64url');
}

// Require an ISO-8601 date-time prefix so numeric strings like "0" (which
// `new Date()` happily coerces to the epoch) are rejected as malformed.
const ISO_DATE_TIME_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function isValidIso(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ISO_DATE_TIME_PREFIX.test(value) &&
    !Number.isNaN(new Date(value).getTime())
  );
}

// `id` is compared against a `@db.Uuid` column (`externalId`). A non-UUID value
// makes Prisma throw a validation error instead of returning rows, so a tampered
// cursor must decode to `null` and fall back to the first page (cursor contract).
function isUuidId(value: unknown): value is string {
  return typeof value === 'string' && isUuid(value);
}

export function decodeKeysetCursor(raw: string): KeysetCursor | null {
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
  if (!isValidIso(record.ts)) {
    return null;
  }
  if (!isUuidId(record.id)) {
    return null;
  }
  return { ts: record.ts, id: record.id };
}
