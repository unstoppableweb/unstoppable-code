import { isBotProjectId } from '@canopy/protocol/chat-targets';

/**
 * Bot memory stays on this computer (CAN-8201, phase 02 R3-D02, R3-D04,
 * R4-D03, R5-D04, R5-D05). Bot memory text is the input and the result of
 * the 3 memory tools (SaveMemory, SearchMemory, ReadMemory) in a Bot chat,
 * plus any injected `<local_memory>` block. Remote views and uploads drop
 * or replace it; this computer's own views keep it whole.
 *
 * The rule keys on where the chat runs (its project ID), never on the Bot
 * registry, so a deleted Bot, the `bots` experiment turned off or an
 * unreadable registry still redacts. When the origin is unknown, it redacts.
 * Non-Bot chats keep today's remote behaviour exactly.
 */

/** What a remote viewer sees in place of Bot memory text. */
export const BOT_MEMORY_REDACTED = 'Kept on this computer.';

export type BotMemoryOrigin = 'bot' | 'other' | 'unknown';

/** The origin of a chat from its project ID; anything else is unknown. */
export function botMemoryOriginForProject(projectId: unknown): BotMemoryOrigin {
  if (typeof projectId !== 'string' || projectId.length === 0) return 'unknown';
  return isBotProjectId(projectId) ? 'bot' : 'other';
}

const MEMORY_TOOL_SUFFIXES = ['savememory', 'searchmemory', 'readmemory'];

/**
 * Whether a tool name is one of the 3 memory tools, in any provider's form:
 * `mcp__<namespace>__SaveMemory` (Claude), `<namespace>_save_memory`
 * (Codex) or the bare name.
 */
export function isMemoryToolName(name: string): boolean {
  const separator = name.lastIndexOf('__');
  const bare = separator === -1 ? name : name.slice(separator + 2);
  const letters = bare.toLowerCase().replace(/[^a-z]/g, '');
  return MEMORY_TOOL_SUFFIXES.some((suffix) => letters.endsWith(suffix));
}

const NAME_KEYS = ['name', 'toolName', 'tool', 'tool_name'] as const;
const CALL_ID_KEYS = ['toolUseId', 'tool_use_id', 'call_id', 'callId'] as const;
/** Keys that describe a record's shape, not its text; kept when scrubbing. */
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  'type',
  'kind',
  'role',
  'status',
  'id',
  'server',
  'isError',
  'is_error',
  ...NAME_KEYS,
  ...CALL_ID_KEYS,
]);
/** References that let a viewer fetch the full text later; dropped. */
const REFERENCE_KEYS: ReadonlySet<string> = new Set([
  'inputRef',
  'fullOutputRef',
  'visualRef',
  'textRef',
  'agentArtifacts',
  'outputTruncated',
]);

const LOCAL_MEMORY_SPAN = /<local_memory\b[\s\S]*?(?:<\/local_memory>|$)/g;

type CallKind = 'memory' | 'other';

/**
 * Tool calls and messages this computer has already sent a remote viewer,
 * by ID, so a later result that carries only an ID (a Claude `tool_result`,
 * a tool-output read) is decided the same way as its call. Bounded; an ID it
 * no longer holds is unknown, and unknown redacts.
 */
class Ledger<V> {
  private readonly entries = new Map<string, V>();

  constructor(
    private readonly limit: number,
    private readonly memory: V,
  ) {}

  get(id: string): V | undefined {
    return this.entries.get(id);
  }

  set(id: string, value: V): void {
    // A memory mark is never downgraded by a later sighting.
    if (this.entries.get(id) === this.memory) return;
    this.entries.delete(id);
    this.entries.set(id, value);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }
}

/**
 * A message is memory, or holds the call IDs of its results that carry no
 * tool name (a Claude `tool_result` in its own message): those calls decide
 * it when asked, so a result learned before its call (an older page) is not
 * fixed too early. No such IDs and no memory text: not memory.
 */
type MessageEntry = 'memory' | readonly string[];

const calls = new Ledger<CallKind>(20_000, 'memory');
const messages = new Ledger<MessageEntry>(20_000, 'memory');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolNameOf(record: Record<string, unknown>): string | undefined {
  for (const key of NAME_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function callIdOf(record: Record<string, unknown>): string | undefined {
  for (const key of CALL_ID_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** A call record: one that names its tool (a `tool_use`, a Codex item). */
function callKindOf(record: Record<string, unknown>): CallKind | undefined {
  const name = toolNameOf(record);
  if (name === undefined) return undefined;
  // `tool` and `name` also label things that are not tool calls; only a
  // record that also carries a call ID, or a typed tool call, counts.
  const typed =
    record.type === 'tool_use' ||
    record.type === 'tool_result' ||
    record.type === 'mcp_tool_call' ||
    record.type === 'function_call' ||
    record.type === 'custom_tool_call';
  const carriesCall =
    record.id !== undefined &&
    ('input' in record ||
      'arguments' in record ||
      'result' in record ||
      'output' in record);
  if (!typed && callIdOf(record) === undefined && !carriesCall)
    return undefined;
  return isMemoryToolName(name) ? 'memory' : 'other';
}

/**
 * A record that carries only a call ID (a Claude `tool_result`, a wire
 * result part). Its call decides it; an unseen call redacts.
 */
function isUnnamedCallRecord(record: Record<string, unknown>): boolean {
  return toolNameOf(record) === undefined && callIdOf(record) !== undefined;
}

function hasLocalMemory(text: string): boolean {
  return text.includes('<local_memory');
}

/**
 * Records every call and message ID in `value` before it is projected. A
 * result that carries a call ID but no tool name adds that ID to `results`,
 * so the message holding it is decided by its call.
 */
function learn(value: unknown, results: string[] = []): boolean {
  if (typeof value === 'string') return hasLocalMemory(value);
  if (Array.isArray(value)) {
    let found = false;
    for (const item of value) found = learn(item, results) || found;
    return found;
  }
  if (!isRecord(value)) return false;
  const kind = callKindOf(value);
  if (kind !== undefined) {
    const id = callIdOf(value) ?? value.id;
    if (typeof id === 'string' && id.length > 0) calls.set(id, kind);
  }
  let found = kind === 'memory' || value.kind === 'local_memory';
  const resultId = isUnnamedCallRecord(value) ? callIdOf(value) : undefined;
  const inner: string[] = [];
  if (resultId !== undefined) {
    if (calls.get(resultId) === 'memory') found = true;
    else inner.push(resultId);
  }
  for (const child of Object.values(value))
    found = learn(child, inner) || found;
  const messageId = value.id;
  if (
    typeof messageId === 'string' &&
    (Array.isArray(value.blocks) || Array.isArray(value.parts))
  ) {
    messages.set(messageId, found ? 'memory' : inner);
  }
  for (const id of inner) results.push(id);
  return found;
}

/**
 * A message's kind: memory when it holds memory text or a nameless result of
 * a memory call; not memory only when every nameless result's call is known
 * not to be one. A result whose call is unseen leaves it undecided.
 */
function messageKind(id: string): CallKind | undefined {
  const entry = messages.get(id);
  if (entry === undefined || entry === 'memory') return entry;
  let decided = true;
  for (const callId of entry) {
    const kind = calls.get(callId);
    if (kind === 'memory') return 'memory';
    if (kind === undefined) decided = false;
  }
  return decided ? 'other' : undefined;
}

function scrubText(text: string): string {
  return hasLocalMemory(text)
    ? text.replace(LOCAL_MEMORY_SPAN, BOT_MEMORY_REDACTED)
    : text;
}

/** Replaces every text in a record, keeping its shape. */
function scrubAll(value: unknown): unknown {
  if (typeof value === 'string') return BOT_MEMORY_REDACTED;
  if (Array.isArray(value)) return value.map(scrubAll);
  if (!isRecord(value)) return value;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (REFERENCE_KEYS.has(key)) continue;
    next[key] = STRUCTURAL_KEYS.has(key) ? child : scrubAll(child);
  }
  return next;
}

/**
 * Where a Claude frame repeats a tool's result in structured form, beside its
 * `tool_result` and without the result's call ID: `tool_use_result` live,
 * `toolUseResult` in the session log.
 */
const STRUCTURED_RESULT_KEYS: ReadonlySet<string> = new Set([
  'tool_use_result',
  'toolUseResult',
]);

/**
 * Whether a frame's structured result copy is redacted. Its `tool_result`
 * parts decide it: a memory or unseen call redacts, and so does a copy with
 * no `tool_result` to tell its call.
 */
function redactsStructuredResult(record: Record<string, unknown>): boolean {
  const content = isRecord(record.message)
    ? record.message.content
    : record.content;
  const ids = Array.isArray(content)
    ? content.flatMap((part) =>
        isRecord(part) && part.type === 'tool_result' ? [callIdOf(part)] : [],
      )
    : [];
  return (
    ids.length === 0 ||
    ids.some((id) => id === undefined || calls.get(id) !== 'other')
  );
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const projected = redactValue(item);
      if (projected !== item) changed = true;
      return projected;
    });
    return changed ? next : value;
  }
  if (!isRecord(value)) return value;
  if (callKindOf(value) === 'memory' || value.kind === 'local_memory')
    return scrubAll(value);
  if (isUnnamedCallRecord(value)) {
    const id = callIdOf(value);
    if (id === undefined || calls.get(id) !== 'other') return scrubAll(value);
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const projected =
      STRUCTURED_RESULT_KEYS.has(key) && redactsStructuredResult(value)
        ? scrubAll(child)
        : redactValue(child);
    if (projected !== child) changed = true;
    next[key] = projected;
  }
  return changed ? next : value;
}

/**
 * Returns `value` with Bot memory text replaced, for a remote viewer or an
 * upload. It learns call IDs first, so a result in the same value as its
 * call is decided by the call's tool name. The input is never changed; an
 * unchanged value is returned as is.
 */
export function redactBotMemory(value: unknown): unknown {
  learn(value);
  return redactValue(value);
}

/** Records the calls and messages in `value` without changing it. */
export function learnBotMemoryCalls(value: unknown): void {
  learn(value);
}

/** Whether a tool call ID is known not to be a memory tool call. */
export function isKnownNonMemoryCall(id: unknown): boolean {
  return typeof id === 'string' && calls.get(id) === 'other';
}

/** Whether a message is known to hold no Bot memory text. */
export function isKnownNonMemoryMessage(id: unknown): boolean {
  return typeof id === 'string' && messageKind(id) === 'other';
}

/** Whether a message is known to hold Bot memory text. */
export function isKnownMemoryMessage(id: unknown): boolean {
  return typeof id === 'string' && messageKind(id) === 'memory';
}

/**
 * Redacts the raw provider lines of an audit transcript (one JSON value per
 * line). A line that is not JSON keeps only its text outside a
 * `<local_memory>` block.
 */
export function redactBotMemoryLines(lines: readonly string[]): string[] {
  const parsed = lines.map((line): unknown => {
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  });
  for (const value of parsed) if (value !== undefined) learn(value);
  return lines.map((line, index) => {
    const value = parsed[index];
    if (value === undefined) return scrubText(line);
    const projected = redactValue(value);
    return projected === value ? line : JSON.stringify(projected);
  });
}

/** An audit entry's origin: an App Advisor turn or a Bot project is a Bot. */
export function botMemoryOriginForAuditEntry(
  entry: { eventType?: unknown; projectId?: unknown } | null | undefined,
): BotMemoryOrigin {
  if (entry === null || entry === undefined) return 'unknown';
  if (entry.eventType === 'app_advisor') return 'bot';
  const origin = botMemoryOriginForProject(entry.projectId);
  if (origin !== 'unknown') return origin;
  // A chat turn always records its project; one without it cannot be told.
  return entry.eventType === 'worktree_chat' ||
    entry.eventType === 'standalone_chat'
    ? 'unknown'
    : 'other';
}

/**
 * Search index markers around Bot memory text in a Bot chat's indexed body,
 * so a paired query can tell a match in memory text from one outside it.
 * Private-use characters, padded so the tokenizer keeps them apart.
 */
export const BOT_MEMORY_INDEX_OPEN = '  ';
export const BOT_MEMORY_INDEX_CLOSE = '  ';
const INDEX_MARKERS = /[]/g;
const INDEX_SPAN = /[\s\S]*?(?:|$)/g;

/** Wraps Bot memory text for the search index. */
export function markBotMemoryForIndex(text: string): string {
  return `${BOT_MEMORY_INDEX_OPEN}${text}${BOT_MEMORY_INDEX_CLOSE}`;
}

/** Marks each `<local_memory>` block in a text for the search index. */
export function markLocalMemoryForIndex(text: string): string {
  return hasLocalMemory(text)
    ? text.replace(LOCAL_MEMORY_SPAN, (span) => markBotMemoryForIndex(span))
    : text;
}

/** Removes the index markers from text shown on this computer. */
export function stripBotMemoryIndexMarkers(text: string): string {
  return text.includes('') || text.includes('')
    ? text.replace(INDEX_MARKERS, '')
    : text;
}

/** Whether an indexed body holds marked Bot memory text. */
export function hasBotMemoryIndexMarkers(body: string): boolean {
  return body.includes('');
}

/** An indexed body without its marked Bot memory text. */
export function withoutBotMemoryIndexSpans(body: string): string {
  return body.replace(INDEX_SPAN, ' ');
}

/**
 * An audit transcript without Bot memory text, for an upload: its provider
 * lines redacted and its injected local memory dropped.
 */
export function redactBotMemoryTranscript<
  P extends { kind: string; text: string },
>(transcript: {
  lines: readonly string[];
  injectedPrompts: readonly P[];
}): { lines: string[]; injectedPrompts: P[] } {
  return {
    lines: redactBotMemoryLines(transcript.lines),
    injectedPrompts: transcript.injectedPrompts
      .filter((prompt) => prompt.kind !== 'local_memory')
      .map((prompt) => ({ ...prompt, text: scrubText(prompt.text) })),
  };
}
