import type { ExplorerTranscriptMessage } from '@canopy/protocol/settings/organization-memory';
import {
  REMOTE_CONTROL_CHAT_ORIGIN_MARKER_KINDS,
  remoteControlToolPartOccurrence,
  type RemoteControlChatMessage,
  type RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';

const PART_KINDS: ReadonlySet<string> = new Set<RemoteControlChatPart['kind']>([
  'mcp_activation',
  'text',
  'tool_use',
  'tool_result',
  'thinking',
  'attachment',
  'image',
  'agent',
  'turn_timer',
  'steering',
  'prompt_source',
  'compaction',
  'account_switch',
  'mods_skipped',
  'voice_turn',
  ...REMOTE_CONTROL_CHAT_ORIGIN_MARKER_KINDS,
]);

function isPartKind(value: unknown): value is RemoteControlChatPart['kind'] {
  return typeof value === 'string' && PART_KINDS.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readParts(value: unknown): RemoteControlChatPart[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: RemoteControlChatPart[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !isPartKind(entry.kind)) continue;
    const occurrence = remoteControlToolPartOccurrence(entry);
    parts.push({
      kind: entry.kind,
      ...(entry.data === undefined ? {} : { data: entry.data }),
      ...(occurrence === undefined ? {} : { occurrence }),
    });
  }
  return parts;
}

function readRole(role: string): RemoteControlChatMessage['role'] {
  return role === 'user' || role === 'system' ? role : 'assistant';
}

function readStatus(status: string): RemoteControlChatMessage['status'] {
  return status === 'failed' || status === 'cancelled' ? status : 'complete';
}

export function toDesktopTranscriptChatMessage(
  message: ExplorerTranscriptMessage,
): RemoteControlChatMessage {
  const createdAtMs = Date.parse(message.occurredAt);
  const parts = readParts(message.parts);
  return {
    messageId: message.localMessageId,
    chatId: message.localChatId,
    role: readRole(message.role),
    status: readStatus(message.status),
    text: message.content,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
    ...(parts === undefined ? {} : { parts }),
  };
}
