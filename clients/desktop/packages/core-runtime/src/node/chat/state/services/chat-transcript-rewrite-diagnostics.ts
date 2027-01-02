import { createHash } from 'node:crypto';
import { warn } from '../../host/diagnostics/port';

export type ChatTranscriptRewriteReason =
  | 'patch'
  | 'removal'
  | 'mixed_active'
  | 'prompt_relocation'
  | 'replacement';

export interface ChatTranscriptFullRewriteDiagnostic {
  version: 1;
  timestamp: string;
  kind: 'chat_transcript_full_rewrite';
  reason: ChatTranscriptRewriteReason;
  chatTranscriptRewriteChatKey: string;
  chatTranscriptRewriteCommittedRows: number;
  chatTranscriptRewriteCommittedBytes: number;
  chatTranscriptRewriteBytesWritten?: number;
  chatTranscriptRewriteDurationMs?: number;
  chatTranscriptRewritePatchedRows: number;
  chatTranscriptRewriteRemovedRows: number;
  chatTranscriptRewritePatchedBlockTypes: string[];
  chatTranscriptRewriteActiveTail: boolean;
  chatTranscriptRewriteSuppressedCount: number;
}

export interface ChatTranscriptRewriteRateDiagnostic {
  version: 1;
  timestamp: string;
  kind: 'chat_transcript_rewrite_rate_exceeded';
  chatTranscriptRewriteChatKey: string;
  chatTranscriptRewriteRateWindowMs: number;
  chatTranscriptRewriteRateThresholdBytes: number;
  chatTranscriptRewriteRateCommittedBytes: number;
  chatTranscriptRewriteRateRewrites: number;
  chatTranscriptRewriteRateReasons: ChatTranscriptRewriteReason[];
}

export interface ChatTranscriptFullRewrite {
  chatId: string;
  reason: ChatTranscriptRewriteReason;
  committedRows: number;
  committedBytes: number;
  measurement?: { bytesWritten: number; durationMs: number };
  patchedRows: number;
  removedRows: number;
  patchedBlockTypes: Iterable<string>;
  activeTail: boolean;
}

export type ChatTranscriptRewriteDiagnosticSink = (
  diagnostic: ChatTranscriptFullRewriteDiagnostic,
) => void;
export type ChatTranscriptRewriteRateDiagnosticSink = (
  diagnostic: ChatTranscriptRewriteRateDiagnostic,
) => void;

export const CHAT_TRANSCRIPT_REWRITE_DIAGNOSTIC_INTERVAL_MS = 60_000;
export const CHAT_TRANSCRIPT_REWRITE_RATE_WINDOW_MS = 60_000;
export const CHAT_TRANSCRIPT_REWRITE_RATE_BUCKET_MS = 10_000;
export const CHAT_TRANSCRIPT_REWRITE_RATE_THRESHOLD_BYTES = 128 * 1024 * 1024;
const MAX_TRACKED_CHATS = 256;
const MAX_BLOCK_TYPES = 8;
const RATE_BUCKET_COUNT =
  CHAT_TRANSCRIPT_REWRITE_RATE_WINDOW_MS /
  CHAT_TRANSCRIPT_REWRITE_RATE_BUCKET_MS;
const RATE_REASON_BITS: Record<ChatTranscriptRewriteReason, number> = {
  patch: 1 << 0,
  removal: 1 << 1,
  mixed_active: 1 << 2,
  prompt_relocation: 1 << 3,
  replacement: 1 << 4,
};
const RATE_REASONS: ChatTranscriptRewriteReason[] = [
  'mixed_active',
  'patch',
  'prompt_relocation',
  'removal',
  'replacement',
];
const CHAT_KEY_HASH_PREFIX = createHash('sha256').update(
  'chat-transcript-rewrite\0',
);

function logRewriteWarning(message: string, diagnostic: unknown): void {
  warn(message, diagnostic);
}

const logRecord: ChatTranscriptRewriteDiagnosticSink = (diagnostic) =>
  logRewriteWarning(
    '[chat-storage] full committed transcript rewrite',
    diagnostic,
  );
const logRateRecord: ChatTranscriptRewriteRateDiagnosticSink = (diagnostic) =>
  logRewriteWarning(
    '[chat-storage] full rewrite rate above threshold',
    diagnostic,
  );
const discardRateRecord: ChatTranscriptRewriteRateDiagnosticSink = () =>
  undefined;

interface RateState {
  bucketSlots: Float64Array;
  bucketBytes: Float64Array;
  bucketRewrites: Float64Array;
  bucketReasons: Uint8Array;
  lastAlertAt?: number;
}

let log: ChatTranscriptRewriteDiagnosticSink = logRecord;
let rateLog: ChatTranscriptRewriteRateDiagnosticSink = logRateRecord;
let forward: ChatTranscriptRewriteDiagnosticSink | undefined;
let rateForward: ChatTranscriptRewriteRateDiagnosticSink | undefined;
let now: () => number = Date.now;
const lastRecordedAt = new Map<string, number>();
const suppressed = new Map<string, number>();
const rateStates = new Map<string, RateState>();

function opaqueChatKey(chatId: string): string {
  return CHAT_KEY_HASH_PREFIX.copy()
    .update(chatId)
    .digest()
    .toString('hex', 0, 8);
}

function boundedBlockTypes(types: Iterable<string>): string[] {
  if (Array.isArray(types) && types.length === 0) return [];
  return Array.from(new Set(types)).sort().slice(0, MAX_BLOCK_TYPES);
}

function newRateState(): RateState {
  const bucketSlots = new Float64Array(RATE_BUCKET_COUNT);
  bucketSlots.fill(-1);
  return {
    bucketSlots,
    bucketBytes: new Float64Array(RATE_BUCKET_COUNT),
    bucketRewrites: new Float64Array(RATE_BUCKET_COUNT),
    bucketReasons: new Uint8Array(RATE_BUCKET_COUNT),
  };
}

function touchRateState(key: string): RateState {
  let state = rateStates.get(key);
  if (state === undefined) state = newRateState();
  rateStates.delete(key);
  rateStates.set(key, state);
  if (rateStates.size > MAX_TRACKED_CHATS) {
    const oldest = rateStates.keys().next().value;
    if (oldest !== undefined) rateStates.delete(oldest);
  }
  return state;
}

function reportRate(
  rewrite: ChatTranscriptFullRewrite,
  key: string,
  at: number,
): void {
  const state = touchRateState(key);
  const slot = Math.floor(at / CHAT_TRANSCRIPT_REWRITE_RATE_BUCKET_MS);
  const bucketIndex =
    ((slot % RATE_BUCKET_COUNT) + RATE_BUCKET_COUNT) % RATE_BUCKET_COUNT;
  const previousSlot = state.bucketSlots[bucketIndex];
  if (
    previousSlot !== slot &&
    (previousSlot < slot - (RATE_BUCKET_COUNT - 1) || previousSlot > slot)
  ) {
    state.bucketSlots[bucketIndex] = slot;
    state.bucketBytes[bucketIndex] = 0;
    state.bucketRewrites[bucketIndex] = 0;
    state.bucketReasons[bucketIndex] = 0;
  }
  state.bucketSlots[bucketIndex] = slot;
  state.bucketBytes[bucketIndex] += rewrite.committedBytes;
  state.bucketRewrites[bucketIndex] += 1;
  state.bucketReasons[bucketIndex] |= RATE_REASON_BITS[rewrite.reason];

  const oldestSlot = slot - (RATE_BUCKET_COUNT - 1);
  let committedBytes = 0;
  let rewrites = 0;
  let reasonMask = 0;
  for (let index = 0; index < RATE_BUCKET_COUNT; index += 1) {
    const bucketSlot = state.bucketSlots[index];
    if (bucketSlot >= oldestSlot && bucketSlot <= slot) {
      committedBytes += state.bucketBytes[index];
      rewrites += state.bucketRewrites[index];
      reasonMask |= state.bucketReasons[index];
    }
  }
  if (committedBytes < CHAT_TRANSCRIPT_REWRITE_RATE_THRESHOLD_BYTES) return;
  if (
    state.lastAlertAt !== undefined &&
    at - state.lastAlertAt < CHAT_TRANSCRIPT_REWRITE_RATE_WINDOW_MS
  )
    return;

  state.lastAlertAt = at;
  const reasons: ChatTranscriptRewriteReason[] = [];
  for (let index = 0; index < RATE_REASONS.length; index += 1) {
    const reason = RATE_REASONS[index];
    if ((reasonMask & RATE_REASON_BITS[reason]) !== 0) reasons.push(reason);
  }
  const diagnostic: ChatTranscriptRewriteRateDiagnostic = {
    version: 1,
    timestamp: new Date(at).toISOString(),
    kind: 'chat_transcript_rewrite_rate_exceeded',
    chatTranscriptRewriteChatKey: key,
    chatTranscriptRewriteRateWindowMs: CHAT_TRANSCRIPT_REWRITE_RATE_WINDOW_MS,
    chatTranscriptRewriteRateThresholdBytes:
      CHAT_TRANSCRIPT_REWRITE_RATE_THRESHOLD_BYTES,
    chatTranscriptRewriteRateCommittedBytes: committedBytes,
    chatTranscriptRewriteRateRewrites: rewrites,
    chatTranscriptRewriteRateReasons: reasons,
  };
  try {
    rateLog(diagnostic);
  } catch {}
  try {
    rateForward?.(diagnostic);
  } catch {}
}

export function reportChatTranscriptFullRewrite(
  rewrite: ChatTranscriptFullRewrite,
): void {
  try {
    const key = opaqueChatKey(rewrite.chatId);
    const at = now();
    try {
      reportRate(rewrite, key, at);
    } catch {}
    const previous = lastRecordedAt.get(key);
    if (
      previous !== undefined &&
      at - previous < CHAT_TRANSCRIPT_REWRITE_DIAGNOSTIC_INTERVAL_MS
    ) {
      suppressed.set(key, (suppressed.get(key) ?? 0) + 1);
      return;
    }
    lastRecordedAt.delete(key);
    lastRecordedAt.set(key, at);
    if (lastRecordedAt.size > MAX_TRACKED_CHATS) {
      const oldest = lastRecordedAt.keys().next().value;
      if (oldest !== undefined) {
        lastRecordedAt.delete(oldest);
        suppressed.delete(oldest);
      }
    }
    const suppressedCount = suppressed.get(key) ?? 0;
    suppressed.delete(key);
    const record: ChatTranscriptFullRewriteDiagnostic = {
      version: 1,
      timestamp: new Date(at).toISOString(),
      kind: 'chat_transcript_full_rewrite',
      reason: rewrite.reason,
      chatTranscriptRewriteChatKey: key,
      chatTranscriptRewriteCommittedRows: rewrite.committedRows,
      chatTranscriptRewriteCommittedBytes: rewrite.committedBytes,
      chatTranscriptRewritePatchedRows: rewrite.patchedRows,
      chatTranscriptRewriteRemovedRows: rewrite.removedRows,
      chatTranscriptRewritePatchedBlockTypes: boundedBlockTypes(
        rewrite.patchedBlockTypes,
      ),
      chatTranscriptRewriteActiveTail: rewrite.activeTail,
      chatTranscriptRewriteSuppressedCount: suppressedCount,
    };
    if (rewrite.measurement !== undefined) {
      record.chatTranscriptRewriteBytesWritten =
        rewrite.measurement.bytesWritten;
      record.chatTranscriptRewriteDurationMs = rewrite.measurement.durationMs;
    }
    try {
      log(record);
    } catch {}
    forward?.(record);
  } catch {}
}

export function installChatTranscriptRewriteDiagnosticSink(
  sink: ChatTranscriptRewriteDiagnosticSink,
): void {
  forward = sink;
}

export function installChatTranscriptRewriteRateDiagnosticSink(
  sink: ChatTranscriptRewriteRateDiagnosticSink,
): void {
  rateForward = sink;
}

export function setChatTranscriptRewriteDiagnosticsForTests(
  options: {
    sink?: ChatTranscriptRewriteDiagnosticSink;
    rateSink?: ChatTranscriptRewriteRateDiagnosticSink;
    now?: () => number;
  } = {},
): void {
  log = options.sink ?? logRecord;
  rateLog = options.rateSink ?? discardRateRecord;
  forward = undefined;
  rateForward = undefined;
  now = options.now ?? Date.now;
  lastRecordedAt.clear();
  suppressed.clear();
  rateStates.clear();
}
