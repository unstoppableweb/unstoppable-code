// Claude Messages <-> Bob Chat Completions. Claude Code speaks the Anthropic
// Messages API; Bob's Inference keys answer only Chat Completions.

import {
  arrayField,
  BobTranslationError,
  cleanUpstreamMessage,
  encodeSseEvent,
  isRecord,
  MAX_STREAM_ITEM_CHARS,
  normalizeChatMessages,
  numberField,
  parseToolArguments,
  randomId,
  readBobUsage,
  readMessageText,
  readMessageToolCalls,
  recordField,
  stringField,
  type BobUsage,
  toolCallIndex,
  type JsonRecord,
} from './shared';

/** Stands in for content Bob is not sent, so a chat that holds it continues. */
export const BOB_OMITTED_IMAGE_TEXT =
  '[An image was here. It was not sent to IBM Bob, which this app connects without image input.]';
export const BOB_OMITTED_DOCUMENT_TEXT =
  '[A document was here. It was not sent to IBM Bob, which this app connects without document input.]';

function systemText(system: unknown): string | undefined {
  if (typeof system === 'string') return system || undefined;
  if (!Array.isArray(system)) return undefined;
  const text = system
    .map((block) =>
      isRecord(block) && typeof block.text === 'string' ? block.text : '',
    )
    .filter((part) => part.length > 0)
    .join('\n\n');
  return text || undefined;
}

function blockText(block: JsonRecord): string | undefined {
  switch (block.type) {
    case 'text':
      return stringField(block, 'text') ?? '';
    case 'image':
      return BOB_OMITTED_IMAGE_TEXT;
    case 'document':
      return BOB_OMITTED_DOCUMENT_TEXT;
    default:
      return undefined;
  }
}

/**
 * Blocks Bob can't take, such as server tool calls and their results from an
 * earlier Claude turn, become a note, so a chat that switched to Bob goes on.
 */
function omittedBlockText(block: JsonRecord): string {
  const type = typeof block.type === 'string' ? block.type : 'unknown';
  return `[A ${type} block from this chat was not sent to IBM Bob.]`;
}

function toolResultContent(block: JsonRecord): string {
  const content = block.content;
  let text: string;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content))
    text = content
      .map((part) => (isRecord(part) ? (blockText(part) ?? '') : ''))
      .filter((part) => part.length > 0)
      .join('\n');
  else text = '';
  return block.is_error === true ? `Error: ${text}` : text;
}

// Assistant history blocks Bob never produced and can't take back: the
// thinking a Claude model returned earlier in a chat that switched to Bob.
const DROPPED_ASSISTANT_BLOCKS: ReadonlySet<string> = new Set([
  'thinking',
  'redacted_thinking',
]);

function translateMessages(
  messages: unknown[],
  instructions: string[],
): JsonRecord[] {
  const out: JsonRecord[] = [];
  for (const message of messages) {
    if (!isRecord(message))
      throw new BobTranslationError('A message is malformed.');
    const role = message.role;
    const content = message.content;
    if (role === 'system' || role === 'developer') {
      const text = systemText(content);
      if (text) instructions.push(text);
      continue;
    }
    if (role !== 'user' && role !== 'assistant')
      throw new BobTranslationError(
        `Unsupported message role: ${String(role)}.`,
      );
    if (typeof content === 'string') {
      out.push({ role, content });
      continue;
    }
    if (!Array.isArray(content))
      throw new BobTranslationError('A message has no content.');
    if (role === 'assistant') {
      const texts: string[] = [];
      const toolCalls: JsonRecord[] = [];
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === 'tool_use') {
          const id = stringField(block, 'id');
          const name = stringField(block, 'name');
          if (!id || !name)
            throw new BobTranslationError(
              'A tool call in the history is malformed.',
            );
          toolCalls.push({
            id,
            type: 'function',
            function: { name, arguments: JSON.stringify(block.input ?? {}) },
          });
          continue;
        }
        if (
          typeof block.type === 'string' &&
          DROPPED_ASSISTANT_BLOCKS.has(block.type)
        )
          continue;
        const text = blockText(block) ?? omittedBlockText(block);
        if (text) texts.push(text);
      }
      const assistant: JsonRecord = {
        role: 'assistant',
        content: texts.length > 0 ? texts.join('') : null,
      };
      if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
      if (texts.length > 0 || toolCalls.length > 0) out.push(assistant);
      continue;
    }
    // A user turn: tool results go first, as `tool` messages answering the
    // assistant's calls, then any remaining text as the user's own message.
    const texts: string[] = [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'tool_result') {
        const toolUseId = stringField(block, 'tool_use_id');
        if (!toolUseId)
          throw new BobTranslationError('A tool result has no tool_use_id.');
        out.push({
          role: 'tool',
          tool_call_id: toolUseId,
          content: toolResultContent(block),
        });
        continue;
      }
      const text = blockText(block) ?? omittedBlockText(block);
      if (text) texts.push(text);
    }
    if (texts.length > 0)
      out.push({ role: 'user', content: texts.join('\n\n') });
  }
  return out;
}

function translateTools(tools: unknown[]): JsonRecord[] {
  const out: JsonRecord[] = [];
  for (const tool of tools) {
    if (!isRecord(tool)) continue;
    const name = stringField(tool, 'name');
    // Server tools (web search, code execution) run at Anthropic and have no
    // schema; Bob can't run them, so they are not offered.
    const schema = recordField(tool, 'input_schema');
    if (!name || !schema) continue;
    const description = stringField(tool, 'description');
    out.push({
      type: 'function',
      function: {
        name,
        ...(description ? { description } : {}),
        parameters: schema,
      },
    });
  }
  return out;
}

function translateToolChoice(choice: JsonRecord): unknown {
  switch (choice.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'none':
      return 'none';
    case 'tool': {
      const name = stringField(choice, 'name');
      if (!name) throw new BobTranslationError('tool_choice names no tool.');
      return { type: 'function', function: { name } };
    }
    default:
      throw new BobTranslationError('tool_choice is not supported.');
  }
}

export interface TranslatedRequest {
  readonly body: JsonRecord;
  readonly stream: boolean;
  /** The model the client asked for, echoed back in responses. */
  readonly model: string;
}

/** An Anthropic Messages request as a Bob Chat Completions request. */
export function translateAnthropicRequest(
  request: JsonRecord,
): TranslatedRequest {
  const model = stringField(request, 'model');
  if (!model) throw new BobTranslationError('The request names no model.');
  const messages = arrayField(request, 'messages');
  if (!messages) throw new BobTranslationError('The request has no messages.');
  const system = systemText(request.system);
  const instructions = system ? [system] : [];
  const chatMessages = normalizeChatMessages(
    translateMessages(messages, instructions),
  );
  if (instructions.length > 0)
    chatMessages.unshift({
      role: 'system',
      content: instructions.join('\n\n'),
    });
  const stream = request.stream === true;
  const body: JsonRecord = { model, messages: chatMessages, stream };
  if (stream) body.stream_options = { include_usage: true };
  const maxTokens = numberField(request, 'max_tokens');
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  const temperature = numberField(request, 'temperature');
  if (temperature !== undefined) body.temperature = temperature;
  const topP = numberField(request, 'top_p');
  if (topP !== undefined) body.top_p = topP;
  const stop = (arrayField(request, 'stop_sequences') ?? []).filter(
    (sequence) => typeof sequence === 'string',
  );
  if (stop.length > 0) body.stop = stop;
  const tools = arrayField(request, 'tools');
  const chatTools = tools ? translateTools(tools) : [];
  const choice = recordField(request, 'tool_choice');
  const forced =
    choice?.type === 'tool' ? stringField(choice, 'name') : undefined;
  // A forced tool must be one Bob was offered, not a dropped server tool,
  // even when every offered tool was dropped.
  if (
    forced !== undefined &&
    !chatTools.some(
      (tool) => isRecord(tool.function) && tool.function.name === forced,
    )
  )
    throw new BobTranslationError(`IBM Bob can't use the ${forced} tool.`);
  if (chatTools.length > 0) {
    body.tools = chatTools;
    if (choice) {
      body.tool_choice = translateToolChoice(choice);
      if (choice.disable_parallel_tool_use === true)
        body.parallel_tool_calls = false;
    }
  }
  // Not sent: `thinking` (Bob's aliases are not qualified for reasoning
  // control), `metadata` (an account identifier), `top_k`, and every
  // `cache_control` marker, which Chat Completions doesn't define.
  return { body, stream, model };
}

type AnthropicStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'tool_use'
  | 'refusal'
  | 'stop_sequence';

/**
 * Some backends finish a tool-calling turn with `stop`; a turn that returned
 * a tool call still ends in `tool_use`, unless it ran out of tokens.
 */
function stopReason(
  finish: string | undefined,
  returnedToolCall: boolean,
): AnthropicStopReason {
  if (returnedToolCall && finish !== 'length') return 'tool_use';
  switch (finish) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

/**
 * Anthropic counts cache reads and writes outside `input_tokens`; Bob's
 * `prompt_tokens` includes them. The total a harness uses to track its
 * context stays the prompt total either way.
 */
function anthropicUsage(usage: BobUsage | undefined): JsonRecord {
  if (!usage) return { input_tokens: 0, output_tokens: 0 };
  return {
    input_tokens: Math.max(
      0,
      usage.promptTokens - usage.cachedTokens - usage.cacheCreationTokens,
    ),
    output_tokens: usage.completionTokens,
    cache_read_input_tokens: usage.cachedTokens,
    cache_creation_input_tokens: usage.cacheCreationTokens,
  };
}

/** A complete Bob response as an Anthropic message. */
export function anthropicMessageFromChat(
  chat: JsonRecord,
  model: string,
): JsonRecord {
  const choice = (arrayField(chat, 'choices') ?? []).find(isRecord);
  const message = choice ? recordField(choice, 'message') : undefined;
  if (!choice || !message)
    throw new BobTranslationError('IBM Bob returned no message.');
  const content: JsonRecord[] = [];
  const text = readMessageText(message);
  if (text) content.push({ type: 'text', text });
  for (const call of readMessageToolCalls(message)) {
    const input = parseToolArguments(call.arguments);
    if (!input)
      throw new BobTranslationError(
        'IBM Bob returned malformed tool arguments.',
      );
    content.push({ type: 'tool_use', id: call.id, name: call.name, input });
  }
  return {
    id: randomId('msg_'),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason(
      stringField(choice, 'finish_reason'),
      content.some((block) => block.type === 'tool_use'),
    ),
    stop_sequence: null,
    usage: anthropicUsage(readBobUsage(chat.usage)),
  };
}

/**
 * Turns Bob's `chat.completion.chunk` events into Anthropic stream events.
 * Bob sends text and tool argument deltas, a finish reason, then a usage
 * chunk (with empty or absent choices), a metadata chunk with no choices, and
 * `[DONE]`. `message_delta` waits for the usage, so it is sent at the end.
 */
export class AnthropicStreamTranslator {
  private started = false;
  private finished = false;
  private failed = false;
  private finishReason: string | undefined;
  private usage: BobUsage | undefined;
  private nextIndex = 0;
  private open:
    | { kind: 'text'; index: number }
    | {
        kind: 'tool';
        index: number;
        toolIndex: number;
        id: string;
        arguments: string;
      }
    | undefined;
  private readonly closedTools = new Set<number>();
  private highestToolIndex = -1;
  private readonly messageId = randomId('msg_');

  constructor(
    private readonly model: string,
    private readonly redact: readonly string[] = [],
  ) {}

  get done(): boolean {
    return this.finished || this.failed;
  }

  /** Translate one SSE `data` payload. */
  push(data: string): Uint8Array[] {
    if (this.finished || this.failed) return [];
    if (data.trim() === '[DONE]') return this.finish();
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      return this.fail('IBM Bob sent a malformed stream event.');
    }
    if (!isRecord(chunk)) return [];
    const out: Uint8Array[] = [];
    const error = recordField(chunk, 'error');
    if (error)
      return this.fail(
        cleanUpstreamMessage(
          stringField(error, 'message') ?? '',
          this.redact,
        ) || 'IBM Bob reported an error.',
      );
    const usage = readBobUsage(chunk.usage);
    if (usage) this.usage = usage;
    for (const choice of arrayField(chunk, 'choices') ?? []) {
      if (!isRecord(choice)) continue;
      const delta = recordField(choice, 'delta');
      if (delta) {
        const text = stringField(delta, 'content');
        if (text) {
          this.start(out);
          if (this.open?.kind !== 'text') {
            this.close(out);
            if (this.failed) return out;
            const index = this.nextIndex++;
            this.open = { kind: 'text', index };
            out.push(
              encodeSseEvent('content_block_start', {
                type: 'content_block_start',
                index,
                content_block: { type: 'text', text: '' },
              }),
            );
          }
          out.push(
            encodeSseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: this.open.index,
              delta: { type: 'text_delta', text },
            }),
          );
        }
        for (const call of arrayField(delta, 'tool_calls') ?? []) {
          if (!isRecord(call)) continue;
          const failure = this.toolDelta(call, out);
          if (failure) return [...out, ...failure];
        }
      }
      const finish = stringField(choice, 'finish_reason');
      if (finish) this.finishReason = finish;
    }
    return out;
  }

  /** The upstream ended. Without a finish reason this is a failure. */
  end(): Uint8Array[] {
    if (this.finished || this.failed) return [];
    if (this.finishReason === undefined)
      return this.fail('IBM Bob ended the response before it finished.');
    return this.finish();
  }

  private toolDelta(
    call: JsonRecord,
    out: Uint8Array[],
  ): Uint8Array[] | undefined {
    const toolIndex = toolCallIndex(
      call,
      this.open?.kind === 'tool' ? this.open : undefined,
      this.highestToolIndex,
    );
    const fn = recordField(call, 'function');
    const args = fn ? stringField(fn, 'arguments') : undefined;
    if (this.open?.kind !== 'tool' || this.open.toolIndex !== toolIndex) {
      // Anthropic blocks are sequential: a fragment for a call that already
      // closed can't be placed, so the response fails instead of misplacing it.
      if (this.closedTools.has(toolIndex))
        return this.fail('IBM Bob interleaved tool call arguments.');
      const name = fn ? stringField(fn, 'name') : undefined;
      if (!name)
        return this.fail('IBM Bob started a tool call without a name.');
      this.start(out);
      this.close(out);
      if (this.failed) return [];
      const index = this.nextIndex++;
      const id = stringField(call, 'id') ?? randomId('toolu_');
      this.highestToolIndex = Math.max(this.highestToolIndex, toolIndex);
      this.open = { kind: 'tool', index, toolIndex, id, arguments: '' };
      out.push(
        encodeSseEvent('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id,
            name,
            input: {},
          },
        }),
      );
    }
    if (args) {
      this.open.arguments += args;
      if (this.open.arguments.length > MAX_STREAM_ITEM_CHARS)
        return this.fail(
          'IBM Bob sent tool arguments larger than this app accepts.',
        );
      out.push(
        encodeSseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: this.open.index,
          delta: { type: 'input_json_delta', partial_json: args },
        }),
      );
    }
    return undefined;
  }

  private start(out: Uint8Array[]): void {
    if (this.started) return;
    this.started = true;
    out.push(
      encodeSseEvent('message_start', {
        type: 'message_start',
        message: {
          id: this.messageId,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    );
  }

  /**
   * End the open block. A tool call whose streamed arguments aren't a JSON
   * object fails the response instead, as the non-streamed path does, so the
   * harness never gets a `tool_use` it can't parse.
   */
  private close(out: Uint8Array[]): void {
    if (!this.open) return;
    if (this.open.kind === 'tool') {
      this.closedTools.add(this.open.toolIndex);
      if (!parseToolArguments(this.open.arguments)) {
        this.open = undefined;
        out.push(...this.fail('IBM Bob returned malformed tool arguments.'));
        return;
      }
    }
    out.push(
      encodeSseEvent('content_block_stop', {
        type: 'content_block_stop',
        index: this.open.index,
      }),
    );
    this.open = undefined;
  }

  private finish(): Uint8Array[] {
    if (this.finishReason === undefined)
      return this.fail('IBM Bob ended the response before it finished.');
    const out: Uint8Array[] = [];
    this.start(out);
    this.close(out);
    if (this.failed) return out;
    this.finished = true;
    out.push(
      encodeSseEvent('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason(
            this.finishReason,
            this.highestToolIndex >= 0,
          ),
          stop_sequence: null,
        },
        usage: anthropicUsage(this.usage),
      }),
      encodeSseEvent('message_stop', { type: 'message_stop' }),
    );
    return out;
  }

  /** End the response with an error event, once. */
  fail(message: string): Uint8Array[] {
    if (this.finished || this.failed) return [];
    this.failed = true;
    return [
      encodeSseEvent('error', {
        type: 'error',
        error: { type: 'api_error', message },
      }),
    ];
  }
}
