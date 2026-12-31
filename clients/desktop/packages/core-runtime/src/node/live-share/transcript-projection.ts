import type {
  LiveShareChatSummary,
  LiveShareTranscriptMessage,
} from '@canopy/protocol/canopy-core';
import { uniqueLiveShareEntries } from '@canopy/protocol/live-share';
import { redactSecrets } from '@canopy/protocol/secret-redaction';

const VERBATIM_KEYS: ReadonlySet<string> = new Set([
  'id',
  'type',
  'toolUseId',
  'tool_use_id',
  'parentToolUseId',
  'messageId',
  'role',
  'status',
  'kind',
]);

const DROPPED_KEYS: ReadonlySet<string> = new Set([
  'hidden',
  'hiddenContext',
  'inputDelivery',
  'senderInstructions',
  'pendingSystemInstructions',
  'globalInstructionsSnapshot',
  'sessionApprovalRules',
  'sdkSessionId',
  'providerSessionId',
  'attachmentPath',
  'attachmentPaths',
  'absolutePath',
  'fullOutputRef',
  'dataUrl',
  'secretInput',
  'secretNames',
]);

const MAX_DEPTH = 64;

function redactVerbatimAware(value: string, key: string | null): string {
  const redacted = redactSecrets(value);
  if (redacted === value) return value;
  return key !== null && VERBATIM_KEYS.has(key) && STRICT_ID.test(value)
    ? value
    : redacted;
}

const STRICT_ID =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:toolu|srvtoolu|call|msg|chatcmpl)_[A-Za-z0-9]{8,64})$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectValue(
  value: unknown,
  key: string | null,
  depth: number,
): unknown {
  if (depth > MAX_DEPTH) return null;
  if (typeof value === 'string') return redactVerbatimAware(value, key);
  if (Array.isArray(value))
    return value.map((entry) => projectValue(entry, null, depth + 1));
  if (isRecord(value)) {
    const record = value;
    const isImage = record.type === 'image';
    const entries: [string, unknown][] = [];
    for (const [name, entry] of Object.entries(record)) {
      if (DROPPED_KEYS.has(name)) continue;
      if (isImage && (name === 'path' || name === 'data' || name === 'source'))
        continue;
      if (isImage && name === 'alt' && typeof entry !== 'string') continue;
      entries.push([redactSecrets(name), projectValue(entry, name, depth + 1)]);
    }
    if (isImage) {
      entries.push(['path', '']);
      if (typeof record.alt !== 'string') entries.push(['alt', '']);
    }
    return Object.fromEntries(uniqueLiveShareEntries(entries));
  }
  return value;
}

export function projectLiveShareMessage(
  message: unknown,
): LiveShareTranscriptMessage | null {
  if (!isRecord(message)) return null;
  const row = message;
  if (row.hidden === true) return null;
  const { id, role, blocks, timestamp } = row;
  if (
    typeof id !== 'string' ||
    (role !== 'user' && role !== 'assistant' && role !== 'system') ||
    !Array.isArray(blocks) ||
    typeof timestamp !== 'number'
  )
    return null;
  return {
    id,
    role,
    blocks: blocks.map((block) => projectValue(block, null, 1)),
    timestamp,
  };
}

export function projectLiveShareChats(
  chats: readonly {
    chatId: string;
    title: string;
    state: string;
    createdAt: string;
  }[],
): LiveShareChatSummary[] {
  return chats
    .filter((chat) => chat.state !== 'archived')
    .map((chat) => ({
      chatId: chat.chatId,
      title: redactSecrets(chat.title).slice(0, 512),
      state:
        chat.state === 'running' || chat.state === 'queued'
          ? 'running'
          : chat.state === 'awaiting_user'
            ? 'awaiting_user'
            : chat.state === 'failed'
              ? 'failed'
              : 'idle',
      createdAt: chat.createdAt.slice(0, 64),
    }));
}
