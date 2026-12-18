import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { createJsonLineStream } from './json-lines';
import { isAbsolute, join, relative, sep } from 'node:path';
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
  // Items ahead of the last compaction with a record were kept beside it by
  // an earlier replacement, so that record already holds them in order.
  let start = 0;
  for (const [index, item] of items.entries()) {
    if (checkpoints.has(item)) start = index;
  }
  const entries: string[] = [];
  for (const item of items.slice(start)) {
    if (!isRecord(item)) continue;
    if (isRoutePrivateCompaction(item)) {
      entries.push(...(checkpoints.get(item) ?? []));
      continue;
    }
    if (item.type === 'message') {
      const text = messageText(item.content).trim();
      if (!text) continue;
      if (item.role === 'user') {
        if (text.startsWith(CHECKPOINT_HEADER)) {
          const intro = CHECKPOINT_HEADER + CHECKPOINT_RECORD_INTRO;
          if (text.startsWith(intro)) {
            entries.push(
              ...text.slice(intro.length).split(CHECKPOINT_ENTRY_BOUNDARY),
            );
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
        entries.push(`User: ${clip(text)}`);
      } else if (item.role === 'assistant') {
        entries.push(`Assistant: ${clip(text)}`);
      }
      continue;
    }
    if (
      (item.type === 'function_call' || item.type === 'custom_tool_call') &&
      typeof item.name === 'string'
    ) {
      entries.push(`Assistant used the ${item.name} tool.`);
    }
  }
  return entries;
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
  const kept: string[] = [];
  let length = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] ?? '';
    if (length + entry.length + 2 > MAX_CHECKPOINT_CHARS) {
      kept.unshift(`[${index + 1} earlier entries omitted]`);
      break;
    }
    kept.unshift(entry);
    length += entry.length + 2;
  }
  return kept;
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
  const items: JsonValue[] = [];
  const compactionCheckpoints = new Map<JsonValue, readonly string[]>();
  const input = createReadStream(rolloutPath, { encoding: 'utf8' });
  const lines = createJsonLineStream(input);
  try {
    for await (const line of lines) {
      if (typeof line !== 'string' || !line.trim()) continue;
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
        continue;
      }
      if (parsed.type !== 'compacted') continue;

      const replacementHistory = compactedReplacementHistory(parsed.payload);
      if (replacementHistory) {
        const compactions = replacementHistory.filter(isRoutePrivateCompaction);
        if (compactions.length > 0) {
          // Prompts the replacement keeps beside the compaction stay in the
          // record too, so each reply there keeps the prompt it answers.
          const record = renderCheckpointRecord(items, compactionCheckpoints);
          for (const compaction of compactions) {
            compactionCheckpoints.set(compaction, record);
          }
        }
        items.splice(0, items.length, ...replacementHistory);
        continue;
      }

      const legacyHistory = legacyCompactionHistory(parsed.payload);
      if (legacyHistory) {
        items.splice(0, items.length, ...legacyHistory);
      }
    }
  } finally {
    lines.destroy();
    input.destroy();
  }
  return { items, compactionCheckpoints };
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
  const { items, compactionCheckpoints } =
    await readCodexRolloutSeed(rolloutPath);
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
