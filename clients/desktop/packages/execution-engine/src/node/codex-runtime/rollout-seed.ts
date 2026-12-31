import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { createJsonLineStream, JsonLineFrameTooLongError } from './json-lines';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS,
} from '@canopy/protocol/canopy-core';
import type { JsonValue } from './generated/serde_json/JsonValue';

const MAX_ROLLOUT_FILES_SCANNED = 25_000;
const MAX_CALL_ID_LENGTH = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonObject(
  value: JsonValue,
): value is { [key in string]?: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

/**
 * Normalize a complete history seed before injection. Reserve existing IDs
 * first so the same replacement can be used for both halves of a tool call.
 */
export function normalizeCodexHistoryCallIds(items: JsonValue[]): JsonValue[] {
  const overlength = new Set<string>();
  const reserved = new Set<string>();
  for (const item of items) {
    if (!isRecord(item) || typeof item.call_id !== 'string') continue;
    const id = item.call_id;
    if (
      id.length > 2 * MAX_CALL_ID_LENGTH ||
      (id.length > MAX_CALL_ID_LENGTH && [...id].length > MAX_CALL_ID_LENGTH)
    ) {
      overlength.add(id);
    } else {
      reserved.add(id);
    }
  }
  if (overlength.size === 0) return items;

  const replacements = new Map<string, string>();
  for (const id of [...overlength].sort()) {
    // Preserve lone surrogates in imported JSON instead of hashing them all as U+FFFD.
    const digest = createHash('sha256').update(id, 'utf16le').digest('hex');
    let candidate = digest;
    for (let attempt = 1; reserved.has(candidate); attempt += 1) {
      candidate = createHash('sha256')
        .update(`${digest}:${attempt}`)
        .digest('hex');
    }
    reserved.add(candidate);
    replacements.set(id, candidate);
  }
  return items.map((item) => {
    if (!isRecord(item) || typeof item.call_id !== 'string') return item;
    const replacement = replacements.get(item.call_id);
    return replacement ? { ...item, call_id: replacement } : item;
  });
}

/**
 * Response items whose whole payload is a provider-encrypted summary of
 * earlier conversation. Remote compaction writes one into
 * `replacement_history`, and only the upstream organization that produced it
 * can decrypt it; any other route rejects the request with
 * `invalid_encrypted_content`.
 */
const ROUTE_PRIVATE_COMPACTION_TYPES = new Set([
  'compaction',
  'context_compaction',
]);

/** Provider-encrypted fields other item types may carry alongside plain data. */
const ROUTE_PRIVATE_FIELDS = ['encrypted_content', 'encrypted_function_args'];

const MAX_CHECKPOINT_CHARS = 48_000;
const MAX_CHECKPOINT_ENTRY_CHARS = 4_000;

/**
 * User-role messages Codex writes itself (environment, instructions, shell
 * echoes). They are rebuilt for every thread, so a checkpoint skips them.
 */
const CODEX_CONTEXTUAL_USER_PREFIXES = [
  '<environment_context>',
  '<user_instructions>',
  '<permissions instructions>',
  '<user_shell_command>',
  '<turn_aborted>',
  '<skill>',
  '<subagent_notification>',
  '# AGENTS.md instructions for',
];

// Accurate for a route change and for a same-route rebuild with unknown
// provenance alike: either way this thread cannot reuse the encrypted summary.
const CHECKPOINT_HEADER =
  'Earlier turns in this conversation were compacted into a provider-encrypted summary that this thread cannot reuse.';
const CHECKPOINT_RECORD_INTRO =
  ' Below is a plain-text record of the conversation it replaced, oldest first; older or long parts may be omitted. Use it as background context.\n\n';
/** Where one record entry ends and the next begins inside a checkpoint. */
const CHECKPOINT_ENTRY_BOUNDARY =
  /\n\n(?=User: |Assistant: |Assistant used the |\[\d+ earlier entries omitted\])/;

function isRoutePrivateCompaction(item: JsonValue): boolean {
  return (
    isRecord(item) &&
    typeof item.type === 'string' &&
    ROUTE_PRIVATE_COMPACTION_TYPES.has(item.type)
  );
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      isRecord(part) &&
      (part.type === 'input_text' ||
        part.type === 'output_text' ||
        part.type === 'text') &&
      typeof part.text === 'string'
        ? part.text
        : '',
    )
    .filter(Boolean)
    .join('\n');
}

function clip(text: string): string {
  if (text.length <= MAX_CHECKPOINT_ENTRY_CHARS) return text;
  // Never end on half of a surrogate pair.
  const lastCode = text.charCodeAt(MAX_CHECKPOINT_ENTRY_CHARS - 1);
  const end =
    lastCode >= 0xd800 && lastCode <= 0xdbff
      ? MAX_CHECKPOINT_ENTRY_CHARS - 1
      : MAX_CHECKPOINT_ENTRY_CHARS;
  return `${text.slice(0, end)}…`;
}

/**
 * The visible conversation in `items` as record entries: user and assistant
 * text, tool names, and the record behind any earlier compaction. Reasoning,
 * tool output and attachments are left out. An earlier checkpoint message
 * contributes the entries it carries, so a record survives a later compaction
 * on the new route and a second route change.
 */
function checkpointEntries(
  items: readonly JsonValue[],
  checkpoints: ReadonlyMap<JsonValue, readonly string[]>,
): string[] {
  return checkpointEntriesWithin(items, checkpoints, { left: Infinity }) ?? [];
}

/**
 * {@link checkpointEntries}, charging `budget` one unit per entry as it is
 * decoded. Answers `null` as soon as the budget runs out, before an
 * over-budget record is split or copied in full.
 */
function checkpointEntriesWithin(
  items: readonly JsonValue[],
  checkpoints: ReadonlyMap<JsonValue, readonly string[]>,
  budget: { left: number },
): string[] | null {
  // Items ahead of the last compaction with a record were kept beside it by
  // an earlier replacement, so that record already holds them in order.
  let start = 0;
  for (const [index, item] of items.entries()) {
    if (checkpoints.has(item)) start = index;
  }
  const entries: string[] = [];
  const add = (entry: string): boolean => {
    budget.left -= 1;
    if (budget.left < 0) return false;
    entries.push(entry);
    return true;
  };
  for (const item of items.slice(start)) {
    if (!isRecord(item)) continue;
    if (isRoutePrivateCompaction(item)) {
      for (const entry of checkpoints.get(item) ?? []) {
        if (!add(entry)) return null;
      }
      continue;
    }
    if (item.type === 'message') {
      const text = messageText(item.content).trim();
      if (!text) continue;
      if (item.role === 'user') {
        if (text.startsWith(CHECKPOINT_HEADER)) {
          const intro = CHECKPOINT_HEADER + CHECKPOINT_RECORD_INTRO;
          if (
            text.startsWith(intro) &&
            !splitCheckpointRecord(text.slice(intro.length), add)
          ) {
            return null;
          }
          continue;
        }
        if (
          CODEX_CONTEXTUAL_USER_PREFIXES.some((prefix) =>
            text.startsWith(prefix),
          )
        ) {
          continue;
        }
        if (!add(`User: ${clip(text)}`)) return null;
      } else if (item.role === 'assistant') {
        if (!add(`Assistant: ${clip(text)}`)) return null;
      }
      continue;
    }
    if (
      (item.type === 'function_call' || item.type === 'custom_tool_call') &&
      typeof item.name === 'string'
    ) {
      if (!add(`Assistant used the ${item.name} tool.`)) return null;
    }
  }
  return entries;
}

/**
 * Hands each entry of a checkpoint record's text to `add` in order, one at a
 * time, and stops (answering `false`) as soon as `add` refuses one.
 */
function splitCheckpointRecord(
  record: string,
  add: (entry: string) => boolean,
): boolean {
  const boundary = new RegExp(CHECKPOINT_ENTRY_BOUNDARY.source, 'g');
  let from = 0;
  let match = boundary.exec(record);
  while (match !== null) {
    if (!add(record.slice(from, match.index))) return false;
    from = match.index + match[0].length;
    match = boundary.exec(record);
  }
  return add(record.slice(from));
}

/**
 * A bounded record of `items`. Each entry in `stillPresent` (turns the seed
 * keeps as real items) cancels one matching entry, newest first, so the
 * overlap is not repeated while earlier copies of a repeated turn survive.
 * The most recent entries are kept when the record is over budget.
 */
function renderCheckpointRecord(
  items: readonly JsonValue[],
  checkpoints: ReadonlyMap<JsonValue, readonly string[]>,
  stillPresent: readonly string[] = [],
): string[] {
  const entries = checkpointEntries(items, checkpoints);
  // Exact text only, so this is best effort: a transcript message whose text
  // differs from its rollout copy stays in the record, repeated, never lost.
  for (const present of stillPresent) {
    const index = entries.lastIndexOf(present);
    if (index >= 0) entries.splice(index, 1);
  }
  return boundCheckpointRecord(entries);
}

/** The most recent `entries` within the record budget, in linear time. */
function boundCheckpointRecord(entries: readonly string[]): string[] {
  let first = entries.length;
  let length = 0;
  while (first > 0) {
    const entry = entries[first - 1] ?? '';
    if (length + entry.length + 2 > MAX_CHECKPOINT_CHARS) break;
    length += entry.length + 2;
    first -= 1;
  }
  const kept = entries.slice(first);
  if (first > 0) kept.unshift(`[${first} earlier entries omitted]`);
  return kept;
}

/**
 * The record for a compaction that replaces `items`: the record of the last
 * earlier compaction still in the history, reused as is when nothing after
 * it adds an entry, or else extended with those entries. Answers `null` when
 * `work` (record entries carried forward, shared by every rollout of a
 * thread) runs out, so a crafted history of many compactions cannot make
 * the read quadratic.
 */
function nextCheckpointRecord(
  items: readonly JsonValue[],
  checkpoints: ReadonlyMap<JsonValue, readonly string[]>,
  work: { left: number },
): readonly string[] | null {
  let start = -1;
  for (const [index, item] of items.entries()) {
    if (checkpoints.has(item)) start = index;
  }
  const previous =
    start >= 0 ? (checkpoints.get(items[start] ?? null) ?? []) : [];
  // Nothing after `start` is a key, so these entries are only its new turns.
  // They are charged as they are decoded, after the carried-forward record.
  const budget = { left: work.left - previous.length };
  const added = checkpointEntriesWithin(
    items.slice(start + 1),
    checkpoints,
    budget,
  );
  if (added === null) {
    work.left = budget.left;
    return null;
  }
  if (start >= 0 && added.length === 0) return previous;
  work.left -= previous.length + added.length;
  return work.left < 0 ? null : boundCheckpointRecord([...previous, ...added]);
}

function checkpointMessage(record: readonly string[]): JsonValue {
  const text =
    record.length > 0
      ? `${CHECKPOINT_HEADER}${CHECKPOINT_RECORD_INTRO}${record.join('\n\n')}`
      : `${CHECKPOINT_HEADER} No readable record of those turns is available, so ask the user if you need earlier details.`;
  return {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  };
}

/** Readable stand-ins for route-private compaction, from wherever they exist. */
export interface CompactionCheckpointSources {
  /**
   * The record of the history each compaction item replaced, keyed by the
   * item read from the same rollout ({@link readCodexRolloutSeed}).
   */
  compactionCheckpoints?: ReadonlyMap<JsonValue, readonly string[]>;
  /**
   * The chat's persisted conversation, used once for a compaction item with no
   * rollout record: a replacement thread seeded with a foreign compaction item
   * has no pre-compaction history of its own.
   */
  fallbackItems?: readonly JsonValue[];
}

/**
 * Drop provider-private reasoning that a different upstream family cannot
 * decode, and replace provider-encrypted compaction with a readable
 * checkpoint.
 *
 * Provenance is deliberately fail-closed: reasoning is retained **only** when
 * `sourceRouteFamily` is known and equals `targetRouteFamily`. An `undefined`
 * `sourceRouteFamily` means "unknown provenance" and is treated as a route
 * change. That intentionally includes native threads whose route never changed
 * but whose lease predates route-family tracking: replaying reasoning the
 * upstream provider rejects breaks the turn outright, while dropping
 * recoverable reasoning only costs cached thinking context.
 *
 * **On a changed or unknown family, EVERY `type: 'reasoning'` item is dropped**
 * — not only the ones carrying `content` or `encrypted_content`. Reasoning
 * items are optional in a Responses input list, so removing all of them is
 * always safe, and the narrower filter was not: the upstream rejections this
 * sanitizer exists to prevent also name `input[N].type` and
 * `input[N].internal_chat_message_metadata_passthrough` (see
 * `isIncompatibleReasoningHistoryError()` in `agents/codex-session.ts`). A
 * content-empty reasoning item carrying foreign passthrough metadata, or one
 * rejected purely on its `type`, survived the old filter, so the self-heal
 * rebuild reinjected the exact offending item, burned its retry budget, and
 * surfaced the original error anyway.
 *
 * **Ordering decision — a `function_call` whose preceding reasoning item was
 * dropped is retained.** The Responses API ordering constraint runs in the
 * other direction: it rejects a *reasoning* item that is not followed by the
 * item it belongs to, and it rejects a `function_call_output` with no matching
 * `function_call`. Removing the reasoning item and keeping the
 * call/output pair therefore satisfies both, while dropping the orphaned call
 * would strand its output (or force cascading removal of a real tool result).
 * Reasoning items are optional in an input list; tool calls are not optional
 * for their outputs.
 *
 * **Compaction is replaced, never just dropped (CAN-10324).** A
 * `compaction` or `context_compaction` item is the only copy of everything
 * remote compaction summarized, encrypted for the route that wrote it.
 * Replaying it elsewhere fails every turn with `invalid_encrypted_content`;
 * dropping it silently loses the earlier work. On a changed or unknown family
 * each one becomes a plain user message holding a bounded record of the
 * conversation it replaced: from the source rollout when available, otherwise
 * from the chat's persisted conversation (once), otherwise a notice that the
 * earlier turns could not be carried over. Other items keep their plain data
 * and lose only their provider-encrypted fields.
 */
export function sanitizeSeedItemsForRouteChange(
  items: readonly JsonValue[],
  routeFamilies?: {
    targetRouteFamily?: string;
    sourceRouteFamily?: string;
  },
  checkpointSources: CompactionCheckpointSources = {},
): JsonValue[] {
  if (
    routeFamilies?.sourceRouteFamily !== undefined &&
    routeFamilies.sourceRouteFamily === routeFamilies.targetRouteFamily
  ) {
    return [...items];
  }
  const checkpoints = checkpointSources.compactionCheckpoints;
  // Several compaction items can share one record; it is emitted once.
  const emittedRecords = new Set<readonly string[]>();
  let unrecordedCompactionReplaced = false;
  const sanitized: JsonValue[] = [];
  for (const [index, item] of items.entries()) {
    if (!isJsonObject(item)) {
      sanitized.push(item);
      continue;
    }
    if (item.type === 'reasoning') continue;
    if (isRoutePrivateCompaction(item)) {
      const record = checkpoints?.get(item);
      if (record !== undefined) {
        if (!emittedRecords.has(record)) {
          emittedRecords.add(record);
          sanitized.push(checkpointMessage(record));
        }
      } else if (!unrecordedCompactionReplaced) {
        // The persisted conversation covers every earlier compaction at once,
        // less the turns this seed still carries after it as real items. A
        // trailing user message may be a failed turn's pending input, which
        // the persisted conversation leaves out, so it cancels nothing.
        unrecordedCompactionReplaced = true;
        const following = items.slice(index + 1);
        const last = following[following.length - 1];
        if (isRecord(last) && last.type === 'message' && last.role === 'user') {
          following.pop();
        }
        sanitized.push(
          checkpointMessage(
            renderCheckpointRecord(
              checkpointSources.fallbackItems ?? [],
              new Map(),
              checkpointEntries(following, new Map()),
            ),
          ),
        );
      }
      continue;
    }
    if (ROUTE_PRIVATE_FIELDS.some((field) => field in item)) {
      const portable = { ...item };
      for (const field of ROUTE_PRIVATE_FIELDS) delete portable[field];
      sanitized.push(portable);
      continue;
    }
    sanitized.push(item);
  }
  return sanitized;
}

/**
 * Text of a user message, but only when the message is composed *entirely* of
 * recognized text parts.
 *
 * Returning `null` for anything else is deliberate: a message carrying an
 * image, a file attachment, or any part shape this function does not
 * understand must never be considered a match, because the caller deletes what
 * matches. Matching on text alone would silently discard the non-text parts
 * along with it.
 */
function textOnlyUserMessageText(item: JsonValue): string | null {
  if (!isRecord(item) || item.type !== 'message' || item.role !== 'user') {
    return null;
  }
  const { content } = item;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) return null;
    if (part.type !== 'input_text' && part.type !== 'text') return null;
    if (typeof part.text !== 'string') return null;
    parts.push(part.text);
  }
  return parts.join('');
}

/**
 * Remove **at most one** trailing user message that repeats
 * `pendingUserInputText`.
 *
 * A turn rejected by the Responses API may already have persisted its user
 * input to the rollout. Reconstructing from that rollout and then re-sending
 * the same message would show the model the prompt twice, so the persisted
 * copy is trimmed and the live turn remains the single source.
 *
 * Two deliberate restrictions, because this deletes real conversation history:
 *
 * - **At most one item.** A user who legitimately sent the same prompt several
 *   times in a row has a genuine run of identical messages; only the single
 *   copy attributable to the failed turn may be removed.
 * - **Text-only messages.** A message with attachments or unrecognized parts is
 *   never dropped, even when its text matches.
 *
 * Callers must only pass `pendingUserInputText` on a path where the failed
 * turn is *known* to have persisted its input:
 *
 * - Proactive reconstruction runs before `turn/start`, so nothing has been
 *   persisted yet and trimming there would delete history the user still has.
 * - The items must have come from the **rollout**
 *   (`CodexThreadSeedLoad.source === 'rollout'`). The renderer transcript
 *   fallback is loaded with `excludeMessageId`, so it never contains the
 *   pending message and its trailing item is a genuine earlier one.
 */
export function dropTrailingUserInput(
  items: readonly JsonValue[],
  pendingUserInputText: string | undefined,
): JsonValue[] {
  const pending = pendingUserInputText?.trim();
  if (!pending) return [...items];
  const last = items[items.length - 1];
  if (last === undefined) return [...items];
  const text = textOnlyUserMessageText(last);
  if (text === null || text.trim() !== pending) return [...items];
  return items.slice(0, -1);
}

function compactedReplacementHistory(value: unknown): JsonValue[] | null {
  if (!isRecord(value) || !Array.isArray(value.replacement_history)) {
    return null;
  }
  return value.replacement_history.every(isJsonValue)
    ? value.replacement_history
    : null;
}

function legacyCompactionHistory(value: unknown): JsonValue[] | null {
  if (!isRecord(value) || typeof value.message !== 'string') {
    return null;
  }
  return [
    {
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: value.message || '(no summary available)',
        },
      ],
    },
  ];
}

async function containedRolloutPath(
  sessionsRoot: string,
  candidate: string,
): Promise<string | null> {
  if (!isAbsolute(candidate)) return null;
  const [realRoot, realCandidate] = await Promise.all([
    realpath(sessionsRoot).catch(() => null),
    realpath(candidate).catch(() => null),
  ]);
  if (!realRoot || !realCandidate) return null;
  const fromRoot = relative(realRoot, realCandidate);
  if (
    fromRoot === '' ||
    fromRoot === '..' ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  ) {
    return null;
  }
  const fileStat = await stat(realCandidate).catch(() => null);
  return fileStat?.isFile() && realCandidate.endsWith('.jsonl')
    ? realCandidate
    : null;
}

/**
 * Reconstruct the active model-visible Responses API history persisted in a
 * Codex rollout. A `compacted` item replaces all prior history with its
 * `replacement_history`; only later response items remain as the active tail.
 * Legacy compaction records predate `replacement_history`, so their summary is
 * retained as a user message checkpoint instead of resurrecting the discarded
 * pre-compaction history.
 *
 * The resulting payloads are accepted directly by `thread/inject_items`, so a
 * capability-changing continuation does not need to flatten the conversation
 * into display text or recreate a provider-neutral transcript first.
 *
 * When a replacement history holds route-private compaction, the record of the
 * history it replaced is kept in `compactionCheckpoints`: the rollout is the
 * only place that history still exists, and a route change needs it to give
 * the next provider something it can read
 * ({@link sanitizeSeedItemsForRouteChange}).
 */
export async function readCodexRolloutSeed(
  rolloutPath: string,
): Promise<CodexRolloutSeed> {
  const read = await readRolloutSeedWithin(rolloutPath, {
    maxItems: Infinity,
    maxRecordChars: Infinity,
    maxRecordTokens: Infinity,
    maxHistoryTokens: Infinity,
    checkpointWork: { left: Infinity },
  });
  if (read === null) throw new Error('An unbounded rollout read was refused.');
  return {
    items: read.items,
    compactionCheckpoints: read.compactionCheckpoints,
  };
}

/**
 * The JSON values a parse of `line` can allocate, bounded from above by its
 * structural characters outside strings (`{`, `[` and `,`), or `null` once
 * that count passes `max`. Counted before the parse, so an over-budget
 * record is never materialized.
 */
function jsonTokensWithin(line: string, max: number): number | null {
  let tokens = 1;
  let inString = false;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (inString) {
      if (code === 0x5c) index += 1;
      else if (code === 0x22) inString = false;
      continue;
    }
    if (code === 0x22) inString = true;
    else if (code === 0x7b || code === 0x5b || code === 0x2c) {
      tokens += 1;
      if (tokens > max) return null;
    }
  }
  return tokens;
}

/**
 * {@link readCodexRolloutSeed} that answers `null` as soon as the live
 * history holds more than `maxItems`, so reading stops there; a later
 * compaction that would shrink it is never reached. With `maxBytes`, bytes
 * past it are never read (a file that grew after its size was checked).
 * A record longer than `maxRecordChars` is refused before it is buffered in
 * full, one over `maxRecordTokens` JSON values before it is parsed, and the
 * live history is held to `maxHistoryTokens` values (reported back as
 * `historyTokens`).
 * `checkpointWork` is spent as compaction records are built.
 */
async function readRolloutSeedWithin(
  rolloutPath: string,
  bounds: {
    maxItems: number;
    maxBytes?: number;
    maxRecordChars: number;
    maxRecordTokens: number;
    maxHistoryTokens: number;
    checkpointWork: { left: number };
  },
): Promise<(CodexRolloutSeed & { historyTokens: number }) | null> {
  const {
    maxItems,
    maxBytes,
    maxRecordChars,
    maxRecordTokens,
    maxHistoryTokens,
    checkpointWork,
  } = bounds;
  const counted =
    Number.isFinite(maxRecordTokens) || Number.isFinite(maxHistoryTokens);
  let historyTokens = 0;
  const items: JsonValue[] = [];
  const compactionCheckpoints = new Map<JsonValue, readonly string[]>();
  if (maxBytes === 0) return { items, compactionCheckpoints, historyTokens };
  const input = createReadStream(rolloutPath, {
    encoding: 'utf8',
    ...(maxBytes === undefined ? {} : { end: maxBytes - 1 }),
  });
  const lines = createJsonLineStream(input, { maxFrameChars: maxRecordChars });
  try {
    for await (const line of lines) {
      if (typeof line !== 'string' || !line.trim()) continue;
      const tokens = counted ? jsonTokensWithin(line, maxRecordTokens) : 0;
      if (tokens === null) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // A process crash can leave one incomplete trailing JSONL record. All
        // prior complete response items remain a valid reconstruction seed.
        continue;
      }
      if (!isRecord(parsed)) continue;
      if (parsed.type === 'response_item') {
        if (isJsonValue(parsed.payload)) items.push(parsed.payload);
        historyTokens += tokens;
        if (items.length > maxItems || historyTokens > maxHistoryTokens) {
          return null;
        }
        continue;
      }
      if (parsed.type !== 'compacted') continue;

      const replacementHistory = compactedReplacementHistory(parsed.payload);
      if (replacementHistory) {
        if (replacementHistory.length > maxItems) return null;
        const compactions = replacementHistory.filter(isRoutePrivateCompaction);
        // Prompts the replacement keeps beside the compaction stay in the
        // record too, so each reply there keeps the prompt it answers.
        const record =
          compactions.length > 0
            ? nextCheckpointRecord(items, compactionCheckpoints, checkpointWork)
            : [];
        if (record === null) return null;
        // The replacement is all newly parsed items, so no earlier key can
        // be in the history again: drop the records it superseded.
        compactionCheckpoints.clear();
        for (const compaction of compactions) {
          compactionCheckpoints.set(compaction, record);
        }
        items.length = 0;
        for (const item of replacementHistory) items.push(item);
        historyTokens = tokens;
        if (historyTokens > maxHistoryTokens) return null;
        continue;
      }

      const legacyHistory = legacyCompactionHistory(parsed.payload);
      if (legacyHistory) {
        compactionCheckpoints.clear();
        items.splice(0, items.length, ...legacyHistory);
        historyTokens = tokens;
        if (items.length > maxItems || historyTokens > maxHistoryTokens) {
          return null;
        }
      }
    }
  } catch (error) {
    if (error instanceof JsonLineFrameTooLongError) return null;
    throw error;
  } finally {
    lines.destroy();
    input.destroy();
  }
  return { items, compactionCheckpoints, historyTokens };
}

export interface CodexRolloutSeed {
  /** The active model-visible history, exactly as persisted. */
  items: JsonValue[];
  /**
   * Record of the history each route-private compaction item replaced, keyed
   * by the item objects in `items` (identity, not value): pass those same
   * objects to {@link sanitizeSeedItemsForRouteChange}, not copies.
   */
  compactionCheckpoints: ReadonlyMap<JsonValue, readonly string[]>;
}

/**
 * The active history of a rollout as a retained reconstruction seed for an
 * imported or transferred chat. Those seeds carry no route provenance, so they
 * are always sanitized as a route change before injection; route-private
 * compaction is replaced with its checkpoint here, while the source rollout
 * that holds the replaced history is still at hand. Reasoning is left for the
 * injection-time sanitizer, as before.
 */
export async function readCodexRolloutSeedItems(
  rolloutPath: string,
): Promise<JsonValue[]> {
  return retainedSeedItems(await readCodexRolloutSeed(rolloutPath));
}

/** Bounds on a retained seed rebuilt from Codex rollout files. */
export interface CodexRolloutSeedLimits {
  /** Items in the whole seed, and in any rollout's live history as read. */
  maxItems: number;
  /** UTF-8 bytes of the whole rebuilt seed as one JSON array. */
  maxSeedBytes: number;
  /**
   * Bytes of all the raw rollout files together, checked before any is read.
   * Looser than `maxSeedBytes`: a rollout also holds record wrappers and
   * records the reader discards.
   */
  maxRolloutBytes: number;
  /**
   * Record entries carried into compaction checkpoints over the whole read.
   * A record is at most 48,000 characters, so ordinary threads spend a few
   * hundred per compaction; past this, the visible transcript is used.
   */
  maxCheckpointWork: number;
  /**
   * Characters one rollout record may hold, checked while it is framed, so a
   * record no publishable seed could come from is never buffered in full.
   */
  maxRecordChars: number;
  /**
   * JSON values one rollout record may hold, counted before it is parsed, so
   * a record of millions of tiny values is refused without materializing it.
   */
  maxRecordTokens: number;
  /**
   * JSON values the live history may hold while the rollouts are read,
   * including the items kept from earlier rollouts of the thread.
   */
  maxHistoryTokens: number;
  /** Rollout files a thread may name; a repeated path is refused. */
  maxRolloutFiles: number;
}

/**
 * The publish caps on the seed itself, and four times its byte cap on the raw
 * rollouts: response items sit inside timestamped record wrappers, and the
 * session, turn context and event records beside them are read and discarded.
 */
export const CODEX_ROLLOUT_SEED_LIMITS: CodexRolloutSeedLimits = {
  maxItems: CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS,
  maxSeedBytes: CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES,
  maxRolloutBytes: 4 * CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES,
  maxCheckpointWork: 1_000_000,
  // A response item is a few dozen JSON values, so a full replacement of the
  // item cap fits one record and the live history with room to spare.
  // The whole seed's byte cap plus room for the record wrapper; characters
  // never outnumber UTF-8 bytes, so every record that fits the seed is read.
  maxRecordChars: CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES + 1024 * 1024,
  maxRecordTokens: 1_000_000,
  maxHistoryTokens: 2_000_000,
  maxRolloutFiles: 1_000,
};

/**
 * {@link readCodexRolloutSeedItems} over `rolloutPaths` in order, or `null`
 * when it would be over `limits`. The raw files' sizes are checked before any
 * is read (and no file is read past its checked size), each record's JSON
 * values before it is parsed, the item cap as each record is read, the checkpoint work as compaction records are built, and
 * the exact UTF-8 byte cap on the rebuilt seed (checkpoints in place of
 * route-private compaction).
 */
export async function readCodexRolloutSeedItemsWithin(
  rolloutPaths: readonly string[],
  limits: CodexRolloutSeedLimits,
): Promise<JsonValue[] | null> {
  if (
    rolloutPaths.length > limits.maxRolloutFiles ||
    new Set(rolloutPaths).size !== rolloutPaths.length
  ) {
    return null;
  }
  const sizes: number[] = [];
  let rolloutBytes = 0;
  for (const rolloutPath of rolloutPaths) {
    const { size } = await stat(rolloutPath);
    sizes.push(size);
    rolloutBytes += size;
    if (rolloutBytes > limits.maxRolloutBytes) return null;
  }
  const checkpointWork = { left: limits.maxCheckpointWork };
  // Values kept from earlier rollouts stay in memory, so they are charged
  // against the live history budget of every later one.
  let retainedTokens = 0;
  const seed: JsonValue[] = [];
  // `[` + `]` and one `,` between items.
  let seedBytes = 2;
  for (const [index, rolloutPath] of rolloutPaths.entries()) {
    const read = await readRolloutSeedWithin(rolloutPath, {
      maxItems: limits.maxItems - seed.length,
      maxBytes: sizes[index],
      maxRecordChars: limits.maxRecordChars,
      maxRecordTokens: limits.maxRecordTokens,
      maxHistoryTokens: limits.maxHistoryTokens - retainedTokens,
      checkpointWork,
    });
    if (read === null) return null;
    retainedTokens += read.historyTokens;
    for (const item of retainedSeedItems(read)) {
      seedBytes +=
        Buffer.byteLength(JSON.stringify(item)) + (seed.length > 0 ? 1 : 0);
      if (seed.push(item) > limits.maxItems) return null;
      if (seedBytes > limits.maxSeedBytes) return null;
    }
  }
  return seedBytes > limits.maxSeedBytes ? null : seed;
}

function retainedSeedItems({
  items,
  compactionCheckpoints,
}: CodexRolloutSeed): JsonValue[] {
  const emittedRecords = new Set<readonly string[]>();
  return items.flatMap((item) => {
    const record = compactionCheckpoints.get(item);
    if (record === undefined) return [item];
    if (emittedRecords.has(record)) return [];
    emittedRecords.add(record);
    return [checkpointMessage(record)];
  });
}

async function findRolloutByThreadId(
  sessionsRoot: string,
  threadId: string,
): Promise<string | null> {
  const stack = [sessionsRoot];
  let filesScanned = 0;
  while (stack.length > 0 && filesScanned < MAX_ROLLOUT_FILES_SCANNED) {
    const directory = stack.pop();
    if (!directory) break;
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      filesScanned += 1;
      if (entry.name.includes(threadId)) {
        return entryPath;
      }
      if (filesScanned >= MAX_ROLLOUT_FILES_SCANNED) break;
    }
  }
  return null;
}

/**
 * Which store the returned seed items actually came from.
 *
 * Not diagnostic metadata: the two sources have different de-duplication
 * contracts. The canonical rollout retains the user input of a turn that just
 * failed, so a caller re-sending that input must trim the persisted copy. The
 * renderer transcript fallback is built with `excludeMessageId` and never
 * contains the pending message, so its trailing item is always a genuine
 * earlier message — trimming there deletes real history whenever the user
 * repeated themselves (`Continue`, `go on`).
 */
export type CodexThreadSeedSource = 'rollout' | 'fallback';

export interface CodexThreadSeedLoad {
  /** Route-sanitized items, safe to inject into a replacement thread. */
  items: JsonValue[];
  /** Where {@link CodexThreadSeedLoad.items} came from. */
  source: CodexThreadSeedSource;
  /**
   * How many persisted items were found **before** route sanitization.
   *
   * A caller that treats "no persisted history" as fatal must test this rather
   * than `items.length`. A thread whose entire surviving tail was
   * provider-private reasoning sanitizes down to nothing even though history
   * genuinely existed, and failing there hard-fails the user's turn on the one
   * path (the self-heal retry) whose recovery budget is already spent.
   */
  loadedItemCount: number;
}

export async function loadCodexThreadSeedItemsWithLoadCount(options: {
  codexHome: string;
  threadId: string;
  rolloutPath?: string | null;
  fallbackItems?: readonly JsonValue[];
  targetRouteFamily?: string;
  sourceRouteFamily?: string;
}): Promise<CodexThreadSeedLoad> {
  const sessionsRoot = join(options.codexHome, 'sessions');
  const explicitPath = options.rolloutPath
    ? await containedRolloutPath(sessionsRoot, options.rolloutPath)
    : null;
  const discoveredPath =
    explicitPath ??
    (await findRolloutByThreadId(sessionsRoot, options.threadId));
  let loadedItemCount = 0;
  if (discoveredPath) {
    // Sanitize before the emptiness check: both callers treat an empty result
    // as a fatal "no persisted history" error, so a rollout whose entire tail
    // is provider-private reasoning must still fall through to the persisted
    // transcript rather than failing the turn.
    const { items: rawItems, compactionCheckpoints } =
      await readCodexRolloutSeed(discoveredPath);
    loadedItemCount = rawItems.length;
    const items = sanitizeSeedItemsForRouteChange(rawItems, options, {
      compactionCheckpoints,
      fallbackItems: options.fallbackItems,
    });
    if (items.length > 0) {
      return { items, source: 'rollout', loadedItemCount };
    }
  }
  const fallbackItems = options.fallbackItems ?? [];
  return {
    items: sanitizeSeedItemsForRouteChange(fallbackItems, options),
    source: 'fallback',
    loadedItemCount: Math.max(loadedItemCount, fallbackItems.length),
  };
}
