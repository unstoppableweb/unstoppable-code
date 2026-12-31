import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';

/**
 * Bot memory stays on this computer (CAN-8201, CAN-9905).
 *
 * Ported from `apps/desktop-app/src/main/memory/local/bot-memory-remote.ts` so
 * core-daemon's single-writer Share Run transcript reader enforces the exact
 * same structured Bot memory scrubber as Electron main:
 * - Drops `<local_memory>...</local_memory>` spans (including unclosed spans).
 * - Redacts inputs/results of SaveMemory, SearchMemory, and ReadMemory in any
 *   provider naming form (`mcp__<ns>__SaveMemory`, `<ns>_save_memory`, bare).
 * - Tracks call IDs across the transcript so unnamed `tool_result` parts and
 *   structured result copies (`tool_use_result`, `toolUseResult`) linked to a
 *   memory call or an unseen call ID are redacted.
 * - Drops `local_memory` injected prompts and scrubs `<local_memory>` from
 *   remaining injected prompts.
 * - Treats `bot` and `unknown` origins as redacted; only positive `other`
 *   origins bypass Bot memory redaction.
 */

export const BOT_MEMORY_REDACTED = 'Kept on this computer.';

export type BotMemoryOrigin = 'bot' | 'other' | 'unknown';

export function botMemoryOriginForProject(projectId: unknown): BotMemoryOrigin {
  if (typeof projectId !== 'string' || projectId.length === 0) return 'unknown';
  if (isBotProjectId(projectId)) return 'bot';
  // Sentinel routing project IDs can resolve to a Bot workspace; until resolved
  // to a confirmed non-Bot workspace they fail closed as `unknown` so Bot
  // memory is always scrubbed.
  if (
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    projectId === STANDALONE_CHAT_PROJECT_ID
  ) {
    return 'unknown';
  }
  return 'other';
}

export function botMemoryOriginForAuditEntry(
  entry: { eventType?: unknown; projectId?: unknown } | null | undefined,
): BotMemoryOrigin {
  if (entry === null || entry === undefined) return 'unknown';
  if (entry.eventType === 'app_advisor') return 'bot';
  const hasProjectId =
    typeof entry.projectId === 'string' && entry.projectId.length > 0;
  const origin = botMemoryOriginForProject(entry.projectId);
  if (origin !== 'unknown') return origin;
  // A non-empty projectId that classified as `unknown` is a routing sentinel
  // (`plan-explore-chat`, `code-review-chat`, `standalone-chat`) that may
  // target a Bot workspace. Never downgrade it to `other` on any eventType
  // (e.g., `worktree_plan_chat`, `code_review_chat`).
  if (hasProjectId) return 'unknown';
  return entry.eventType === 'worktree_chat' ||
    entry.eventType === 'standalone_chat' ||
    entry.eventType === 'worktree_plan_chat' ||
    entry.eventType === 'code_review_chat'
    ? 'unknown'
    : 'other';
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

const STRUCTURED_RESULT_KEYS: ReadonlySet<string> = new Set([
  'tool_use_result',
  'toolUseResult',
]);

const LOCAL_MEMORY_SPAN = /<local_memory\b[\s\S]*?(?:<\/local_memory>|$)/g;

type CallKind = 'memory' | 'other';

class CallLedger {
  private readonly entries = new Map<string, CallKind>();

  constructor(private readonly limit: number) {}

  get(id: string): CallKind | undefined {
    return this.entries.get(id);
  }

  set(id: string, value: CallKind): void {
    // A memory mark is never downgraded by a later sighting.
    if (this.entries.get(id) === 'memory') return;
    this.entries.delete(id);
    this.entries.set(id, value);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }
}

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
    record['type'] === 'tool_use' ||
    record['type'] === 'tool_result' ||
    record['type'] === 'mcp_tool_call' ||
    record['type'] === 'function_call' ||
    record['type'] === 'custom_tool_call';
  const carriesCall =
    record['id'] !== undefined &&
    ('input' in record ||
      'arguments' in record ||
      'result' in record ||
      'output' in record);
  if (!typed && callIdOf(record) === undefined && !carriesCall) {
    return undefined;
  }
  return isMemoryToolName(name) ? 'memory' : 'other';
}

function isUnnamedCallRecord(record: Record<string, unknown>): boolean {
  return toolNameOf(record) === undefined && callIdOf(record) !== undefined;
}

function hasLocalMemory(text: string): boolean {
  return text.includes('<local_memory');
}

export function scrubBotMemoryText(text: string): string {
  return hasLocalMemory(text)
    ? text.replace(LOCAL_MEMORY_SPAN, BOT_MEMORY_REDACTED)
    : text;
}

function scrubText(text: string): string {
  return scrubBotMemoryText(text);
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

function learnCalls(value: unknown, calls: CallLedger): void {
  if (Array.isArray(value)) {
    for (const item of value) learnCalls(item, calls);
    return;
  }
  if (!isRecord(value)) return;
  const kind = callKindOf(value);
  if (kind !== undefined) {
    const id = callIdOf(value) ?? value['id'];
    if (typeof id === 'string' && id.length > 0) {
      calls.set(id, kind);
    }
  }
  for (const child of Object.values(value)) {
    learnCalls(child, calls);
  }
}

function redactsStructuredResult(
  record: Record<string, unknown>,
  calls: CallLedger,
): boolean {
  const message = record['message'];
  const content = isRecord(message) ? message['content'] : record['content'];
  const ids = Array.isArray(content)
    ? content.flatMap((part) =>
        isRecord(part) && part['type'] === 'tool_result'
          ? [callIdOf(part)]
          : [],
      )
    : [];
  return (
    ids.length === 0 ||
    ids.some((id) => id === undefined || calls.get(id) !== 'other')
  );
}

function redactValue(value: unknown, calls: CallLedger): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const projected = redactValue(item, calls);
      if (projected !== item) changed = true;
      return projected;
    });
    return changed ? next : value;
  }
  if (!isRecord(value)) return value;
  if (callKindOf(value) === 'memory' || value['kind'] === 'local_memory') {
    return scrubAll(value);
  }
  if (isUnnamedCallRecord(value)) {
    const id = callIdOf(value);
    if (id === undefined || calls.get(id) !== 'other') {
      return scrubAll(value);
    }
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const projected =
      STRUCTURED_RESULT_KEYS.has(key) && redactsStructuredResult(value, calls)
        ? scrubAll(child)
        : redactValue(child, calls);
    if (projected !== child) changed = true;
    next[key] = projected;
  }
  return changed ? next : value;
}

export function redactBotMemoryLines(lines: readonly string[]): string[] {
  const calls = new CallLedger(20_000);
  const parsed = lines.map((line): unknown => {
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  });
  for (const value of parsed) {
    if (value !== undefined) learnCalls(value, calls);
  }
  const output: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const value = parsed[index];
    if (value === undefined) {
      output.push(scrubText(line));
      continue;
    }
    if (
      isRecord(value) &&
      value['type'] === 'canopy_injected_prompt' &&
      value['kind'] === 'local_memory'
    ) {
      continue;
    }
    const projected = redactValue(value, calls);
    output.push(projected === value ? line : JSON.stringify(projected));
  }
  return output;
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
      .map((prompt) => ({ ...prompt, text: scrubText(prompt.text) })),
  };
}
