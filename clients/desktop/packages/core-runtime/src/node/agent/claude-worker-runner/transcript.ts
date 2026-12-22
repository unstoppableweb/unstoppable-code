import { posix, win32 } from 'node:path';
import {
  WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT,
  WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TRANSCRIPT,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import type { ClaudeLaunchPlatform } from '../claude-worker-launch/types';
import {
  DEFAULT_TRANSCRIPT_MAX_BYTES,
  readConfinedTranscriptUtf8,
  type TranscriptReadFs,
} from './transcript-read';
import {
  resolveConfinedTranscriptTarget,
  type PinnedTranscriptRoot,
  type TranscriptRootFs,
} from './transcript-root';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClaudeTranscriptSummary {
  readonly finalText: string;
  readonly usage: WorkerAgentHelperUsage;
  /**
   * This session's rows only (JSONL), the most recent whole lines within
   * `WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TRANSCRIPT`; omitted when there
   * are no rows or the newest row alone exceeds the cap.
   */
  readonly transcriptJsonl?: string;
}

/** The most recent whole lines whose joined length stays within `maxChars`. */
function tailLines(lines: readonly string[], maxChars: number): string {
  const kept: string[] = [];
  let size = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    const next = size + line.length + (kept.length > 0 ? 1 : 0);
    if (next > maxChars) break;
    kept.push(line);
    size = next;
  }
  return kept.reverse().join('\n');
}

export interface ReadClaudeTranscriptOptions {
  readonly platform: ClaudeLaunchPlatform;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  /** Re-verifies the pinned root (and its admitted alias) by identity. */
  readonly rootFs?: TranscriptRootFs;
  /**
   * Handle-anchored reader. macOS needs `openAt` and `statAt`, Linux a
   * statx-capable `stat` on its handles, and Windows a native `openWin32Dir`
   * with `readRelativeFile`; without them the read fails closed.
   */
  readonly readFs?: TranscriptReadFs;
}

const empty = (): ClaudeTranscriptSummary => ({ finalText: '', usage: {} });

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const addSafeInt = (cur: number | null, val: unknown): number | null => {
  if (val === undefined || val === null) return cur;
  if (
    cur === null ||
    typeof val !== 'number' ||
    !Number.isSafeInteger(val) ||
    val < 0 ||
    val > Number.MAX_SAFE_INTEGER - cur
  )
    return null;
  return cur + val;
};

/** Latest valid value wins; an invalid latest value leaves it unknown. */
const latestSafeInt = (cur: number | null, val: unknown): number | null => {
  if (val === undefined || val === null) return cur;
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0
    ? val
    : null;
};

const extractText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (b): b is { type: 'text'; text: string } =>
        isObj(b) && b.type === 'text' && typeof b.text === 'string',
    )
    .map((b) => b.text)
    .join('\n');
};

/** Caps worker text without splitting a UTF-16 surrogate pair. */
export const truncateWorkerFinalText = (text: string): string => {
  const max = WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT;
  if (text.length <= max) return text;
  const lead = text.charCodeAt(max - 1);
  return text.slice(0, lead >= 0xd800 && lead <= 0xdbff ? max - 1 : max);
};

/** One API response: Claude may split it across records sharing `message.id`. */
interface AssistantResponse {
  readonly texts: string[];
  readonly seenRecords: Set<string>;
  usage: Record<string, unknown> | undefined;
}

/** Bounds per-response replay tracking on hostile input. */
const MAX_TRACKED_RECORDS = 4096;

/**
 * Summarizes the JSONL entries that belong to `expectedSessionId` only.
 * Assistant records are grouped by `message.id` first, so one API response
 * split across several records counts once: its usage is the latest snapshot
 * in the group (never summed per record), its text keeps every fragment, and
 * a replayed record (same `uuid`) adds nothing. Across responses, output and
 * cache-creation tokens add up; input and cache-read tokens describe the
 * final context, so the latest value wins.
 */
export function summarizeClaudeTranscript(
  raw: string,
  expectedSessionId: string,
): ClaudeTranscriptSummary {
  const responses: AssistantResponse[] = [];
  const byId = new Map<string, AssistantResponse>();
  let userMessages = 0;
  const sessionRows: string[] = [];

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isObj(entry) || entry.sessionId !== expectedSessionId) continue;
    sessionRows.push(trimmed);
    if (entry.type === 'user') {
      userMessages += 1;
      continue;
    }
    if (entry.type !== 'assistant') continue;
    const msg = isObj(entry.message) ? entry.message : undefined;
    const id =
      msg && typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : null;
    let response = id === null ? undefined : byId.get(id);
    if (!response) {
      response = { texts: [], seenRecords: new Set(), usage: undefined };
      responses.push(response);
      if (id !== null) byId.set(id, response);
    }
    const uuid = typeof entry.uuid === 'string' ? entry.uuid : null;
    if (uuid !== null) {
      if (response.seenRecords.has(uuid)) continue;
      if (response.seenRecords.size < MAX_TRACKED_RECORDS)
        response.seenRecords.add(uuid);
    }
    if (!msg) continue;
    const text = extractText(msg.content).trim();
    if (text) response.texts.push(text);
    if (isObj(msg.usage)) response.usage = msg.usage;
  }

  let lastText = '';
  let input: number | null = 0;
  let output: number | null = 0;
  let cacheRead: number | null = 0;
  let cacheCreate: number | null = 0;
  for (const response of responses) {
    if (response.texts.length > 0) lastText = response.texts.join('\n');
    const u = response.usage;
    if (u) {
      input = latestSafeInt(input, u.input_tokens);
      output = addSafeInt(output, u.output_tokens);
      cacheRead = latestSafeInt(cacheRead, u.cache_read_input_tokens);
      cacheCreate = addSafeInt(cacheCreate, u.cache_creation_input_tokens);
    }
  }
  const assistantMessages = responses.length;
  const messages = userMessages + assistantMessages;
  // Omitted (never '') when there are no rows or the newest row alone is
  // larger than the cap.
  const transcriptTail = tailLines(
    sessionRows,
    WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TRANSCRIPT,
  );

  return {
    finalText: truncateWorkerFinalText(lastText),
    usage: {
      ...(input !== null && input > 0 && { inputTokens: input }),
      ...(output !== null && output > 0 && { outputTokens: output }),
      ...(cacheRead !== null &&
        cacheRead > 0 && { cacheReadInputTokens: cacheRead }),
      ...(cacheCreate !== null &&
        cacheCreate > 0 && { cacheCreationInputTokens: cacheCreate }),
      ...(messages > 0 && { messageCount: messages }),
      ...(assistantMessages > 0 && {
        assistantMessageCount: assistantMessages,
      }),
    },
    ...(transcriptTail !== '' && { transcriptJsonl: transcriptTail }),
  };
}

/**
 * Reads `<expectedSessionId>.jsonl` under one of the pinned roots. The path is
 * matched against each root's admitted and canonical spelling, the root is
 * re-verified by identity, and the bytes come from a reader anchored on the
 * verified root handle. Any refusal, abort, or I/O failure yields an empty
 * summary.
 */
export async function readClaudeTranscriptSummary(
  transcriptPath: string,
  expectedSessionId: string,
  allowedRoots: readonly PinnedTranscriptRoot[],
  options: ReadClaudeTranscriptOptions,
): Promise<ClaudeTranscriptSummary> {
  const { platform, signal } = options;
  const maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_MAX_BYTES;
  const api = platform === 'win32' ? win32 : posix;
  if (
    signal?.aborted ||
    (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') ||
    typeof transcriptPath !== 'string' ||
    !transcriptPath ||
    transcriptPath.includes('\0') ||
    !api.isAbsolute(transcriptPath) ||
    typeof expectedSessionId !== 'string' ||
    !UUID_RE.test(expectedSessionId) ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    !Array.isArray(allowedRoots) ||
    api.basename(transcriptPath) !== `${expectedSessionId}.jsonl`
  )
    return empty();

  try {
    // Each pinned root is tried on its own, so an enclosing root (under which
    // a separately admitted alias is a refused symlink) cannot hide it.
    for (const root of allowedRoots) {
      if (signal?.aborted) return empty();
      const target = await resolveConfinedTranscriptTarget(
        transcriptPath,
        [root],
        {
          platform,
          ...(signal && { signal }),
          ...(options.rootFs && { fs: options.rootFs }),
        },
      );
      if (!target || signal?.aborted) continue;
      const leaf = target.segments[target.segments.length - 1];
      if (leaf !== `${expectedSessionId}.jsonl`) continue;
      const raw = await readConfinedTranscriptUtf8(
        target.root,
        target.segments,
        {
          platform,
          maxBytes,
          ...(signal && { signal }),
          ...(options.readFs && { fs: options.readFs }),
        },
      );
      if (raw === null || signal?.aborted) continue;
      const summary = summarizeClaudeTranscript(raw, expectedSessionId);
      return signal?.aborted ? empty() : summary;
    }
    return empty();
  } catch {
    return empty();
  }
}
