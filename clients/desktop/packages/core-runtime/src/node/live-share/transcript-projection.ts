import type {
  LiveShareChatSummary,
  LiveShareTranscriptMessage,
} from '@canopy/protocol/canopy-core';
import { uniqueLiveShareEntries } from '@canopy/protocol/live-share';
import { redactSecrets } from '@canopy/protocol/secret-redaction';

/**
 * The viewer projection of transcript rows (CAN-10120, D6). A viewer sees
 * what the owner's chat shows, with these differences:
 * - a hidden row (host-only orchestration input) is never sent;
 * - a row carries exactly `id`, `role`, `blocks` and `timestamp`, so send
 *   context, attachment paths, authorship internals and any field added
 *   later stay on the host until they are reviewed in;
 * - inside blocks, keys that hold send context, provider sessions, local
 *   file locations or inline image bytes are dropped;
 * - every other string runs through `redactSecrets` (keys, tokens, JWTs,
 *   PEM blocks, emails, IP addresses, home folder names), on top of the
 *   recorded-secret redaction the host transport applies with
 *   `secretSafeView`.
 */

/** Keys whose values are identifiers or enums the renderer matches on. */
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

/** Keys never sent to a viewer, wherever they appear. */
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

/**
 * Every string is redacted, except that an identifier key keeps a value
 * redaction would change only when it has a strict id shape the renderer
 * matches on: a UUID, or a tool or message id (`toolu_…`, `call_…`,
 * `msg_…`). A token under an identifier key is still redacted.
 */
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
    // An image block keeps its place but not its bytes or host location.
    const isImage = record.type === 'image';
    const entries: [string, unknown][] = [];
    for (const [name, entry] of Object.entries(record)) {
      if (DROPPED_KEYS.has(name)) continue;
      if (isImage && (name === 'path' || name === 'data' || name === 'source'))
        continue;
      if (isImage && name === 'alt' && typeof entry !== 'string') continue;
      // Keys are redacted too: tool input is model-written JSON.
      entries.push([redactSecrets(name), projectValue(entry, name, depth + 1)]);
    }
    // The renderer's image block needs a path string; an empty one shows
    // its place without reading anything.
    if (isImage) {
      entries.push(['path', '']);
      if (typeof record.alt !== 'string') entries.push(['alt', '']);
    }
    // Own properties only (a `__proto__` key stays a key), each unique.
    return Object.fromEntries(uniqueLiveShareEntries(entries));
  }
  return value;
}

/** A row as a viewer receives it, or null when it is hidden. */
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

/** The chat list a viewer sees: titles redacted, archived chats left out. */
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
