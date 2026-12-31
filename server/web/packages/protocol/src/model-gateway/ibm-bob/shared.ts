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

export const MAX_STREAM_ITEM_CHARS = 8 * 1024 * 1024;

export function encodeJson(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(value));
}

export interface SseEvent {
  readonly event?: string;
  readonly data: string;
  readonly comment?: true;
}

export class SseReader {
  private buffer = '';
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

  end(): SseEvent[] {
    this.buffer += this.decoder.decode();
    return this.drain(true);
  }

  private drain(final: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match) break;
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

export const SSE_KEEPALIVE: Uint8Array = new TextEncoder().encode(
  ': keepalive\n\n',
);

export function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `${prefix}${hex}`;
}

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

export function parseToolArguments(raw: string): JsonRecord | undefined {
  if (raw.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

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
