import { isRecord } from '@canopy/core-runtime/node/type-guards';

type JsonRecord = Record<string, unknown>;

function sameFieldsExcept(
  left: JsonRecord,
  right: JsonRecord,
  except: ReadonlySet<string>,
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (except.has(key)) continue;
    const a = left[key];
    const b = right[key];
    if (a === b) continue;
    return false;
  }
  return true;
}

const CLAUDE_PIECE_TOP_LEVEL = new Set(['event', 'uuid']);
const CLAUDE_PIECE_EVENT = new Set(['delta']);
const CLAUDE_PIECE_DELTA = new Set(['text', 'thinking']);

function claudeTextPiece(data: unknown):
  | {
      outer: JsonRecord;
      event: JsonRecord;
      delta: JsonRecord;
      key: 'text' | 'thinking';
      text: string;
    }
  | undefined {
  if (!isRecord(data) || data.type !== 'stream_event') return undefined;
  const event = data.event;
  if (!isRecord(event) || event.type !== 'content_block_delta')
    return undefined;
  const delta = event.delta;
  if (!isRecord(delta)) return undefined;
  if (delta.type === 'text_delta' && typeof delta.text === 'string')
    return { outer: data, event, delta, key: 'text', text: delta.text };
  if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string')
    return { outer: data, event, delta, key: 'thinking', text: delta.thinking };
  return undefined;
}

const CODEX_UPDATE_TOP_LEVEL = new Set(['event']);
const CODEX_UPDATE_EVENT = new Set(['item']);

function codexItemUpdate(
  data: unknown,
): { outer: JsonRecord; event: JsonRecord; itemId: string } | undefined {
  if (!isRecord(data) || data.type !== 'codex') return undefined;
  const event = data.event;
  if (!isRecord(event) || event.type !== 'item.updated') return undefined;
  const item = event.item;
  if (!isRecord(item) || typeof item.id !== 'string') return undefined;
  return { outer: data, event, itemId: item.id };
}

export function isMergeableChatEvent(data: unknown): boolean {
  return (
    claudeTextPiece(data) !== undefined || codexItemUpdate(data) !== undefined
  );
}

export function mergeWaitingChatEvent(
  waiting: unknown,
  next: unknown,
): JsonRecord | undefined {
  const first = claudeTextPiece(waiting);
  if (first) {
    const second = claudeTextPiece(next);
    if (
      !second ||
      second.key !== first.key ||
      !sameFieldsExcept(first.outer, second.outer, CLAUDE_PIECE_TOP_LEVEL) ||
      !sameFieldsExcept(first.event, second.event, CLAUDE_PIECE_EVENT) ||
      !sameFieldsExcept(first.delta, second.delta, CLAUDE_PIECE_DELTA)
    )
      return undefined;
    return {
      ...first.outer,
      event: {
        ...first.event,
        delta: { ...first.delta, [first.key]: first.text + second.text },
      },
    };
  }
  const update = codexItemUpdate(waiting);
  if (update) {
    const later = codexItemUpdate(next);
    if (
      !later ||
      later.itemId !== update.itemId ||
      !sameFieldsExcept(update.outer, later.outer, CODEX_UPDATE_TOP_LEVEL) ||
      !sameFieldsExcept(update.event, later.event, CODEX_UPDATE_EVENT)
    )
      return undefined;
    return later.outer;
  }
  return undefined;
}
