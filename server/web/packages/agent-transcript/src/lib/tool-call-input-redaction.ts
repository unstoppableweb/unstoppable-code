import {
  JSON_REDACTION_PLACEHOLDER as PLACEHOLDER,
  redactToolCallInput,
  redactToolCallInputText,
} from '@canopy/protocol/secret-redaction/json';

export { redactToolCallInput, redactToolCallInputText };

const STRUCTURED_ECHO_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['Write', ['content', 'structuredPatch', 'gitDiff']],
  ['Edit', ['oldString', 'newString', 'structuredPatch', 'gitDiff']],
  ['NotebookEdit', ['new_source', 'updated_file']],
  ['ExitPlanMode', ['plan']],
  ['Agent', ['prompt', 'description']],
  ['Task', ['prompt', 'description']],
  ['WebFetch', ['url']],
  ['WebSearch', ['query']],
  ['TodoWrite', ['oldTodos', 'newTodos']],
  ['AskUserQuestion', ['questions']],
]);

const TEXT_ECHO_TOOLS: ReadonlySet<string> = new Set([
  'ExitPlanMode',
  'Edit',
  'WebSearch',
]);

export function isToolResultTextEchoTool(toolName: string): boolean {
  return TEXT_ECHO_TOOLS.has(toolName);
}

export function redactToolResultOutput(
  toolName: string | undefined,
  output: string,
): string {
  return toolName !== undefined && TEXT_ECHO_TOOLS.has(toolName)
    ? redactToolCallInputText(output)
    : output;
}

export function isToolResultEchoTool(toolName: string): boolean {
  return STRUCTURED_ECHO_FIELDS.has(toolName) || TEXT_ECHO_TOOLS.has(toolName);
}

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

export function redactToolCallInputValue(value: unknown): unknown {
  if (typeof value === 'string') return redactToolCallInputText(value);
  if (value === null || typeof value !== 'object') return value;
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (typeof text !== 'string') return PLACEHOLDER;
  const masked = redactToolCallInput(text);
  const redacted: unknown = masked === text ? value : JSON.parse(masked);
  return redacted;
}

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
