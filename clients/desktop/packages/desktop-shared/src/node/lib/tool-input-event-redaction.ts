import { randomUUID } from 'node:crypto';
import {
  isToolResultEchoTool,
  redactToolCallInput,
  redactToolCallInputValue,
  redactToolResultEcho,
  redactToolResultText,
} from '@canopy/agent-transcript/lib/tool-call-input-redaction';

/*
 * Credential masking for the tool-call inputs a raw provider event carries
 * (CAN-9880). The session event router passes every provider event through
 * one instance per session, before any route stores, logs or forwards it, so
 * the `chat:event` push to every window and its Remote Control mirror carry
 * the input as `redactToolCallInput` masks it: the CAN-9834 rule the
 * transcript, `chat:state-changed` and the renderer views already apply,
 * which yields the same bytes again on an input masked here.
 *
 * Claude streams a tool input as `input_json_delta` pieces, so a credential
 * can be cut across events. Each piece goes on with its text held back, and
 * the block's whole text is released once, masked, as one delta at the
 * first event that closes the block: its `content_block_stop`, or a whole
 * `assistant` / `user` message, `message_start` / `message_stop` on its
 * stream, or, for the root conversation, the turn's `result` (the backstop's
 * closing points, plus a new message or block). The recorded Claude order is deltas, then the `assistant`
 * message, then the stop, so the release normally comes just before the
 * `assistant` message. At any closing point but the stop, the text is
 * released only when it is complete JSON: a truncated input could end in
 * the head of a credential that would not be recognised. A block that is
 * not, or had an event withheld before it got here, is dropped, never
 * released; the provider's whole `assistant` message, when it comes, still
 * carries the input, masked. Nothing renders these deltas, so no view
 * changes.
 *
 * A Claude `user` event's result can repeat its call's input (CAN-9902):
 * the structured `tool_use_result` (Write content, Edit strings, a plan) and
 * ExitPlanMode's result text. Those fields, named per tool by
 * `tool-call-input-redaction`, are masked with the input's rule; the tool
 * name comes from the call's `tool_use` block this instance saw, and a result
 * whose call it never saw passes unchanged.
 *
 * The audit transcript passes each record through an instance of its own
 * (CAN-9904): helper, pipeline and terminal events never reach the router.
 *
 * It is a heuristic, as `redactToolCallInput` is: a credential its
 * vocabulary does not recognise passes through. The model has already seen
 * the input.
 */

/** Calls whose names are kept for their results, at most. */
const MAX_TOOL_NAMES = 256;

/**
 * Where an event keeps its structured result: the SDK's key, and the one in
 * the CLI's own session log, whose events reach audit records (CAN-9904).
 */
const STRUCTURED_RESULT_KEYS = ['tool_use_result', 'toolUseResult'] as const;

/**
 * Codex item types and the fields that hold their tool-call input, under the
 * neutral name a chat's events carry and under the app-server's own, which
 * audit records of helpers and pipeline steps keep (CAN-9972). A neutral
 * `file_change` is not listed: it holds the paths views open files by, and
 * none of the patch.
 *
 * The last rows are app-server notifications that carry input but no item,
 * by method, which a helper's audit records keep (CAN-9978).
 */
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

/**
 * `value` masked as a tool-call input: a string as itself, anything else as
 * its JSON, parsed back only when something was masked. Returns `value`
 * itself when nothing was.
 */
function maskInput(value: unknown): unknown {
  return typeof value === 'string'
    ? redactToolCallInput(value)
    : redactToolCallInputValue(value);
}

/** `record` with each of `fields` masked; `record` itself when none changed. */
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

/**
 * `record`, a Codex item or the params of a notification without one, with
 * the input fields listed under `name` (the item's type or the notification's
 * method) masked; `record` itself when none was. Each is masked alone: typed
 * text split over two notifications is not joined, so a credential cut
 * between them is not recognised.
 */
export function maskCodexInput(
  name: unknown,
  record: Record<string, unknown>,
): Record<string, unknown> {
  return typeof name === 'string' &&
    Object.prototype.hasOwnProperty.call(CODEX_INPUT_FIELDS, name)
    ? maskFields(record, CODEX_INPUT_FIELDS[name])
    : record;
}

/** `block` with its input masked; `block` itself when nothing was. */
function maskToolUseBlock(block: unknown): unknown {
  if (!isToolUseBlock(block)) return block;
  let next = maskFields(block, ['input']);
  if (isRecord(block.display)) {
    const display = maskFields(block.display, ['input']);
    if (display !== block.display) next = { ...next, display };
  }
  return next;
}

/** `blocks` with each tool-use input masked; `blocks` when none changed. */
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
  /** The block's streamed input text so far, never forwarded raw. */
  text: string;
  /** The block's last delta event, the envelope its release is sent in. */
  template?: Record<string, unknown>;
}

function parentOf(data: Record<string, unknown>): string {
  return typeof data.parent_tool_use_id === 'string'
    ? data.parent_tool_use_id
    : '';
}

export class ToolInputEventRedactor {
  /**
   * Open streamed tool-use blocks, keyed by parent tool call and index. Only
   * a tool-use `content_block_start` seen here opens one, and closing a block
   * removes it, so it is released at most once, and text after a drop or a
   * gap is never collected: its deltas go on blank and its stop releases
   * nothing, since the rest of a cut credential would not be recognised.
   */
  private readonly held = new Map<string, HeldInput>();

  /**
   * The names of calls whose results can echo their input, by call id, kept
   * until a result for the call arrives (oldest dropped past
   * {@link MAX_TOOL_NAMES}). A gap does not clear them: a name is no text.
   */
  private readonly toolNames = new Map<string, string>();

  /**
   * The events to deliver in place of `data`: its masked copy (`data`
   * itself when nothing was masked), preceded by the whole input, as one
   * masked delta, of each streamed tool-use block `data` closes.
   */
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
        // The turn is over: the root conversation's open blocks close. A
        // background child streams on to its own message's end, and a
        // result the session goes on after ends no stream, as the backstop
        // reads both.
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

  /**
   * Drops every open block, never releasing it: for the router when an
   * event was withheld before reaching here, so a block may have a gap.
   */
  drop(): void {
    this.held.clear();
  }

  /** Keeps the name of each echoing call in an assistant message. */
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

  /**
   * A Claude `user` message with the parts of its tool results that repeat
   * an echoing call's input masked: the result text of each such call, and
   * the structured result beside the message (which names no call, so the
   * fields of every such call it answers). `data` itself when nothing was.
   */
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

  /**
   * A whole Claude message closes its conversation's open blocks, when it
   * names its conversation, as the backstop reads it.
   */
  private closeMessage(data: Record<string, unknown>): unknown[] {
    return 'parent_tool_use_id' in data
      ? this.close(parentMatch(parentOf(data)))
      : [];
  }

  /**
   * Closes every open block `match` selects, each exactly once: its masked
   * text as one delta when the text is complete JSON, nothing otherwise.
   */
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
      // The provider says the block is whole: its text goes, masked as text
      // when it does not parse, as the transcript masks it.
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

/** Whether `text` is a whole JSON value, not a truncated one. */
function isCompleteJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The block's whole text, masked, as one delta in its last delta's shape. */
function releaseOf(open: HeldInput): Record<string, unknown> | undefined {
  const envelope = open.template;
  if (!envelope || !isRecord(envelope.event)) return undefined;
  const envelopeEvent = envelope.event;
  const envelopeDelta = isRecord(envelopeEvent.delta)
    ? envelopeEvent.delta
    : {};
  return {
    ...envelope,
    // An event of its own, as the backstop's released text is.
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

/** A result's denied tool calls, with each call's input masked. */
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
