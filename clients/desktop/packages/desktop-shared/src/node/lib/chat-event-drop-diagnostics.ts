import {
  buildChatSessionKey,
  type SessionChatEventDrop,
  type SessionChatEventDropGate,
  type SessionHostDiagnosticRecord,
} from '@canopy/core-runtime/node/agent/session';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

export type ChatEventDropGate = SessionChatEventDropGate;
export type ChatEventDrop = SessionChatEventDrop;

const MAX_FIELD_LENGTH = 200;

function bounded(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, MAX_FIELD_LENGTH)
    : undefined;
}

/** `type/subtype`, or a Codex envelope's type with its native event type. */
export function chatEventTypeForDiagnostic(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const type = bounded(data.type) ?? bounded(data.method);
  const detail =
    bounded(data.subtype) ??
    (isRecord(data.event)
      ? (bounded(data.event.type) ?? bounded(data.event.method))
      : undefined);
  return type && detail ? `${type}/${detail}` : (type ?? detail);
}

export function chatEventDroppedDiagnostic(
  drop: ChatEventDrop,
): SessionHostDiagnosticRecord {
  const data = isRecord(drop.data) ? drop.data : undefined;
  const eventType = chatEventTypeForDiagnostic(drop.data);
  const eventTurnUserMessageId = bounded(data?.canopy_turn_user_message_id);
  const turnUserMessageId = bounded(drop.turnUserMessageId);
  const providerThreadId = bounded(drop.providerThreadId);
  const providerTurnId = bounded(drop.providerTurnId);
  return {
    version: 1,
    timestamp: new Date(drop.nowMs ?? Date.now()).toISOString(),
    kind: 'chat_event_dropped',
    sessionKey: buildChatSessionKey(
      drop.projectId,
      drop.worktreeId,
      drop.chatId,
    ),
    projectId: drop.projectId,
    worktreeId: drop.worktreeId,
    chatId: drop.chatId,
    providerType: drop.providerType ?? 'unknown',
    chatEventDropGate: drop.gate,
    chatEventDropReason: drop.reason.slice(0, MAX_FIELD_LENGTH),
    ...(eventType ? { eventType } : {}),
    ...(eventTurnUserMessageId ? { eventTurnUserMessageId } : {}),
    ...(turnUserMessageId ? { turnUserMessageId } : {}),
    ...(providerThreadId ? { providerThreadId } : {}),
    ...(providerTurnId ? { providerTurnId } : {}),
  };
}
