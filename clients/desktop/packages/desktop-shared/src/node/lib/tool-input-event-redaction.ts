import { randomUUID } from 'node:crypto';
import {
  isToolResultEchoTool,
  redactToolCallInput,
  redactToolCallInputValue,
  redactToolResultEcho,
  redactToolResultText,
} from '@canopy/agent-transcript/lib/tool-call-input-redaction';

const MAX_TOOL_NAMES = 256;

const STRUCTURED_RESULT_KEYS = ['tool_use_result', 'toolUseResult'] as const;

const CODEX_INPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  command_execution: ['command'],
  mcp_tool_call: ['arguments'],
  dynamic_tool_call: ['arguments'],
  web_search: ['query', 'queries', 'action'],
  collab_agent_tool_call: ['prompt'],
  image_generation: ['revised_prompt'],
  commandExecution: ['command', 'commandActions'],
  fileChange: ['changes'],
  mcpToolCall: ['arguments'],
  dynamicToolCall: ['arguments'],
  webSearch: ['query', 'action'],
  collabAgentToolCall: ['prompt'],
  imageGeneration: ['revisedPrompt'],
  'item/commandExecution/terminalInteraction': ['stdin'],
  'item/fileChange/patchUpdated': ['changes'],
  'turn/diff/updated': ['diff'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToolUseBlock(block: unknown): block is Record<string, unknown> {
  return (
    isRecord(block) &&
    typeof block.type === 'string' &&
    block.type.endsWith('tool_use') &&
    'input' in block
  );
}

function maskInput(value: unknown): unknown {
  return typeof value === 'string'
    ? redactToolCallInput(value)
    : redactToolCallInputValue(value);
}

function maskFields(
  record: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  let next = record;
  for (const field of fields) {
    if (!(field in record)) continue;
    const masked = maskInput(record[field]);
    if (masked !== record[field]) next = { ...next, [field]: masked };
  }
  return next;
}

export function maskCodexInput(
  name: unknown,
  record: Record<string, unknown>,
): Record<string, unknown> {
  return typeof name === 'string' &&
    Object.prototype.hasOwnProperty.call(CODEX_INPUT_FIELDS, name)
    ? maskFields(record, CODEX_INPUT_FIELDS[name])
    : record;
}

function maskToolUseBlock(block: unknown): unknown {
  if (!isToolUseBlock(block)) return block;
  let next = maskFields(block, ['input']);
  if (isRecord(block.display)) {
    const display = maskFields(block.display, ['input']);
    if (display !== block.display) next = { ...next, display };
  }
  return next;
}

function maskBlocks(blocks: readonly unknown[]): readonly unknown[] {
  let changed = false;
  const next = blocks.map((block) => {
    const masked = maskToolUseBlock(block);
    if (masked !== block) changed = true;
    return masked;
  });
  return changed ? next : blocks;
}

interface HeldInput {
  text: string;
  template?: Record<string, unknown>;
}

function parentOf(data: Record<string, unknown>): string {
  return typeof data.parent_tool_use_id === 'string'
    ? data.parent_tool_use_id
    : '';
}

export class ToolInputEventRedactor {
  private readonly held = new Map<string, HeldInput>();

  private readonly toolNames = new Map<string, string>();

  apply(data: unknown): unknown[] {
    if (!isRecord(data)) return [data];
    switch (data.type) {
      case 'stream_event':
        return isRecord(data.event)
          ? this.applyClaudeStream(data, data.event)
          : [data];
      case 'assistant':
        this.rememberToolNames(data.message);
        return [...this.closeMessage(data), applyClaudeMessage(data)];
      case 'user':
        return [...this.closeMessage(data), this.applyToolResults(data)];
      case 'canopy_assistant_patch':
        return [applyAssistantPatch(data)];
      case 'codex':
        return [applyCodexItem(data)];
      case 'result':
        return [
          ...(data.canopy_session_continues === true
            ? []
            : this.close(parentMatch(''))),
          applyResult(data),
        ];
      default:
        return [data];
    }
  }

  drop(): void {
    this.held.clear();
  }

  private rememberToolNames(message: unknown): void {
    if (!isRecord(message) || !Array.isArray(message.content)) return;
    for (const block of message.content) this.rememberToolName(block);
  }

  private rememberToolName(block: unknown): void {
    if (
      !isToolUseBlock(block) ||
      typeof block.id !== 'string' ||
      typeof block.name !== 'string' ||
      !isToolResultEchoTool(block.name)
    )
      return;
    this.toolNames.delete(block.id);
    this.toolNames.set(block.id, block.name);
    for (const id of this.toolNames.keys()) {
      if (this.toolNames.size <= MAX_TOOL_NAMES) break;
      this.toolNames.delete(id);
    }
  }

  private applyToolResults(
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    const message = data.message;
    if (!isRecord(message) || !Array.isArray(message.content)) return data;
    const names: string[] = [];
    let changed = false;
    const content = message.content.map((block: unknown): unknown => {
      if (
        !isRecord(block) ||
        block.type !== 'tool_result' ||
        typeof block.tool_use_id !== 'string'
      )
        return block;
      const name = this.toolNames.get(block.tool_use_id);
      this.toolNames.delete(block.tool_use_id);
      if (name === undefined) return block;
      names.push(name);
      const text = redactToolResultText(name, block.content);
      if (text === block.content) return block;
      changed = true;
      return { ...block, content: text };
    });
    let next = changed ? { ...data, message: { ...message, content } } : data;
    for (const key of STRUCTURED_RESULT_KEYS) {
      if (!(key in data)) continue;
      const result = redactToolResultEcho(names, data[key]);
      if (result !== data[key]) next = { ...next, [key]: result };
    }
    return next;
  }

  private closeMessage(data: Record<string, unknown>): unknown[] {
    return 'parent_tool_use_id' in data
      ? this.close(parentMatch(parentOf(data)))
      : [];
  }

  private close(match: (key: string) => boolean): unknown[] {
    const released: unknown[] = [];
    for (const [key, open] of Array.from(this.held.entries())) {
      if (!match(key)) continue;
      this.held.delete(key);
      if (isCompleteJson(open.text)) {
        const release = releaseOf(open);
        if (release) released.push(release);
      }
    }
    return released;
  }

  private applyClaudeStream(
    data: Record<string, unknown>,
    event: Record<string, unknown>,
  ): unknown[] {
    const parent = parentOf(data);
    const key = `${parent}\0${String(event.index)}`;
    if (event.type === 'message_start' || event.type === 'message_stop')
      return [...this.close(parentMatch(parent)), data];
    if (event.type === 'content_block_start') {
      const closed = this.close((open) => open === key);
      if (!isToolUseBlock(event.content_block)) return [...closed, data];
      this.rememberToolName(event.content_block);
      this.held.set(key, { text: '' });
      const block = maskToolUseBlock(event.content_block);
      return [
        ...closed,
        block === event.content_block
          ? data
          : { ...data, event: { ...event, content_block: block } },
      ];
    }
    const delta = event.delta;
    if (
      event.type === 'content_block_delta' &&
      isRecord(delta) &&
      delta.type === 'input_json_delta' &&
      typeof delta.partial_json === 'string'
    ) {
      const out = {
        ...data,
        event: { ...event, delta: { ...delta, partial_json: '' } },
      };
      const open = this.held.get(key);
      if (open) {
        open.text += delta.partial_json;
        open.template = out;
      }
      return [out];
    }
    if (event.type === 'content_block_stop') {
      const open = this.held.get(key);
      this.held.delete(key);
      const release = open ? releaseOf(open) : undefined;
      return release ? [release, data] : [data];
    }
    return [data];
  }
}

function parentMatch(parent: string): (key: string) => boolean {
  return (key) => key.startsWith(`${parent}\0`);
}

function isCompleteJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function releaseOf(open: HeldInput): Record<string, unknown> | undefined {
  const envelope = open.template;
  if (!envelope || !isRecord(envelope.event)) return undefined;
  const envelopeEvent = envelope.event;
  const envelopeDelta = isRecord(envelopeEvent.delta)
    ? envelopeEvent.delta
    : {};
  return {
    ...envelope,
    ...(typeof envelope.uuid === 'string' ? { uuid: randomUUID() } : {}),
    event: {
      ...envelopeEvent,
      delta: {
        ...envelopeDelta,
        partial_json: redactToolCallInput(open.text),
      },
    },
  };
}

function applyClaudeMessage(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const message = data.message;
  if (!isRecord(message) || !Array.isArray(message.content)) return data;
  const content = maskBlocks(message.content);
  return content === message.content
    ? data
    : { ...data, message: { ...message, content } };
}

function applyAssistantPatch(
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(data.patches)) return data;
  let changed = false;
  const patches = data.patches.map((patch: unknown) => {
    if (!isRecord(patch)) return patch;
    const block = maskToolUseBlock(patch.block);
    if (block === patch.block) return patch;
    changed = true;
    return { ...patch, block };
  });
  return changed ? { ...data, patches } : data;
}

function applyCodexItem(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const event = data.event;
  if (!isRecord(event) || !isRecord(event.item)) return data;
  const item = event.item;
  const masked = maskCodexInput(item.type, item);
  return masked === item
    ? data
    : { ...data, event: { ...event, item: masked } };
}

function applyResult(data: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(data.permission_denials)) return data;
  let changed = false;
  const denials = data.permission_denials.map((denial: unknown) => {
    if (!isRecord(denial)) return denial;
    const masked = maskFields(denial, ['tool_input']);
    if (masked !== denial) changed = true;
    return masked;
  });
  return changed ? { ...data, permission_denials: denials } : data;
}
