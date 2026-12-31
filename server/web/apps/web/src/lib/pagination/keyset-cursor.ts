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

const ISO_DATE_TIME_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function isValidIso(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ISO_DATE_TIME_PREFIX.test(value) &&
    !Number.isNaN(new Date(value).getTime())
  );
}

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
