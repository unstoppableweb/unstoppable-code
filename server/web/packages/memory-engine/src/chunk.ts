import { MEMORY_CONSTANTS } from './constants';
import type { Episode, EpisodeSourceTurn } from './types';

export interface EpisodeChunk {
  text: string;
  turnIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function eventType(value: Record<string, unknown>): string {
  const nestedMessage = isRecord(value.message) ? value.message : null;
  const nestedEvent = isRecord(value.event) ? value.event : null;
  const role = value.role ?? nestedMessage?.role;
  const type = value.type ?? value.kind ?? nestedEvent?.type;
  return typeof role === 'string'
    ? role
    : typeof type === 'string'
      ? type
      : 'event';
}

function typedAs(value: Record<string, unknown>, types: string[]): boolean {
  const type = value.type ?? value.kind;
  return typeof type === 'string' && types.includes(type.toLowerCase());
}

function toolResultTyped(value: Record<string, unknown>): boolean {
  return typedAs(value, ['tool_result', 'tool-result', 'toolresult']);
}

// Reasoning traces are the agent's speculation, not evidence — the distill
// prompt explicitly distrusts user/agent framing, and thinking blocks are the
// single largest token sink in a transcript, so they are dropped outright.
function thinkingTyped(value: unknown): boolean {
  return (
    isRecord(value) &&
    typedAs(value, ['thinking', 'redacted_thinking', 'reasoning'])
  );
}

function toolUseTyped(value: Record<string, unknown>): boolean {
  return typedAs(value, [
    'tool_use',
    'tool-use',
    'tool_call',
    'tool-call',
    'function_call',
  ]);
}

// Keep both the start and the end of an oversized tool result: exit statuses
// and error text usually live at the tail, which a head-only slice discards.
function truncateToolValue(value: string): string {
  const cap = MEMORY_CONSTANTS.TOOL_RESULT_TRUNCATE_CHARS;
  if (value.length <= cap) return value;
  const head = Math.floor(cap * 0.6);
  const tail = cap - head;
  return `${value.slice(0, head)}…[truncated]…${value.slice(-tail)}`;
}

// What a tool was asked to do carries the context for its output, but full
// inputs (whole Edit/Write payloads) do not — keep the name plus a bounded
// slice of the serialized input.
function compactToolUse(value: Record<string, unknown>): unknown {
  const name =
    typeof value.name === 'string'
      ? value.name
      : typeof value.tool === 'string'
        ? value.tool
        : 'tool';
  const inputSource = value.input ?? value.arguments ?? value.args;
  const input = inputSource === undefined ? '' : JSON.stringify(inputSource);
  const cap = MEMORY_CONSTANTS.TOOL_USE_TRUNCATE_CHARS;
  return {
    type: 'tool_use',
    name,
    input: input.length > cap ? `${input.slice(0, cap)}…[truncated]` : input,
  };
}

function serializedToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  const serialized = JSON.stringify(value);
  return typeof serialized === 'string' ? serialized : '';
}

function codexToolTyped(value: Record<string, unknown>): boolean {
  return typedAs(value, [
    'command_execution',
    'file_change',
    'mcp_tool_call',
    'web_search',
    'dynamic_tool_call',
  ]);
}

// Codex tool items arrive inside item.started/updated/completed envelopes
// rather than as Claude-style tool_use/tool_result blocks. Normalize those
// provider-specific fields into the same bounded input/result representation
// before the recursive sanitizer can retain their full payloads.
function compactCodexTool(value: Record<string, unknown>): unknown {
  const type = typeof value.type === 'string' ? value.type.toLowerCase() : '';
  const namespace =
    typeof value.namespace === 'string' && value.namespace
      ? `${value.namespace}.`
      : typeof value.server === 'string' && value.server
        ? `${value.server}.`
        : '';
  const name =
    type === 'command_execution'
      ? 'command'
      : type === 'file_change'
        ? 'file_change'
        : type === 'web_search'
          ? 'web_search'
          : `${namespace}${
              typeof value.tool === 'string' && value.tool ? value.tool : 'tool'
            }`;
  const inputSource =
    type === 'command_execution'
      ? value.command
      : type === 'file_change'
        ? value.changes
        : type === 'web_search'
          ? value.query
          : value.arguments;
  const resultSource =
    type === 'command_execution'
      ? value.aggregated_output
      : type === 'dynamic_tool_call'
        ? value.content_items
        : value.result;
  const input = serializedToolValue(inputSource);
  const inputCap = MEMORY_CONSTANTS.TOOL_USE_TRUNCATE_CHARS;
  const result = serializedToolValue(resultSource);
  const error = serializedToolValue(value.error);

  return {
    type: 'tool_use',
    name,
    input:
      input.length > inputCap
        ? `${input.slice(0, inputCap)}…[truncated]`
        : input,
    ...(result ? { result: truncateToolValue(result) } : {}),
    ...(error ? { error: truncateToolValue(error) } : {}),
    ...(typeof value.status === 'string' ? { status: value.status } : {}),
    ...(typeof value.exit_code === 'number'
      ? { exit_code: value.exit_code }
      : {}),
  };
}

function sanitize(value: unknown, insideToolResult = false): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => !thinkingTyped(item))
      .map((item) => sanitize(item, insideToolResult));
  }
  if (!isRecord(value)) return value;
  if (codexToolTyped(value)) return compactCodexTool(value);
  if (toolUseTyped(value)) return compactToolUse(value);
  const isToolResult = insideToolResult || toolResultTyped(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const resultLike = ['result', 'output', 'stdout', 'content'].includes(
        key.toLowerCase(),
      );
      if (isToolResult && resultLike && typeof item === 'string') {
        return [key, truncateToolValue(item)];
      }
      return [key, sanitize(item, isToolResult)];
    }),
  );
}

function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(textContent).filter(Boolean).join(' ');
  }
  if (!isRecord(value)) {
    if (value == null) return '';
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    return '';
  }

  const direct = ['text', 'content', 'output', 'result', 'stdout'];
  for (const key of direct) {
    if (key in value) {
      const rendered = textContent(value[key]);
      if (rendered) return rendered;
    }
  }
  if ('message' in value) {
    const rendered = textContent(value.message);
    if (rendered) return rendered;
  }
  return JSON.stringify(value);
}

function renderJsonLine(parsed: Record<string, unknown>): string {
  const sanitized = sanitize(parsed);
  return `[${eventType(parsed)}] ${textContent(sanitized)}`;
}

function renderTurnBody(turn: EpisodeSourceTurn): string[] {
  if (turn.bodyText === null) {
    return [`[summary] ${turn.summaryText ?? ''}`];
  }
  return turn.bodyText
    .split(/\r?\n/)
    .map((line) => {
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed)) return String(parsed);
        // Provider system/init events are session plumbing, not evidence.
        if (typedAs(parsed, ['system'])) return null;
        // Canopy-injected prompts (org_memory blocks, system prompt appends)
        // are Canopy plumbing, not conversation content. Uploaded turn bodies
        // re-include the org_memory record as the usefulness-judge join
        // anchor (CAN-2253); distilling that injected text as evidence would
        // let memory re-ingest its own output.
        if (typedAs(parsed, ['canopy_injected_prompt'])) return null;
        // Reasoning arrives as an array block in Claude transcripts but as a
        // whole event in Codex transcripts — either the record itself or its
        // nested `item` (item.started/updated/completed wrappers) is typed
        // reasoning. Drop the entire line in both shapes.
        if (thinkingTyped(parsed)) return null;
        if (isRecord(parsed.item) && thinkingTyped(parsed.item)) return null;
        return renderJsonLine(parsed);
      } catch {
        return line;
      }
    })
    .filter((line): line is string => line !== null);
}

// Plaintext user/assistant conversation only: text blocks, no thinking, no
// tool traffic. This is the cheap screening input for triage — per-turn
// summaries were designed for that role but no producer populates them yet
// (the desktop never sends `TelemetryTurnPayload.summary`), so triage reads a
// bounded excerpt of the real conversation instead.
function plainTextOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(plainTextOf).filter(Boolean).join(' ');
  }
  if (!isRecord(value)) return '';
  if (typedAs(value, ['text'])) {
    return typeof value.text === 'string' ? value.text : '';
  }
  return '';
}

// One JSONL event → its conversation text, covering both provider shapes:
// - the desktop's synthetic `canopy_user_prompt` (both providers) carries the
//   user's message as `original_text`;
// - Codex app-server transcripts carry assistant text as `item.completed`
//   events with a nested `agent_message`/`plan` item (started/updated deltas
//   are skipped to avoid duplicating the completed text);
// - Claude stream events carry user/assistant text blocks under
//   `message.content`.
function eventConversationText(parsed: Record<string, unknown>): string {
  if (typedAs(parsed, ['canopy_user_prompt'])) {
    const text = parsed.original_text ?? parsed.submitted_text;
    return typeof text === 'string' ? text : '';
  }
  const item = parsed.item;
  if (isRecord(item)) {
    if (
      typedAs(parsed, ['item.completed']) &&
      typedAs(item, ['agent_message', 'plan'])
    ) {
      return typeof item.text === 'string' ? item.text : '';
    }
    return '';
  }
  const role = eventType(parsed);
  if (role !== 'user' && role !== 'assistant') return '';
  const message = isRecord(parsed.message) ? parsed.message : parsed;
  return plainTextOf(message.content ?? message.text);
}

export function conversationExcerpt(
  turn: EpisodeSourceTurn,
  maxChars: number,
): string {
  if (turn.bodyText === null) {
    return (turn.summaryText ?? '').slice(0, maxChars);
  }
  const parts: string[] = [];
  let length = 0;
  for (const line of turn.bodyText.split(/\r?\n/)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const text = eventConversationText(parsed).trim();
    if (!text) continue;
    parts.push(text);
    length += text.length + 1;
    if (length >= maxChars) break;
  }
  return parts.join(' ').slice(0, maxChars);
}

// `index` is the 0-based position of the turn WITHIN its chunk. Keeping the
// visible label chunk-local and 0-based matches how ingest interprets the
// model's sourceTurnIndices (chunk.turnIds[index]), so a model that echoes the
// visible turn numbers attributes provenance to the correct source turn.
function turnHeader(turn: EpisodeSourceTurn, index: number): string {
  return `--- turn ${index} (${turn.referenceTime.toISOString()}) by ${turn.actorUserId ?? 'unknown'} ---`;
}

function turnSection(turn: EpisodeSourceTurn, index: number): string {
  return [turnHeader(turn, index), ...renderTurnBody(turn)].join('\n');
}

function splitOversizedSection(
  section: string,
  turnId: string,
  cap: number,
): EpisodeChunk[] {
  const lines = section.split('\n');
  const chunks: EpisodeChunk[] = [];
  let current = '';
  for (const line of lines) {
    let remainder = line;
    while (remainder.length > cap) {
      if (current) {
        chunks.push({ text: current, turnIds: [turnId] });
        current = '';
      }
      chunks.push({ text: remainder.slice(0, cap), turnIds: [turnId] });
      remainder = remainder.slice(cap);
    }
    const next = current ? `${current}\n${remainder}` : remainder;
    if (next.length > cap) {
      chunks.push({ text: current, turnIds: [turnId] });
      current = remainder;
    } else {
      current = next;
    }
  }
  if (current) chunks.push({ text: current, turnIds: [turnId] });
  return chunks;
}

interface PreparedTurn {
  turn: EpisodeSourceTurn;
  id: string;
}

// Turn headers are numbered 0-based per chunk (position within `items`) so the
// visible labels match ingest's chunk.turnIds[index] provenance mapping.
function renderChunk(items: PreparedTurn[]): EpisodeChunk {
  return {
    text: items.map((item, local) => turnSection(item.turn, local)).join('\n'),
    turnIds: items.map((item) => item.id),
  };
}

export function chunkEpisodeDetailed(episode: Episode): EpisodeChunk[] {
  const cap = MEMORY_CONSTANTS.DISTILL_CHUNK_MAX_CHARS;
  const prepared: PreparedTurn[] = episode.turns.map((turn) => ({
    turn,
    id: turn.transcriptTurnId,
  }));
  if (prepared.length === 0) return [];
  const all = renderChunk(prepared);
  if (all.text.length <= cap) return [all];

  const chunks: EpisodeChunk[] = [];
  let current: PreparedTurn[] = [];
  for (const item of prepared) {
    // A turn placed alone renders at local index 0.
    const soloText = turnSection(item.turn, 0);
    if (soloText.length > cap) {
      if (current.length > 0) {
        chunks.push(renderChunk(current));
        current = [];
      }
      chunks.push(...splitOversizedSection(soloText, item.id, cap));
      continue;
    }
    const proposed = [...current, item];
    if (renderChunk(proposed).text.length <= cap) {
      current = proposed;
      continue;
    }
    chunks.push(renderChunk(current));
    const overlap = current[current.length - 1];
    current =
      overlap && renderChunk([overlap, item]).text.length <= cap
        ? [overlap, item]
        : [item];
  }
  if (current.length > 0) chunks.push(renderChunk(current));
  return chunks;
}

export function chunkEpisode(episode: Episode): string[] {
  return chunkEpisodeDetailed(episode).map((chunk) => chunk.text);
}
