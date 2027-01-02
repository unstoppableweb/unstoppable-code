import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import {
  createJsonLineStream,
  JsonLineFrameTooLongError,
} from '@canopy/core-runtime/node/codex/json-lines';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS,
} from '@canopy/protocol/canopy-core';
import type { JsonValue } from '../codex-runtime/generated/serde_json/JsonValue';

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

const ROUTE_PRIVATE_COMPACTION_TYPES = new Set([
  'compaction',
  'context_compaction',
]);

const ROUTE_PRIVATE_FIELDS = ['encrypted_content', 'encrypted_function_args'];

const MAX_CHECKPOINT_CHARS = 48_000;
const MAX_CHECKPOINT_ENTRY_CHARS = 4_000;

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

const CHECKPOINT_HEADER =
  'Earlier turns in this conversation were compacted into a provider-encrypted summary that this thread cannot reuse.';
const CHECKPOINT_RECORD_INTRO =
  ' Below is a plain-text record of the conversation it replaced, oldest first; older or long parts may be omitted. Use it as background context.\n\n';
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
  const lastCode = text.charCodeAt(MAX_CHECKPOINT_ENTRY_CHARS - 1);
  const end =
    lastCode >= 0xd800 && lastCode <= 0xdbff
      ? MAX_CHECKPOINT_ENTRY_CHARS - 1
      : MAX_CHECKPOINT_ENTRY_CHARS;
  return `${text.slice(0, end)}…`;
}

function checkpointEntries(
  items: readonly JsonValue[],
  checkpoints: ReadonlyMap<JsonValue, readonly string[]>,
): string[] {
  return checkpointEntriesWithin(items, checkpoints, { left: Infinity }) ?? [];
}

function checkpointEntriesWithin(
  items: readonly JsonValue[],
  checkpoints: ReadonlyMap<JsonValue, readonly string[]>,
  budget: { left: number },
): string[] | null {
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

function renderCheckpointRecord(
  items: readonly JsonValue[],
  checkpoints: ReadonlyMap<JsonValue, readonly string[]>,
  stillPresent: readonly string[] = [],
): string[] {
  const entries = checkpointEntries(items, checkpoints);
  for (const present of stillPresent) {
    const index = entries.lastIndexOf(present);
    if (index >= 0) entries.splice(index, 1);
  }
  return boundCheckpointRecord(entries);
}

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

export interface CompactionCheckpointSources {
  compactionCheckpoints?: ReadonlyMap<JsonValue, readonly string[]>;
  fallbackItems?: readonly JsonValue[];
}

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

export type CodexRolloutSource = string | Uint8Array;

function* byteChunks(bytes: Uint8Array): Generator<Buffer> {
  const size = 64 * 1024;
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    yield Buffer.from(
      bytes.buffer,
      bytes.byteOffset + offset,
      Math.min(size, bytes.byteLength - offset),
    );
  }
}

async function readRolloutSeedWithin(
  rollout: CodexRolloutSource,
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
  const input =
    typeof rollout === 'string'
      ? createReadStream(rollout, {
          encoding: 'utf8',
          ...(maxBytes === undefined ? {} : { end: maxBytes - 1 }),
        })
      : Readable.from(byteChunks(rollout.subarray(0, maxBytes)));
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
        const record =
          compactions.length > 0
            ? nextCheckpointRecord(items, compactionCheckpoints, checkpointWork)
            : [];
        if (record === null) return null;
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
  items: JsonValue[];
  compactionCheckpoints: ReadonlyMap<JsonValue, readonly string[]>;
}

export async function readCodexRolloutSeedItems(
  rolloutPath: string,
): Promise<JsonValue[]> {
  return retainedSeedItems(await readCodexRolloutSeed(rolloutPath));
}

export interface CodexRolloutSeedLimits {
  maxItems: number;
  maxSeedBytes: number;
  maxRolloutBytes: number;
  maxCheckpointWork: number;
  maxRecordChars: number;
  maxRecordTokens: number;
  maxHistoryTokens: number;
  maxRolloutFiles: number;
}

export const CODEX_ROLLOUT_SEED_LIMITS: CodexRolloutSeedLimits = {
  maxItems: CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_ITEMS,
  maxSeedBytes: CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES,
  maxRolloutBytes: 4 * CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES,
  maxCheckpointWork: 1_000_000,
  maxRecordChars: CORE_AGENT_CODEX_RECONSTRUCTION_SEED_MAX_BYTES + 1024 * 1024,
  maxRecordTokens: 1_000_000,
  maxHistoryTokens: 2_000_000,
  maxRolloutFiles: 1_000,
};

export async function readCodexRolloutSeedItemsWithin(
  rollouts: readonly CodexRolloutSource[],
  limits: CodexRolloutSeedLimits,
): Promise<JsonValue[] | null> {
  if (
    rollouts.length > limits.maxRolloutFiles ||
    new Set(rollouts).size !== rollouts.length
  ) {
    return null;
  }
  const sizes: number[] = [];
  let rolloutBytes = 0;
  for (const rollout of rollouts) {
    const size =
      typeof rollout === 'string'
        ? (await stat(rollout)).size
        : rollout.byteLength;
    sizes.push(size);
    rolloutBytes += size;
    if (rolloutBytes > limits.maxRolloutBytes) return null;
  }
  const checkpointWork = { left: limits.maxCheckpointWork };
  let retainedTokens = 0;
  const seed: JsonValue[] = [];
  let seedBytes = 2;
  for (const [index, rollout] of rollouts.entries()) {
    const read = await readRolloutSeedWithin(rollout, {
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

export type CodexThreadSeedSource = 'rollout' | 'fallback';

export interface CodexThreadSeedLoad {
  items: JsonValue[];
  source: CodexThreadSeedSource;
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
