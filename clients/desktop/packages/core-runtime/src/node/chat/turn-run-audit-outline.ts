import { isRecord } from '../type-guards';

export type AuditFrameRole = 'start' | 'usage';

export interface AuditFrame {
  readonly json: string;
  readonly cut?: true;
  readonly role?: AuditFrameRole;
  readonly sessionId?: string;
  readonly final?: true;
}

function cutText(value: unknown, max: number): unknown {
  if (typeof value === 'string')
    return value.length > max ? `${value.slice(0, max)}…` : value;
  if (Array.isArray(value)) return value.map((entry) => cutText(entry, max));
  return isRecord(value) ? cutRecord(value, max) : value;
}

export function cutRecord(
  record: Record<string, unknown>,
  max: number,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [key, cutText(entry, max)]),
  );
}

const SCALARS = [
  'duration_api_ms',
  'duration_ms',
  'is_error',
  'num_turns',
  'parent_tool_use_id',
  'session_id',
  'stop_reason',
  'subtype',
  'terminal_reason',
  'threadId',
  'thread_id',
  'total_cost_usd',
  'turnId',
  'turn_id',
  'type',
  'uuid',
] as const;

function outline(payload: Record<string, unknown>): Record<string, unknown> {
  const pick = (
    from: Record<string, unknown>,
    keys: readonly string[],
  ): Record<string, unknown> =>
    Object.fromEntries(
      keys.flatMap((key) => (key in from ? [[key, from[key]]] : [])),
    );
  return {
    ...pick(payload, SCALARS),
    ...pick(payload, ['usage', 'modelUsage']),
    ...(isRecord(payload.message) && {
      message: {
        ...pick(payload.message, ['id', 'type', 'role', 'model', 'usage']),
        content: [],
      },
    }),
    ...(isRecord(payload.item) && { item: pick(payload.item, ['id', 'type']) }),
    ...(isRecord(payload.turn) && {
      turn: pick(payload.turn, ['id', 'status']),
    }),
  };
}

export const bytesOf = (json: string): number => Buffer.byteLength(json);

export function outlineOf(
  payload: Record<string, unknown>,
  maxBytes: number,
): { readonly json: string; readonly cut: true } | undefined {
  const json = JSON.stringify(cutRecord(outline(payload), 256));
  return bytesOf(json) <= maxBytes ? { json, cut: true } : undefined;
}
