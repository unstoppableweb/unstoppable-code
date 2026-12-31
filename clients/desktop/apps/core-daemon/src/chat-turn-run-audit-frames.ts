import {
  bytesOf,
  cutRecord,
  outlineOf,
  type AuditFrame,
  type AuditFrameRole,
} from '@canopy/core-runtime/node/chat/turn-run-audit-outline';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  maskCodexInput,
  ToolInputEventRedactor,
} from '@canopy/desktop-shared/node/lib/tool-input-event-redaction';
import { CORE_CHAT_TURN_RUN_AUDIT_FRAME_BYTES } from '@canopy/protocol/canopy-core';

const CLAUDE_FRAMES: ReadonlySet<string> = new Set([
  'assistant',
  'canopy_context_snapshot',
  'conversation_reset',
  'error',
  'rate_limit_event',
  'result',
  'system',
  'user',
]);

const CODEX_FRAMES: ReadonlySet<string> = new Set([
  'error',
  'item.completed',
  'item.started',
  'thread.started',
  'thread.subagent_token_usage.updated',
  'thread.token_usage.updated',
  'turn.completed',
  'turn.failed',
  'turn.started',
]);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= 512
    ? value
    : undefined;

const isChildFrame = (payload: Record<string, unknown>): boolean =>
  payload.parent_tool_use_id != null;

function roleOf(
  provider: string,
  payload: Record<string, unknown>,
): AuditFrameRole | undefined {
  const { type } = payload;
  if (provider === 'codex') {
    if (type === 'turn.started') return 'start';
    return type === 'thread.token_usage.updated' ||
      ((type === 'turn.completed' || type === 'turn.failed') &&
        isRecord(payload.usage))
      ? 'usage'
      : undefined;
  }
  if (isChildFrame(payload)) return undefined;
  return (type === 'result' && isRecord(payload.usage)) ||
    (type === 'assistant' &&
      isRecord(payload.message) &&
      isRecord(payload.message.usage))
    ? 'usage'
    : undefined;
}

const FINAL_FRAMES: ReadonlySet<unknown> = new Set([
  'error',
  'result',
  'turn.completed',
  'turn.failed',
]);

function maskCodexItem(item: unknown): unknown {
  if (!isRecord(item) || typeof item.type !== 'string') return item;
  const own = item.type.replace(/_([a-z])/g, (_match, letter: string) =>
    letter.toUpperCase(),
  );
  return maskCodexInput(own, maskCodexInput(item.type, item));
}

function maskCodexEvent(
  redactor: ToolInputEventRedactor,
  event: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const [out] = redactor.apply({ type: 'codex', event });
  if (!isRecord(out) || !isRecord(out.event)) return undefined;
  const masked = out.event;
  const { item, turn } = masked;
  return {
    ...masked,
    ...(item !== undefined && { item: maskCodexItem(item) }),
    ...(isRecord(turn) &&
      Array.isArray(turn.items) && {
        turn: { ...turn, items: turn.items.map(maskCodexItem) },
      }),
  };
}

function maskClaudeEvent(
  redactor: ToolInputEventRedactor,
  event: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const events = redactor.apply(event);
  const masked = events[events.length - 1];
  return isRecord(masked) ? masked : undefined;
}

function fitted(
  payload: Record<string, unknown>,
  maxBytes: number,
): Pick<AuditFrame, 'json' | 'cut'> | undefined {
  const whole = JSON.stringify(payload);
  if (bytesOf(whole) <= maxBytes) return { json: whole };
  for (const max of [4_096, 256]) {
    const json = JSON.stringify(cutRecord(payload, max));
    if (bytesOf(json) <= maxBytes) return { json, cut: true };
  }
  return outlineOf(payload, maxBytes);
}

export function auditSessionOf(
  provider: string,
  payload: unknown,
): string | undefined {
  if (!isRecord(payload)) return undefined;
  if (provider === 'codex')
    return payload.type === 'thread.started' &&
      typeof payload.parent_thread_id !== 'string'
      ? (text(payload.thread_id) ?? text(payload.threadId))
      : undefined;
  return isChildFrame(payload) ? undefined : text(payload.session_id);
}

export function createAuditFrameReader(
  provider: string,
  maxBytes: number = CORE_CHAT_TURN_RUN_AUDIT_FRAME_BYTES,
): (payload: unknown) => AuditFrame | undefined {
  const redactor = new ToolInputEventRedactor();
  const codex = provider === 'codex';
  const kept = codex ? CODEX_FRAMES : CLAUDE_FRAMES;
  let rootThread: string | undefined;
  const isChild = (payload: Record<string, unknown>): boolean =>
    codex
      ? rootThread !== undefined &&
        typeof payload.thread_id === 'string' &&
        payload.thread_id !== rootThread
      : isChildFrame(payload);
  return (payload) => {
    if (!isRecord(payload) || typeof payload.type !== 'string')
      return undefined;
    if (!kept.has(payload.type)) return undefined;
    const masked = codex
      ? maskCodexEvent(redactor, payload)
      : maskClaudeEvent(redactor, payload);
    const fit = masked && fitted(masked, maxBytes);
    if (!fit) return undefined;
    const sessionId = auditSessionOf(provider, payload);
    if (codex) rootThread ??= sessionId;
    const role = isChild(payload) ? undefined : roleOf(provider, payload);
    return {
      ...fit,
      ...(role && { role }),
      ...(sessionId !== undefined && { sessionId }),
      ...(FINAL_FRAMES.has(payload.type) &&
        !isChild(payload) && { final: true }),
    };
  };
}
