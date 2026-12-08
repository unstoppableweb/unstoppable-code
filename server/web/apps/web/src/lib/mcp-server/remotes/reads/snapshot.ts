import {
  REMOTE_CONTROL_ENTITY_TYPES,
  type RemoteControlChatMessage,
  type RemoteControlChatPart,
  type RemoteControlEntityEnvelope,
  type RemoteControlStateSnapshotPayload,
  type RemoteControlTarget,
} from '@canopy/protocol/remote-control/shell';
import { parseExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { LiveReadScope } from './types';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A Record over the union, so a new protocol part kind must be listed here.
const PART_KINDS: Readonly<Record<RemoteControlChatPart['kind'], true>> = {
  text: true,
  tool_use: true,
  tool_result: true,
  thinking: true,
  attachment: true,
  image: true,
  agent: true,
  turn_timer: true,
  steering: true,
  prompt_source: true,
  compaction: true,
  account_switch: true,
  mods_skipped: true,
  voice_turn: true,
  hook_start: true,
  automation_start: true,
  terminal_sync_warning: true,
  revert: true,
  rebase_resolution: true,
  pull_request_workflow: true,
  safety_denial: true,
  mcp_activation: true,
};

function isPartKind(kind: string): kind is RemoteControlChatPart['kind'] {
  return Object.prototype.hasOwnProperty.call(PART_KINDS, kind);
}

/**
 * A part of a kind this server does not know is skipped, so a newer desktop
 * never fails a live read; `undefined` marks a value that is not a part.
 */
function readPart(value: unknown): RemoteControlChatPart | null | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined;
  if (!isPartKind(value.kind)) return null;
  return { kind: value.kind, data: value.data };
}

function readMessage(value: unknown): RemoteControlChatMessage | null {
  if (!isRecord(value)) return null;
  const { messageId, chatId, role, status, text, createdAtMs } = value;
  if (
    typeof messageId !== 'string' ||
    typeof chatId !== 'string' ||
    (role !== 'user' && role !== 'assistant' && role !== 'system') ||
    (status !== 'streaming' &&
      status !== 'complete' &&
      status !== 'failed' &&
      status !== 'cancelled') ||
    typeof text !== 'string' ||
    typeof createdAtMs !== 'number' ||
    !Number.isFinite(createdAtMs)
  )
    return null;
  const parts: RemoteControlChatPart[] = [];
  const agentSent = parseExternalAgentSender(value.agentSent);
  if (value.parts !== undefined) {
    if (!Array.isArray(value.parts)) return null;
    for (const part of value.parts) {
      const parsed = readPart(part);
      if (parsed === undefined) return null;
      if (parsed !== null) parts.push(parsed);
    }
  }
  return {
    messageId,
    chatId,
    role,
    status,
    text,
    createdAtMs,
    ...(value.parts !== undefined ? { parts } : {}),
    ...(typeof value.sourceKey === 'string'
      ? { sourceKey: value.sourceKey }
      : {}),
    ...(value.continuesTurn === true ? { continuesTurn: true } : {}),
    ...(typeof value.updatedAtMs === 'number'
      ? { updatedAtMs: value.updatedAtMs }
      : {}),
    ...(typeof value.presentationOrder === 'number'
      ? { presentationOrder: value.presentationOrder }
      : {}),
    ...(agentSent ? { agentSent } : {}),
  };
}

/** Project only the correlated entities/head needed by agent reads. */
export function readCorrelatedSnapshot(
  value: unknown,
  scope: LiveReadScope,
  target: RemoteControlTarget,
): RemoteControlStateSnapshotPayload | null {
  if (
    !isRecord(value) ||
    value.scope !== scope ||
    typeof value.generatedAt !== 'string' ||
    !Array.isArray(value.entities)
  )
    return null;
  const echoedTarget = isRecord(value.target) ? value.target : {};
  for (const [key, localId] of Object.entries(target)) {
    if (echoedTarget[key] !== localId) return null;
  }
  const entities: RemoteControlEntityEnvelope[] = [];
  for (const entity of value.entities) {
    if (!isRecord(entity) || typeof entity.localId !== 'string') return null;
    if (
      typeof entity.entityType !== 'string' ||
      (entity.parentLocalId !== undefined &&
        typeof entity.parentLocalId !== 'string')
    )
      return null;
    const entityType = REMOTE_CONTROL_ENTITY_TYPES.find(
      (type) => type === entity.entityType,
    );
    // An entity type this server does not know is skipped, not fatal.
    if (!entityType) continue;
    entities.push({
      entityType,
      localId: entity.localId,
      ...(typeof entity.parentLocalId === 'string'
        ? { parentLocalId: entity.parentLocalId }
        : {}),
      payload: structuredClone(entity.payload),
    });
  }
  const messages: RemoteControlChatMessage[] = [];
  if (value.chatMessages !== undefined) {
    if (!Array.isArray(value.chatMessages)) return null;
    for (const message of value.chatMessages) {
      const parsed = readMessage(message);
      if (!parsed) return null;
      messages.push(parsed);
    }
  }
  return {
    scope,
    target: { ...target },
    entities,
    generatedAt: value.generatedAt,
    ...(value.chatMessages !== undefined ? { chatMessages: messages } : {}),
    ...(typeof value.chatMessagesTruncated === 'boolean'
      ? { chatMessagesTruncated: value.chatMessagesTruncated }
      : {}),
    ...(typeof value.selectedChatOnly === 'boolean'
      ? { selectedChatOnly: value.selectedChatOnly }
      : {}),
  };
}

export function freezeReadValue(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value))
    return;
  for (const child of Object.values(value)) freezeReadValue(child);
  Object.freeze(value);
}
