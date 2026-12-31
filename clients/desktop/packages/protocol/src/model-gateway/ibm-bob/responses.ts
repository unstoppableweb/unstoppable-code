// OpenAI Responses <-> Bob Chat Completions. Codex speaks the Responses API;
// Bob's Inference keys answer only Chat Completions.

import { BOB_OMITTED_DOCUMENT_TEXT, BOB_OMITTED_IMAGE_TEXT } from './anthropic';
import type { TranslatedRequest } from './anthropic';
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

/**
 * Codex's freeform tools (such as `apply_patch`) take raw text. Chat
 * Completions has only JSON functions, so each is offered as a function with
 * one string argument, and its calls are returned as `custom_tool_call`.
 */
const CUSTOM_TOOL_ARGUMENT = 'input';

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    switch (part.type) {
      case 'input_text':
      case 'output_text':
      case 'text':
        parts.push(stringField(part, 'text') ?? '');
        break;
      case 'input_image':
        parts.push(BOB_OMITTED_IMAGE_TEXT);
        break;
      case 'input_file':
        parts.push(BOB_OMITTED_DOCUMENT_TEXT);
        break;
      case 'refusal':
        parts.push(stringField(part, 'refusal') ?? '');
        break;
      default:
        // Content Bob can't take becomes a note, as on the Messages side.
        parts.push(
          `[${String(part.type)} content from this chat was not sent to IBM Bob.]`,
        );
    }
  }
  return parts.filter((part) => part.length > 0).join('\n\n');
}

// History items with nothing Bob can take: reasoning Bob never produced, and
// hosted tool calls whose tools are never offered to it.
const DROPPED_ITEMS: ReadonlySet<string> = new Set([
  'reasoning',
  'web_search_call',
  'image_generation_call',
  'file_search_call',
  'code_interpreter_call',
  'computer_call',
  'computer_call_output',
  'local_shell_call',
  'local_shell_call_output',
  'mcp_call',
  'mcp_list_tools',
  'mcp_approval_request',
  'mcp_approval_response',
]);

function translateInput(input: unknown, system: string[]): JsonRecord[] {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (!Array.isArray(input))
    throw new BobTranslationError('The request has no input.');
  const out: JsonRecord[] = [];
  // Consecutive calls join the assistant message before them, as Chat
  // Completions puts every parallel call on one assistant message.
  let assistant: JsonRecord | undefined;
  const pushCall = (id: string, name: string, args: string): void => {
    if (!assistant) {
      assistant = { role: 'assistant', content: null };
      out.push(assistant);
    }
    const calls = Array.isArray(assistant.tool_calls)
      ? assistant.tool_calls
      : [];
    calls.push({ id, type: 'function', function: { name, arguments: args } });
    assistant.tool_calls = calls;
  };
  for (const item of input) {
    if (!isRecord(item))
      throw new BobTranslationError('An input item is malformed.');
    const type = stringField(item, 'type') ?? 'message';
    if (DROPPED_ITEMS.has(type)) continue;
    if (type === 'message') {
      const role = item.role;
      const text = contentText(item.content);
      if (role === 'assistant') {
        assistant = { role: 'assistant', content: text || null };
        out.push(assistant);
        continue;
      }
      assistant = undefined;
      if (role === 'system' || role === 'developer') {
        if (text) system.push(text);
        continue;
      }
      if (role !== 'user')
        throw new BobTranslationError(
          `Unsupported message role: ${String(role)}.`,
        );
      if (text) out.push({ role: 'user', content: text });
      continue;
    }
    const callId = stringField(item, 'call_id');
    switch (type) {
      case 'function_call': {
        const name = stringField(item, 'name');
        if (!callId || !name)
          throw new BobTranslationError(
            'A function call in the history is malformed.',
          );
        pushCall(callId, name, stringField(item, 'arguments') ?? '{}');
        continue;
      }
      case 'custom_tool_call': {
        const name = stringField(item, 'name');
        if (!callId || !name)
          throw new BobTranslationError(
            'A tool call in the history is malformed.',
          );
        pushCall(
          callId,
          name,
          JSON.stringify({
            [CUSTOM_TOOL_ARGUMENT]: stringField(item, 'input') ?? '',
          }),
        );
        continue;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        if (!callId)
          throw new BobTranslationError('A tool result has no call_id.');
        assistant = undefined;
        const output = item.output;
        out.push({
          role: 'tool',
          tool_call_id: callId,
          content:
            typeof output === 'string'
              ? output
              : isRecord(output) && typeof output.content === 'string'
                ? output.content
                : contentText(output),
        });
        continue;
      }
      default:
        // Codex resends the whole history, so an item type this adapter
        // doesn't know is left out rather than refused on every turn.
        continue;
    }
  }
  return out;
}

interface TranslatedTools {
  readonly tools: JsonRecord[];
  readonly customNames: ReadonlySet<string>;
}

function translateTools(tools: unknown[]): TranslatedTools {
  const out: JsonRecord[] = [];
  const customNames = new Set<string>();
  for (const tool of tools) {
    if (!isRecord(tool)) continue;
    const name = stringField(tool, 'name');
    const description = stringField(tool, 'description');
    if (tool.type === 'function' && name) {
      out.push({
        type: 'function',
        function: {
          name,
          ...(description ? { description } : {}),
          parameters: recordField(tool, 'parameters') ?? {
            type: 'object',
            properties: {},
          },
        },
      });
      continue;
    }
    if (tool.type === 'custom' && name) {
      customNames.add(name);
      out.push({
        type: 'function',
        function: {
          name,
          description:
            `${description ?? ''}\n\nPass the tool's raw input as the \`${CUSTOM_TOOL_ARGUMENT}\` string.`.trim(),
          parameters: {
            type: 'object',
            properties: { [CUSTOM_TOOL_ARGUMENT]: { type: 'string' } },
            required: [CUSTOM_TOOL_ARGUMENT],
          },
        },
      });
    }
    // Hosted tools (web search, local shell, image generation) run at the
    // provider; Bob can't run them, so they are not offered.
  }
  return { tools: out, customNames };
}

export interface TranslatedResponsesRequest extends TranslatedRequest {
  /** Tools Codex declared freeform; their calls return as custom calls. */
  readonly customToolNames: ReadonlySet<string>;
}

/** A Responses request as a Bob Chat Completions request. */
export function translateResponsesRequest(
  request: JsonRecord,
): TranslatedResponsesRequest {
  const model = stringField(request, 'model');
  if (!model) throw new BobTranslationError('The request names no model.');
  const messages: JsonRecord[] = [];
  // Instructions and every system or developer item join one leading system
  // message: some Chat Completions backends refuse a system message later on.
  const system: string[] = [];
  const instructions = stringField(request, 'instructions');
  if (instructions) system.push(instructions);
  const conversation = translateInput(request.input, system);
  if (system.length > 0)
    messages.push({ role: 'system', content: system.join('\n\n') });
  messages.push(...normalizeChatMessages(conversation));
  const stream = request.stream === true;
  const body: JsonRecord = { model, messages, stream };
  if (stream) body.stream_options = { include_usage: true };
  const maxTokens = numberField(request, 'max_output_tokens');
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  const temperature = numberField(request, 'temperature');
  if (temperature !== undefined) body.temperature = temperature;
  const topP = numberField(request, 'top_p');
  if (topP !== undefined) body.top_p = topP;
  const translated = translateTools(arrayField(request, 'tools') ?? []);
  const choice = request.tool_choice;
  // A forced tool must be one Bob was offered, not a dropped hosted tool,
  // even when every offered tool was dropped.
  // An object form that names no tool (such as `allowed_tools`) has no
  // Chat Completions equivalent and is left out, so the default applies.
  const forced = isRecord(choice) ? stringField(choice, 'name') : undefined;
  if (forced !== undefined) {
    if (
      !translated.tools.some(
        (tool) => isRecord(tool.function) && tool.function.name === forced,
      )
    )
      throw new BobTranslationError(`IBM Bob can't use the ${forced} tool.`);
  }
  if (translated.tools.length > 0) {
    body.tools = translated.tools;
    if (choice === 'auto' || choice === 'none' || choice === 'required')
      body.tool_choice = choice;
    else if (forced)
      body.tool_choice = { type: 'function', function: { name: forced } };
    if (typeof request.parallel_tool_calls === 'boolean')
      body.parallel_tool_calls = request.parallel_tool_calls;
  }
  const text = recordField(request, 'text');
  const format = text ? recordField(text, 'format') : undefined;
  if (format?.type === 'json_schema') {
    const name = stringField(format, 'name') ?? 'response';
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name,
        schema: recordField(format, 'schema') ?? {},
        ...(typeof format.strict === 'boolean'
          ? { strict: format.strict }
          : {}),
      },
    };
  }
  // Not sent: `reasoning` (Bob's aliases are not qualified for reasoning
  // control), `store`, `include`, `prompt_cache_key`, `service_tier` and
  // client metadata, which Chat Completions doesn't define for Bob.
  return { body, stream, model, customToolNames: translated.customNames };
}

function responsesUsage(usage: BobUsage | undefined): JsonRecord | undefined {
  if (!usage) return undefined;
  return {
    input_tokens: usage.promptTokens,
    input_tokens_details: { cached_tokens: usage.cachedTokens },
    output_tokens: usage.completionTokens,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
    total_tokens: usage.promptTokens + usage.completionTokens,
  };
}

function incompleteReason(finish: string | undefined): string | undefined {
  if (finish === 'length') return 'max_output_tokens';
  if (finish === 'content_filter') return 'content_filter';
  return undefined;
}

function toolCallItem(
  call: { id: string; name: string; arguments: string },
  customToolNames: ReadonlySet<string>,
): JsonRecord {
  if (customToolNames.has(call.name)) {
    const parsed = parseToolArguments(call.arguments);
    const input = parsed?.[CUSTOM_TOOL_ARGUMENT];
    if (typeof input !== 'string')
      throw new BobTranslationError(
        'IBM Bob returned malformed tool arguments.',
      );
    return {
      type: 'custom_tool_call',
      id: randomId('ctc_'),
      call_id: call.id,
      name: call.name,
      input,
      status: 'completed',
    };
  }
  return {
    type: 'function_call',
    id: randomId('fc_'),
    call_id: call.id,
    name: call.name,
    arguments: call.arguments || '{}',
    status: 'completed',
  };
}

function responseObject(
  id: string,
  model: string,
  createdAt: number,
  status: string,
  output: JsonRecord[],
  extra: JsonRecord,
): JsonRecord {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status,
    model,
    output,
    ...extra,
  };
}

/** A complete Bob response as a Responses object. */
export function responsesObjectFromChat(
  chat: JsonRecord,
  request: TranslatedResponsesRequest,
): JsonRecord {
  const choice = (arrayField(chat, 'choices') ?? []).find(isRecord);
  const message = choice ? recordField(choice, 'message') : undefined;
  if (!choice || !message)
    throw new BobTranslationError('IBM Bob returned no message.');
  const output: JsonRecord[] = [];
  const text = readMessageText(message);
  if (text)
    output.push({
      type: 'message',
      id: randomId('msg_'),
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  for (const call of readMessageToolCalls(message))
    output.push(toolCallItem(call, request.customToolNames));
  const reason = incompleteReason(stringField(choice, 'finish_reason'));
  const usage = responsesUsage(readBobUsage(chat.usage));
  return responseObject(
    randomId('resp_'),
    request.model,
    Math.floor(Date.now() / 1000),
    reason ? 'incomplete' : 'completed',
    output,
    {
      ...(reason ? { incomplete_details: { reason } } : {}),
      ...(usage ? { usage } : {}),
    },
  );
}

interface OpenText {
  readonly kind: 'text';
  readonly outputIndex: number;
  readonly itemId: string;
  text: string;
}

interface OpenTool {
  readonly kind: 'tool';
  readonly outputIndex: number;
  readonly itemId: string;
  readonly toolIndex: number;
  readonly callId: string;
  readonly name: string;
  readonly custom: boolean;
  arguments: string;
}

/**
 * Turns Bob's `chat.completion.chunk` events into Responses stream events.
 * Codex keeps the items from `response.output_item.done` and ends the turn on
 * `response.completed`, which waits for Bob's usage chunk and `[DONE]`.
 */
export class ResponsesStreamTranslator {
  private started = false;
  private settled = false;
  private sequence = 0;
  private finishReason: string | undefined;
  private usage: BobUsage | undefined;
  private open: OpenText | OpenTool | undefined;
  private readonly closedTools = new Set<number>();
  private highestToolIndex = -1;
  private readonly output: JsonRecord[] = [];
  private readonly responseId = randomId('resp_');
  private readonly createdAt = Math.floor(Date.now() / 1000);

  constructor(
    private readonly request: TranslatedResponsesRequest,
    private readonly redact: readonly string[] = [],
  ) {}

  get done(): boolean {
    return this.settled;
  }

  push(data: string): Uint8Array[] {
    if (this.settled) return [];
    if (data.trim() === '[DONE]') return this.finish();
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      return this.fail('IBM Bob sent a malformed stream event.');
    }
    if (!isRecord(chunk)) return [];
    const error = recordField(chunk, 'error');
    if (error)
      return this.fail(
        cleanUpstreamMessage(
          stringField(error, 'message') ?? '',
          this.redact,
        ) || 'IBM Bob reported an error.',
      );
    const out: Uint8Array[] = [];
    const usage = readBobUsage(chunk.usage);
    if (usage) this.usage = usage;
    for (const choice of arrayField(chunk, 'choices') ?? []) {
      if (!isRecord(choice)) continue;
      const delta = recordField(choice, 'delta');
      if (delta) {
        const text = stringField(delta, 'content');
        if (text) this.textDelta(text, out);
        // Closing a freeform call can fail the response; nothing follows it.
        if (this.settled) return out;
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

  end(): Uint8Array[] {
    if (this.settled) return [];
    return this.finish();
  }

  private event(type: string, payload: JsonRecord): Uint8Array {
    return encodeSseEvent(type, {
      type,
      sequence_number: this.sequence++,
      ...payload,
    });
  }

  private start(out: Uint8Array[]): void {
    if (this.started) return;
    this.started = true;
    out.push(
      this.event('response.created', {
        response: responseObject(
          this.responseId,
          this.request.model,
          this.createdAt,
          'in_progress',
          [],
          {},
        ),
      }),
    );
  }

  private textDelta(text: string, out: Uint8Array[]): void {
    this.start(out);
    if (this.open?.kind !== 'text') {
      const failure = this.close(out);
      if (failure) {
        out.push(...failure);
        return;
      }
      const itemId = randomId('msg_');
      const outputIndex = this.output.length;
      this.open = { kind: 'text', outputIndex, itemId, text: '' };
      out.push(
        this.event('response.output_item.added', {
          output_index: outputIndex,
          item: {
            type: 'message',
            id: itemId,
            role: 'assistant',
            status: 'in_progress',
            content: [],
          },
        }),
        this.event('response.content_part.added', {
          item_id: itemId,
          output_index: outputIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        }),
      );
    }
    this.open.text += text;
    if (this.open.text.length > MAX_STREAM_ITEM_CHARS) {
      out.push(...this.fail('IBM Bob sent more text than this app accepts.'));
      return;
    }
    out.push(
      this.event('response.output_text.delta', {
        item_id: this.open.itemId,
        output_index: this.open.outputIndex,
        content_index: 0,
        delta: text,
      }),
    );
  }

  private toolDelta(
    call: JsonRecord,
    out: Uint8Array[],
  ): Uint8Array[] | undefined {
    const toolIndex = toolCallIndex(
      call,
      this.open?.kind === 'tool'
        ? { toolIndex: this.open.toolIndex, id: this.open.callId }
        : undefined,
      this.highestToolIndex,
    );
    const fn = recordField(call, 'function');
    const args = fn ? stringField(fn, 'arguments') : undefined;
    if (this.open?.kind !== 'tool' || this.open.toolIndex !== toolIndex) {
      if (this.closedTools.has(toolIndex))
        return this.fail('IBM Bob interleaved tool call arguments.');
      const name = fn ? stringField(fn, 'name') : undefined;
      if (!name)
        return this.fail('IBM Bob started a tool call without a name.');
      this.start(out);
      const failure = this.close(out);
      if (failure) return failure;
      const custom = this.request.customToolNames.has(name);
      const itemId = randomId(custom ? 'ctc_' : 'fc_');
      const callId = stringField(call, 'id') ?? randomId('call_');
      const outputIndex = this.output.length;
      this.highestToolIndex = Math.max(this.highestToolIndex, toolIndex);
      this.open = {
        kind: 'tool',
        outputIndex,
        itemId,
        toolIndex,
        callId,
        name,
        custom,
        arguments: '',
      };
      // A freeform call's input is known only once its JSON is complete, so
      // it is announced whole at the end rather than streamed.
      if (!custom)
        out.push(
          this.event('response.output_item.added', {
            output_index: outputIndex,
            item: {
              type: 'function_call',
              id: itemId,
              call_id: callId,
              name,
              arguments: '',
              status: 'in_progress',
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
      if (!this.open.custom)
        out.push(
          this.event('response.function_call_arguments.delta', {
            item_id: this.open.itemId,
            output_index: this.open.outputIndex,
            delta: args,
          }),
        );
    }
    return undefined;
  }

  /** Close the open item; a failure when a freeform call's input is malformed. */
  private close(out: Uint8Array[]): Uint8Array[] | undefined {
    const open = this.open;
    if (!open) return undefined;
    this.open = undefined;
    if (open.kind === 'text') {
      const item = {
        type: 'message',
        id: open.itemId,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: open.text, annotations: [] }],
      };
      this.output.push(item);
      out.push(
        this.event('response.output_text.done', {
          item_id: open.itemId,
          output_index: open.outputIndex,
          content_index: 0,
          text: open.text,
        }),
        this.event('response.content_part.done', {
          item_id: open.itemId,
          output_index: open.outputIndex,
          content_index: 0,
          part: { type: 'output_text', text: open.text, annotations: [] },
        }),
        this.event('response.output_item.done', {
          output_index: open.outputIndex,
          item,
        }),
      );
      return undefined;
    }
    this.closedTools.add(open.toolIndex);
    if (open.custom) {
      const input = parseToolArguments(open.arguments)?.[CUSTOM_TOOL_ARGUMENT];
      if (typeof input !== 'string')
        return this.fail('IBM Bob returned malformed tool arguments.');
      const item = {
        type: 'custom_tool_call',
        id: open.itemId,
        call_id: open.callId,
        name: open.name,
        input,
        status: 'completed',
      };
      this.output.push(item);
      out.push(
        this.event('response.output_item.added', {
          output_index: open.outputIndex,
          item: { ...item, status: 'in_progress' },
        }),
        this.event('response.output_item.done', {
          output_index: open.outputIndex,
          item,
        }),
      );
      return undefined;
    }
    const args = open.arguments || '{}';
    const item = {
      type: 'function_call',
      id: open.itemId,
      call_id: open.callId,
      name: open.name,
      arguments: args,
      status: 'completed',
    };
    this.output.push(item);
    out.push(
      this.event('response.function_call_arguments.done', {
        item_id: open.itemId,
        output_index: open.outputIndex,
        arguments: args,
      }),
      this.event('response.output_item.done', {
        output_index: open.outputIndex,
        item,
      }),
    );
    return undefined;
  }

  private finish(): Uint8Array[] {
    if (this.finishReason === undefined)
      return this.fail('IBM Bob ended the response before it finished.');
    const out: Uint8Array[] = [];
    this.start(out);
    const failure = this.close(out);
    if (failure) return [...out, ...failure];
    this.settled = true;
    const reason = incompleteReason(this.finishReason);
    const usage = responsesUsage(this.usage);
    out.push(
      this.event(reason ? 'response.incomplete' : 'response.completed', {
        response: responseObject(
          this.responseId,
          this.request.model,
          this.createdAt,
          reason ? 'incomplete' : 'completed',
          this.output,
          {
            ...(reason ? { incomplete_details: { reason } } : {}),
            ...(usage ? { usage } : {}),
          },
        ),
      }),
    );
    return out;
  }

  /** End the response with `response.failed`, once. */
  fail(message: string): Uint8Array[] {
    if (this.settled) return [];
    this.settled = true;
    const out: Uint8Array[] = [];
    this.start(out);
    out.push(
      this.event('response.failed', {
        response: responseObject(
          this.responseId,
          this.request.model,
          this.createdAt,
          'failed',
          this.output,
          { error: { code: 'server_error', message } },
        ),
      }),
    );
    return out;
  }
}
