import { isBotProjectId } from '@canopy/protocol/chat-targets';

export const BOT_MEMORY_REDACTED = 'Kept on this computer.';

export type BotMemoryOrigin = 'bot' | 'other' | 'unknown';

export function botMemoryOriginForProject(projectId: unknown): BotMemoryOrigin {
  if (typeof projectId !== 'string' || projectId.length === 0) return 'unknown';
  return isBotProjectId(projectId) ? 'bot' : 'other';
}

const MEMORY_TOOL_SUFFIXES = ['savememory', 'searchmemory', 'readmemory'];

export function isMemoryToolName(name: string): boolean {
  const separator = name.lastIndexOf('__');
  const bare = separator === -1 ? name : name.slice(separator + 2);
  const letters = bare.toLowerCase().replace(/[^a-z]/g, '');
  return MEMORY_TOOL_SUFFIXES.some((suffix) => letters.endsWith(suffix));
}

const NAME_KEYS = ['name', 'toolName', 'tool', 'tool_name'] as const;
const CALL_ID_KEYS = ['toolUseId', 'tool_use_id', 'call_id', 'callId'] as const;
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

function callKindOf(record: Record<string, unknown>): CallKind | undefined {
  const name = toolNameOf(record);
  if (name === undefined) return undefined;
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

function isUnnamedCallRecord(record: Record<string, unknown>): boolean {
  return toolNameOf(record) === undefined && callIdOf(record) !== undefined;
}

function hasLocalMemory(text: string): boolean {
  return text.includes('<local_memory');
}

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

export function scrubBotMemoryText(text: string): string {
  return hasLocalMemory(text)
    ? text.replace(LOCAL_MEMORY_SPAN, BOT_MEMORY_REDACTED)
    : text;
}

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

const STRUCTURED_RESULT_KEYS: ReadonlySet<string> = new Set([
  'tool_use_result',
  'toolUseResult',
]);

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
  if (typeof value === 'string') return scrubBotMemoryText(value);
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

export function redactBotMemory(value: unknown): unknown {
  learn(value);
  return redactValue(value);
}

export function learnBotMemoryCalls(value: unknown): void {
  learn(value);
}

export function isKnownNonMemoryCall(id: unknown): boolean {
  return typeof id === 'string' && calls.get(id) === 'other';
}

export function isKnownNonMemoryMessage(id: unknown): boolean {
  return typeof id === 'string' && messageKind(id) === 'other';
}

export function isKnownMemoryMessage(id: unknown): boolean {
  return typeof id === 'string' && messageKind(id) === 'memory';
}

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
    if (value === undefined) return scrubBotMemoryText(line);
    const projected = redactValue(value);
    return projected === value ? line : JSON.stringify(projected);
  });
}

export function botMemoryOriginForAuditEntry(
  entry: { eventType?: unknown; projectId?: unknown } | null | undefined,
): BotMemoryOrigin {
  if (entry === null || entry === undefined) return 'unknown';
  if (entry.eventType === 'app_advisor') return 'bot';
  const origin = botMemoryOriginForProject(entry.projectId);
  if (origin !== 'unknown') return origin;
  return entry.eventType === 'worktree_chat' ||
    entry.eventType === 'standalone_chat'
    ? 'unknown'
    : 'other';
}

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
      .map((prompt) => ({ ...prompt, text: scrubBotMemoryText(prompt.text) })),
  };
}
