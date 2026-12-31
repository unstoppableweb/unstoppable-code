// Environment-neutral helpers for the IBM Bob Chat Completions adapter: plain
// JSON readers and a Server-Sent Events reader and writer over web streams.

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringField(
  record: JsonRecord,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function numberField(
  record: JsonRecord,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function recordField(
  record: JsonRecord,
  key: string,
): JsonRecord | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

export function arrayField(
  record: JsonRecord,
  key: string,
): unknown[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}

/** Thrown for a client request the adapter can't express to Bob. */
export class BobTranslationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BobTranslationError';
  }
}

export function parseJsonObject(bytes: Uint8Array): JsonRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new BobTranslationError('The request body is not valid JSON.');
  }
  if (!isRecord(parsed))
    throw new BobTranslationError('The request body must be a JSON object.');
  return parsed;
}

const MAX_MESSAGE_LENGTH = 500;

/**
 * An upstream message made safe to show: control characters become spaces,
 * each secret is replaced, and the result is bounded.
 */
export function cleanUpstreamMessage(
  message: string,
  redact: readonly string[] = [],
): string {
  let clean = Array.from(message, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : char;
  })
    .join('')
    .trim();
  for (const secret of redact)
    if (secret.length >= 8) clean = clean.split(secret).join('[redacted]');
  return clean.slice(0, MAX_MESSAGE_LENGTH);
}

/**
 * Most characters one stream element may hold: a pending SSE line plus the
 * event it belongs to, or one output item's text or arguments. Past it the
 * stream fails rather than buffering without limit.
 */
export const MAX_STREAM_ITEM_CHARS = 8 * 1024 * 1024;

export function encodeJson(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(value));
}

/**
 * One parsed SSE event, or a comment line (`: ping`), which carries no data
 * and is reported so a translator can keep the client's stream alive.
 */
export interface SseEvent {
  readonly event?: string;
  readonly data: string;
  readonly comment?: true;
}

/**
 * Incremental SSE reader. Accepts LF, CRLF and CR line endings, joins
 * multi-line `data:` fields with `\n`, and skips comments and unknown fields.
 */
export class SseReader {
  private buffer = '';
  /** Set once a line outgrew the limit; the reader drops the rest. */
  overflowed = false;
  private dataLines: string[] = [];
  private pendingDataChars = 0;
  private eventName: string | undefined;
  private readonly decoder = new TextDecoder();

  push(chunk: Uint8Array): SseEvent[] {
    if (this.overflowed) return [];
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const events = this.drain(false);
    if (this.buffer.length + this.pendingDataChars > MAX_STREAM_ITEM_CHARS) {
      this.overflowed = true;
      this.buffer = '';
      this.dataLines = [];
      this.pendingDataChars = 0;
    }
    return events;
  }

  /** Flush at end of stream; a trailing event without a blank line counts. */
  end(): SseEvent[] {
    this.buffer += this.decoder.decode();
    return this.drain(true);
  }

  private drain(final: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match) break;
      // A lone CR at the end of the buffer may be the first half of CRLF.
      if (match[0] === '\r' && match.index === this.buffer.length - 1 && !final)
        break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.line(line, events);
    }
    if (final) {
      if (this.buffer.length > 0) this.line(this.buffer, events);
      this.buffer = '';
      this.line('', events);
    }
    return events;
  }

  private line(line: string, events: SseEvent[]): void {
    if (line === '') {
      if (this.dataLines.length > 0)
        events.push({
          ...(this.eventName === undefined ? {} : { event: this.eventName }),
          data: this.dataLines.join('\n'),
        });
      this.dataLines = [];
      this.pendingDataChars = 0;
      this.eventName = undefined;
      return;
    }
    if (line.startsWith(':')) {
      events.push({ data: '', comment: true });
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      this.dataLines.push(value);
      this.pendingDataChars += value.length + 1;
    } else if (field === 'event') this.eventName = value;
  }
}

export function encodeSseEvent(
  event: string | undefined,
  data: unknown,
): Uint8Array {
  const prefix = event === undefined ? '' : `event: ${event}\n`;
  return new TextEncoder().encode(`${prefix}data: ${JSON.stringify(data)}\n\n`);
}

/** A bare SSE comment: every SSE client ignores it, idle timers see bytes. */
export const SSE_KEEPALIVE: Uint8Array = new TextEncoder().encode(
  ': keepalive\n\n',
);

/** Random suffix for IDs the adapter mints; never derived from content. */
export function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `${prefix}${hex}`;
}

/** Bob's Chat Completions usage, read leniently. */
export interface BobUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly cacheCreationTokens: number;
  readonly reasoningTokens: number;
}

export function readBobUsage(value: unknown): BobUsage | undefined {
  if (!isRecord(value)) return undefined;
  const promptTokens = numberField(value, 'prompt_tokens');
  const completionTokens = numberField(value, 'completion_tokens');
  if (promptTokens === undefined && completionTokens === undefined)
    return undefined;
  const promptDetails = recordField(value, 'prompt_tokens_details');
  const completionDetails = recordField(value, 'completion_tokens_details');
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    cachedTokens:
      numberField(value, 'cache_read_input_tokens') ??
      (promptDetails
        ? numberField(promptDetails, 'cached_tokens')
        : undefined) ??
      0,
    cacheCreationTokens: numberField(value, 'cache_creation_input_tokens') ?? 0,
    reasoningTokens:
      (completionDetails
        ? numberField(completionDetails, 'reasoning_tokens')
        : undefined) ?? 0,
  };
}

/** A tool call as Bob returns it, arguments still a JSON string. */
export interface BobToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export function readMessageToolCalls(message: JsonRecord): BobToolCall[] {
  const calls: BobToolCall[] = [];
  for (const entry of arrayField(message, 'tool_calls') ?? []) {
    if (!isRecord(entry)) continue;
    const fn = recordField(entry, 'function');
    const name = fn ? stringField(fn, 'name') : undefined;
    if (!name) continue;
    calls.push({
      id: stringField(entry, 'id') ?? randomId('call_'),
      name,
      arguments: (fn ? stringField(fn, 'arguments') : undefined) ?? '',
    });
  }
  return calls;
}

/**
 * The stream index of a tool-call fragment. Chat Completions numbers parallel
 * calls with `index`; a fragment without one continues the open call unless
 * it carries a different `id`, which starts a new call.
 */
export function toolCallIndex(
  call: JsonRecord,
  open: { readonly toolIndex: number; readonly id: string } | undefined,
  highestIndex: number,
): number {
  const explicit = numberField(call, 'index');
  if (explicit !== undefined) return explicit;
  const id = stringField(call, 'id');
  if (open && (id === undefined || id === open.id)) return open.toolIndex;
  return highestIndex + 1;
}

/**
 * Chat Completions ordering both translators share:
 * - A tool result whose call isn't in the history (for example after a
 *   harness compacted it away) becomes user text, rather than an orphan Bob
 *   refuses.
 * - Consecutive user messages, and consecutive plain assistant messages,
 *   join into one.
 */
export function normalizeChatMessages(messages: JsonRecord[]): JsonRecord[] {
  const out: JsonRecord[] = [];
  const calls = new Set<string>();
  for (const original of messages) {
    let message = original;
    if (message.role === 'assistant')
      for (const call of arrayField(message, 'tool_calls') ?? [])
        if (isRecord(call) && typeof call.id === 'string') calls.add(call.id);
    if (message.role === 'tool') {
      const id = stringField(message, 'tool_call_id') ?? '';
      if (!calls.has(id))
        message = {
          role: 'user',
          content: `Result of an earlier tool call (${id}): ${stringField(message, 'content') ?? ''}`,
        };
    }
    // An assistant turn with neither text nor tool calls carries nothing.
    if (
      message.role === 'assistant' &&
      message.tool_calls === undefined &&
      (message.content === null || message.content === '')
    )
      continue;
    const previous = out.length > 0 ? out[out.length - 1] : undefined;
    const plain = (entry: JsonRecord): boolean =>
      typeof entry.content === 'string' && entry.tool_calls === undefined;
    if (
      previous &&
      previous.role === message.role &&
      (message.role === 'user' || message.role === 'assistant') &&
      plain(previous) &&
      plain(message)
    ) {
      out[out.length - 1] = {
        ...previous,
        content: `${String(previous.content)}\n\n${String(message.content)}`,
      };
      continue;
    }
    out.push(message);
  }
  return out;
}

/** Parse tool arguments into the object both client protocols need. */
export function parseToolArguments(raw: string): JsonRecord | undefined {
  if (raw.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Text from Bob's `message.content`: a string, or text parts. */
export function readMessageText(message: JsonRecord): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      isRecord(part) && typeof part.text === 'string' ? part.text : '',
    )
    .join('');
}
