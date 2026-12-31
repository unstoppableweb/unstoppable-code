import {
  CREDENTIAL_HEADER_NAMES,
  findSecretSpans,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from '@canopy/protocol/secret-redaction';

/*
 * Credential masking for tool-call inputs (CAN-9834). Every site that turns a
 * provider's tool input into a transcript `tool_use.input` (or its
 * `display.input`) passes it through {@link redactToolCallInput}, so the
 * stored transcript, the `chat:state-changed` broadcast, the renderer's live
 * reduction of `chat:event` and the Remote Control projection all carry the
 * masked form.
 *
 * It reuses the shared redactor's secret vocabulary (`findSecretSpans`, the
 * passes `redactSecrets` masks secrets with) and nothing else: e-mail, IP and
 * home-path masking would break the paths tool inputs carry. It is a
 * heuristic: a credential the vocabulary does not recognise passes through.
 */

const PLACEHOLDER = '<redacted>';

/**
 * A property name whose value is a secret: one the key/value passes treat as
 * naming a secret (matched as they match it in JSON text, at the end of the
 * name), or a credential header's.
 */
const SECRET_KEY = new RegExp(
  `(?:${SECRET_ASSIGNMENT_KEYS_SOURCE})$|^(?:${CREDENTIAL_HEADER_NAMES.join('|')})$`,
  'i',
);

/**
 * Text with every recognised secret span replaced by the placeholder: how
 * each string of a tool-call input is masked. A host comparing a raw value
 * (an approval's command, a question's text) with one read from a stored
 * input compares this form of both; it is idempotent.
 */
export function redactToolCallInputText(text: string): string {
  const spans = findSecretSpans(text);
  if (spans.length === 0) return text;
  let result = '';
  let cursor = 0;
  for (const { start, end } of spans) {
    result += text.slice(cursor, start) + PLACEHOLDER;
    cursor = end;
  }
  return result + text.slice(cursor);
}

function isPlaceholderOnly(value: string): boolean {
  return /^(?:<[A-Za-z_-]+>)+$/.test(value);
}

/**
 * Whether a value under a secret-named property is replaced whole: a
 * non-empty string that is not already a placeholder, a number, or a
 * non-empty array or object (CAN-9886), whose leaves the text patterns may
 * not recognise. Empty containers, booleans and null are kept.
 */
function isSecretValue(value: unknown): boolean {
  if (typeof value === 'string')
    return value.length > 0 && !isPlaceholderOnly(value);
  if (typeof value === 'number') return true;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object' && value !== null)
    return Object.keys(value).length > 0;
  return false;
}

/** One JSON value, redacted; returns the same value when nothing changed. */
function redactJson(value: unknown, key: string | undefined): unknown {
  if (key !== undefined && SECRET_KEY.test(key) && isSecretValue(value))
    return PLACEHOLDER;
  if (typeof value === 'string') return redactToolCallInputText(value);
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item: unknown) => {
      const next = redactJson(item, undefined);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  if (typeof value === 'object' && value !== null) {
    let changed = false;
    const entries = Object.entries(value).map(([name, item]) => {
      const next = redactJson(item, name);
      if (next !== item) changed = true;
      return [name, next] as const;
    });
    return changed ? Object.fromEntries(entries) : value;
  }
  return value;
}

/** `input` parsed as a JSON object or array, or `undefined`. */
function parseStructured(input: string): object | undefined {
  const first = input.trimStart()[0];
  if (first !== '{' && first !== '[') return undefined;
  try {
    const parsed: unknown = JSON.parse(input);
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A tool-call input with recognised credentials masked as `<redacted>`.
 *
 * - JSON (an object or array) is walked: each string is masked as text, and a
 *   string, number, or non-empty array or object under a secret-named
 *   property (`token`, `api_key`, `accessToken`) is replaced whole. It is
 *   re-serialized only when something changed, so it stays valid JSON for
 *   every consumer that parses it.
 * - Anything else is masked as text.
 *
 * Pure and idempotent; an input with nothing to mask is returned unchanged.
 * Never logs or returns a matched value.
 */
export function redactToolCallInput(input: string): string {
  if (input.length === 0) return input;
  const structured = parseStructured(input);
  if (structured === undefined) return redactToolCallInputText(input);
  const redacted = redactJson(structured, undefined);
  return redacted === structured ? input : JSON.stringify(redacted);
}

/*
 * Credential masking for the parts of a tool's result that repeat its input
 * (CAN-9902). CAN-9834 masks a tool-call input; a result that echoes it would
 * show the same credential again. Only the fields named here are masked, with
 * the input's own rule, so the echo reads as the masked input does. The
 * tool's own output (a command's stdout, a file as read from disk) is left
 * alone. A heuristic, as `redactToolCallInput` is: a credential its
 * vocabulary does not recognise passes through.
 */

/**
 * Per Claude tool, the fields of its structured result (`tool_use_result`)
 * that repeat its input, from the pinned SDK's output types
 * (`@anthropic-ai/claude-agent-sdk/sdk-tools`). `structuredPatch`, `gitDiff`
 * and `updated_file` hold the new text with surrounding file lines.
 */
const STRUCTURED_ECHO_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['Write', ['content', 'structuredPatch', 'gitDiff']],
  ['Edit', ['oldString', 'newString', 'structuredPatch', 'gitDiff']],
  ['NotebookEdit', ['new_source', 'updated_file']],
  ['ExitPlanMode', ['plan']],
  ['Agent', ['prompt', 'description']],
  // The Agent tool's earlier name, still recognised by the chat views.
  ['Task', ['prompt', 'description']],
  ['WebFetch', ['url']],
  ['WebSearch', ['query']],
  ['TodoWrite', ['oldTodos', 'newTodos']],
  ['AskUserQuestion', ['questions']],
]);

/**
 * Claude tools whose result text repeats their input: ExitPlanMode's plan,
 * Edit's `old_string` when it is not found, WebSearch's query. Their text
 * is masked whole, as a `tool_result` block's content or as a `tool_use_result`
 * that is a string (an error).
 */
const TEXT_ECHO_TOOLS: ReadonlySet<string> = new Set([
  'ExitPlanMode',
  'Edit',
  'WebSearch',
]);

/** Whether the result text of `toolName`, a transcript block's, can echo its input. */
export function isToolResultTextEchoTool(toolName: string): boolean {
  return TEXT_ECHO_TOOLS.has(toolName);
}

/**
 * A `tool_result` block's output text, masked when the call it answers is of
 * a tool whose result text repeats its input (CAN-9904). Every source that
 * builds a block from a raw Claude result passes its text through here; an
 * unknown call's (`undefined`) is returned unchanged, since nothing says
 * whether it is an echo or the tool's own output.
 */
export function redactToolResultOutput(
  toolName: string | undefined,
  output: string,
): string {
  return toolName !== undefined && TEXT_ECHO_TOOLS.has(toolName)
    ? redactToolCallInputText(output)
    : output;
}

/** Whether a result of `toolName` can echo its input. */
export function isToolResultEchoTool(toolName: string): boolean {
  return STRUCTURED_ECHO_FIELDS.has(toolName) || TEXT_ECHO_TOOLS.has(toolName);
}

/**
 * Diff hunks with each hunk's lines masked as one text, so a credential
 * spanning lines (a PEM private key) is recognised whole; a hunk whose lines
 * changed gets the masked text's lines.
 */
function redactPatchHunks(value: unknown): unknown {
  if (!Array.isArray(value)) return redactToolCallInputValue(value);
  let changed = false;
  const hunks = value.map((hunk: unknown): unknown => {
    if (
      typeof hunk !== 'object' ||
      hunk === null ||
      !('lines' in hunk) ||
      !Array.isArray(hunk.lines) ||
      !hunk.lines.every((line: unknown) => typeof line === 'string')
    ) {
      const masked = redactToolCallInputValue(hunk);
      if (masked !== hunk) changed = true;
      return masked;
    }
    const text = hunk.lines.join('\n');
    const masked = redactToolCallInputText(text);
    if (masked === text) return hunk;
    changed = true;
    return { ...hunk, lines: masked.split('\n') };
  });
  return changed ? hunks : value;
}

/**
 * How a field other than a plain value is masked: diff hunks as text across
 * their lines, and a notebook's JSON text (`updated_file`) as JSON, so each
 * cell line is masked unescaped, as the input's `new_source` is.
 */
const FIELD_MASKERS: ReadonlyMap<string, (value: unknown) => unknown> = new Map(
  [
    ['structuredPatch', redactPatchHunks],
    [
      'updated_file',
      (value: unknown): unknown =>
        typeof value === 'string'
          ? redactToolCallInput(value)
          : redactToolCallInputValue(value),
    ],
  ],
);

/**
 * A value masked as the same text is inside a tool input: a string as text,
 * an object or array as its JSON (each string as text, a secret-named
 * property whole), parsed back only when something changed. Returns `value`
 * itself when nothing was masked.
 */
export function redactToolCallInputValue(value: unknown): unknown {
  if (typeof value === 'string') return redactToolCallInputText(value);
  if (value === null || typeof value !== 'object') return value;
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  // Provider JSON always serializes; anything else is never sent as is.
  if (typeof text !== 'string') return PLACEHOLDER;
  const masked = redactToolCallInput(text);
  const redacted: unknown = masked === text ? value : JSON.parse(masked);
  return redacted;
}

/**
 * A structured tool result with the fields that echo the input of any of
 * `toolNames` masked; `result` itself when nothing was. A result answers one
 * call, but the event carrying it names no call, so a message answering
 * several calls has the fields of each of their tools masked.
 */
export function redactToolResultEcho(
  toolNames: readonly string[],
  result: unknown,
): unknown {
  if (typeof result === 'string')
    return toolNames.some((name) => TEXT_ECHO_TOOLS.has(name))
      ? redactToolCallInputText(result)
      : result;
  if (typeof result !== 'object' || result === null || Array.isArray(result))
    return result;
  const fields: Record<string, unknown> = { ...result };
  let changed = false;
  for (const toolName of toolNames) {
    for (const field of STRUCTURED_ECHO_FIELDS.get(toolName) ?? []) {
      if (!(field in fields)) continue;
      const mask = FIELD_MASKERS.get(field) ?? redactToolCallInputValue;
      const masked = mask(fields[field]);
      if (masked === fields[field]) continue;
      fields[field] = masked;
      changed = true;
    }
  }
  return changed ? fields : result;
}

/**
 * A `tool_result` block's content with its text masked when `toolName`'s
 * result text repeats its input: a string, or each text entry of an array.
 * `content` itself when nothing was masked.
 */
export function redactToolResultText(
  toolName: string,
  content: unknown,
): unknown {
  if (!TEXT_ECHO_TOOLS.has(toolName)) return content;
  if (typeof content === 'string') return redactToolCallInputText(content);
  if (!Array.isArray(content)) return content;
  let changed = false;
  const entries = content.map((entry: unknown): unknown => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('text' in entry) ||
      typeof entry.text !== 'string'
    )
      return entry;
    const text = redactToolCallInputText(entry.text);
    if (text === entry.text) return entry;
    changed = true;
    return { ...entry, text };
  });
  return changed ? entries : content;
}
