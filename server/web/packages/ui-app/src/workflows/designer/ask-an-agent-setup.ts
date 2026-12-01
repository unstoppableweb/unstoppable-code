import { THINKING_LEVELS, type ThinkingLevel } from '@canopy/protocol/thinking';

/**
 * A step input as YAML stores it (`PipelineScalar`): a value keeps its type
 * when another field changes (CAN-7836).
 */
export type WorkflowStepInputValue = string | number | boolean;
export type WorkflowStepInputs = Readonly<
  Record<string, WorkflowStepInputValue>
>;

/**
 * The `builtin/agent-prompt` inputs the Ask an agent layout edits
 * (CAN-7836 phase 03). Every other input stays in More inputs.
 */
export const ASK_AN_AGENT_INPUTS = [
  'prompt',
  'prompt_file',
  'model',
  'thinking_effort',
  'permission_preset',
  'structured_output_schema',
  'system_prompt',
  'plugin_collection_id',
  'max_turns',
  'persist_session',
  'setting_sources',
  'fast_mode',
] as const;
export type AskAnAgentInput = (typeof ASK_AN_AGENT_INPUTS)[number];

/** `permission_preset`, as the action parses it. */
export const ASK_AN_AGENT_TOOLS = [
  'none',
  'read_only',
  'dangerous_all',
  'plan',
] as const;
export type AskAnAgentTools = (typeof ASK_AN_AGENT_TOOLS)[number];

/** Each tools choice as Setup and the step's card name it. */
export const ASK_AN_AGENT_TOOLS_LABELS: Readonly<
  Record<AskAnAgentTools, string>
> = {
  none: 'No tools',
  read_only: 'Read only',
  dangerous_all: 'Full access',
  plan: 'Plan',
};

/**
 * The harness the step's model runs on, as the host resolves it: `unknown`
 * for an expression or a model or alias it can't resolve.
 */
export type AskAnAgentHarness = 'claude' | 'codex' | 'other' | 'unknown';

/** A JSON Schema type a response field row can show. */
export type AskAnAgentFieldType = 'string' | 'number' | 'integer' | 'boolean';
export const ASK_AN_AGENT_FIELD_TYPES: readonly AskAnAgentFieldType[] = [
  'string',
  'number',
  'integer',
  'boolean',
];

export interface AskAnAgentField {
  readonly name: string;
  readonly type: AskAnAgentFieldType;
  readonly required: boolean;
}

export type AskAnAgentResponse =
  | { readonly kind: 'text' }
  | { readonly kind: 'fields'; readonly fields: readonly AskAnAgentField[] }
  /** A schema the rows can't show, or an expression: kept as written. */
  | { readonly kind: 'schema'; readonly text: string };

/** A value a control shows, or why it can't. */
export type AskAnAgentChoice<T> =
  | { readonly kind: 'unset' }
  | { readonly kind: 'value'; readonly value: T }
  /** An expression or a value no option names: kept, edited in More inputs. */
  | { readonly kind: 'other'; readonly text: string };

/** An Ask an agent step's inputs as its Setup shows them. */
export interface AskAnAgentSetupModel {
  /** The action reads a non-blank `prompt_file` and ignores `prompt`. */
  readonly promptSource: 'inline' | 'file';
  /**
   * The file is an expression: when it resolves blank the action reads the
   * inline prompt, so that stays editable as the fallback.
   */
  readonly promptFileExpression: boolean;
  readonly prompt: string;
  readonly promptFile: string;
  readonly model: AskAnAgentChoice<string>;
  readonly thinking: AskAnAgentChoice<ThinkingLevel>;
  readonly tools: AskAnAgentChoice<AskAnAgentTools>;
  readonly response: AskAnAgentResponse;
  readonly instructions: string;
  readonly pluginCollection: string;
  readonly maxTurns: AskAnAgentChoice<string>;
  readonly persistSession: AskAnAgentChoice<boolean>;
  readonly settingSources: string;
  readonly fastMode: AskAnAgentChoice<boolean>;
}

/**
 * Whether `text` is one complete `${{ … }}` expression, which the executor
 * replaces whole; an unfinished one is left as it is and fails to parse.
 */
function isWholeWorkflowExpression(text: string): boolean {
  const trimmed = text.trim();
  const spans = templateExpressions(trimmed);
  return (
    spans.length === 1 &&
    spans[0]?.start === 0 &&
    spans[0].end === trimmed.length
  );
}

/**
 * Whether text the executor interpolates may come out blank: it's made
 * only of complete expressions and whitespace, with no fixed text.
 */
function mayResolveBlank(text: string): boolean {
  const spans = templateExpressions(text);
  return (
    spans.length > 0 && replaceExpressions(text, spans, () => '').trim() === ''
  );
}

/**
 * Whether a prompt file always resolves blank: text made only of
 * expressions that each stand for an empty quoted value or `null`, so the
 * agent would read the inline prompt instead.
 */
export function askAnAgentPromptFileResolvesBlank(text: string): boolean {
  const spans = templateExpressions(text);
  if (spans.length === 0) return text.trim() === '';
  if (replaceExpressions(text, spans, () => '').trim() !== '') return false;
  return spans.every((span) => {
    let body = text.slice(span.start + 3, span.end - 2).trim();
    // Parentheses around a constant leave it the same value.
    while (body.startsWith('(') && body.endsWith(')'))
      body = body.slice(1, -1).trim();
    return body === 'null' || /^(['"])\s*\1$/.test(body);
  });
}

/** Where a complete `${{ … }}` sits in a step input. */
interface ExpressionSpan {
  readonly start: number;
  readonly end: number;
}

/** Characters the executor's `.` doesn't match: an expression can't span them. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const WHITESPACE = /\s/;

/**
 * Finds each complete expression the executor interpolates, as its
 * pattern `/\$\{\{\s*(.*?)\s*\}\}/g` does (`interpolateExpression`):
 * whitespace beside the braces may cross lines, the expression itself
 * stays on one. One pass over the text, so an unfinished `${{` never
 * stalls the editor.
 */
function templateExpressions(text: string): readonly ExpressionSpan[] {
  const spans: ExpressionSpan[] = [];
  const isSpace = (at: number): boolean => WHITESPACE.test(text.charAt(at));
  let from = 0;
  for (;;) {
    const start = text.indexOf('${{', from);
    if (start === -1) return spans;
    let body = start + 3;
    while (body < text.length && isSpace(body)) body += 1;
    // The expression runs to the first `}}`, on one line.
    let at = body;
    while (
      at < text.length &&
      !text.startsWith('}}', at) &&
      !LINE_BREAK.test(text.charAt(at))
    )
      at += 1;
    // Neither a `}}` nor a line break is left: nothing later closes.
    if (at >= text.length) return spans;
    if (text.startsWith('}}', at)) {
      spans.push({ start, end: at + 2 });
      from = at + 2;
      continue;
    }
    // At a line break only whitespace may come before the `}}`.
    let after = at;
    while (after < text.length && isSpace(after)) after += 1;
    if (text.startsWith('}}', after)) {
      spans.push({ start, end: after + 2 });
      from = after + 2;
      continue;
    }
    // Each `${{` before this break meets it the same way and fails, except
    // one whose own leading whitespace crosses it: the scan goes on there,
    // or after the break.
    let last = at - 1;
    while (last > start && isSpace(last)) last -= 1;
    from =
      last - 2 > start && text.startsWith('${{', last - 2) ? last - 2 : at + 1;
  }
}

/** The text with each complete expression replaced by `stand(index)`. */
function replaceExpressions(
  text: string,
  spans: readonly ExpressionSpan[],
  stand: (index: number) => string,
): string {
  let out = '';
  let at = 0;
  spans.forEach((span, index) => {
    out += text.slice(at, span.start) + stand(index);
    at = span.end;
  });
  return out + text.slice(at);
}

/**
 * How the panel checks schema text: `json` when it's a JSON object as
 * written, or once each expression stands for a value; `run` when its
 * expressions supply something else (members, entries, fragments), which
 * only the run can check once they're filled in; `invalid` when it's
 * literal text that isn't a JSON object, or has an unfinished or
 * multiline `${{`.
 */
function schemaCheck(text: string): 'json' | 'run' | 'invalid' {
  const trimmed = text.trim();
  if (isWholeWorkflowExpression(trimmed)) return 'json';
  const spans = templateExpressions(trimmed);
  const asValues = replaceExpressions(trimmed, spans, () => 'null');
  if (isJsonObjectText(asValues)) return 'json';
  if (spans.length === 0 || asValues.includes('${{')) return 'invalid';
  return 'run';
}

/** Whether the run, not the panel, checks this schema once it's filled in. */
export function askAnAgentSchemaCheckedAtRun(text: string): boolean {
  return schemaCheck(text) === 'run';
}

/** Whether schema text is one the runner may parse once interpolated. */
function isUsableSchemaText(text: string): boolean {
  return schemaCheck(text) !== 'invalid';
}

/** Whether `text` parses as a JSON object, as the runner reads a schema. */
function isJsonObjectText(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  );
}

/** Whether `value` is evaluated when the step runs. */
export function isWorkflowInputExpression(
  value: WorkflowStepInputValue | undefined,
): boolean {
  return typeof value === 'string' && value.includes('${{');
}

function text(value: WorkflowStepInputValue | undefined): string {
  return value === undefined ? '' : String(value);
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return THINKING_LEVELS.some((level) => level === value);
}

function isTools(value: string): value is AskAnAgentTools {
  return ASK_AN_AGENT_TOOLS.some((tools) => tools === value);
}

function isFieldType(value: unknown): value is AskAnAgentFieldType {
  return ASK_AN_AGENT_FIELD_TYPES.some((type) => type === value);
}

/** What a step's `model` is to the layout. */
function readModel(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentChoice<string> {
  if (value === undefined) return { kind: 'unset' };
  if (typeof value !== 'string' || isWorkflowInputExpression(value))
    return { kind: 'other', text: String(value) };
  return { kind: 'value', value };
}

function readThinking(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentChoice<ThinkingLevel> {
  if (value === undefined) return { kind: 'unset' };
  return typeof value === 'string' && isThinkingLevel(value)
    ? { kind: 'value', value }
    : { kind: 'other', text: String(value) };
}

function readTools(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentChoice<AskAnAgentTools> {
  if (value === undefined) return { kind: 'unset' };
  // Read as the runner reads it, trimmed; the stored spelling stays until
  // another preset is chosen.
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return isTools(trimmed)
    ? { kind: 'value', value: trimmed }
    : { kind: 'other', text: String(value) };
}

function readMaxTurns(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentChoice<string> {
  if (value === undefined) return { kind: 'unset' };
  // A number the field writes back as the same number.
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? { kind: 'value', value: String(value) }
    : { kind: 'other', text: String(value) };
}

function readBoolean(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentChoice<boolean> {
  if (value === undefined) return { kind: 'unset' };
  return typeof value === 'boolean'
    ? { kind: 'value', value }
    : { kind: 'other', text: String(value) };
}

/**
 * The schema text field rows write: an object of typed properties, closed
 * to others, with the required ones listed. Rows show a schema only when it
 * is exactly this text, so an untouched schema is never rewritten.
 */
export function writeAskAnAgentFields(
  fields: readonly AskAnAgentField[],
): string {
  const properties: Record<string, { readonly type: AskAnAgentFieldType }> =
    Object.fromEntries(
      fields.map((field) => [field.name, { type: field.type }]),
    );
  const requiredNames = new Set(
    fields.filter((field) => field.required).map((field) => field.name),
  );
  // In the properties' own key order (number-like keys sort first), so the
  // reader rebuilds the same text.
  const required = Object.keys(properties).filter((name) =>
    requiredNames.has(name),
  );
  return JSON.stringify({
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  });
}

/** The most response fields the rows show; a larger schema stays text. */
export const ASK_AN_AGENT_MAX_FIELDS = 200;

/** The rows a schema shows as, or null when they can't show it as written. */
export function readAskAnAgentFields(
  schema: string,
): readonly AskAnAgentField[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(schema);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return null;
  const properties: unknown = Reflect.get(parsed, 'properties');
  if (
    typeof properties !== 'object' ||
    properties === null ||
    Array.isArray(properties)
  )
    return null;
  const requiredValue: unknown = Reflect.get(parsed, 'required');
  const required = new Set<unknown>(
    Array.isArray(requiredValue) ? requiredValue : [],
  );
  const entries = Object.entries(properties);
  // Rows are for schemas a person edits by hand; a larger one stays text.
  if (entries.length > ASK_AN_AGENT_MAX_FIELDS) return null;
  const fields: AskAnAgentField[] = [];
  for (const [name, property] of entries) {
    const type: unknown =
      typeof property === 'object' && property !== null
        ? Reflect.get(property, 'type')
        : undefined;
    if (!isFieldType(type)) return null;
    fields.push({ name, type, required: required.has(name) });
  }
  // Rows show it only when writing them gives back the same text.
  return writeAskAnAgentFields(fields) === schema ? fields : null;
}

function readResponse(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentResponse {
  // A blank schema is no schema, as the runner reads it.
  if (value === undefined || String(value).trim() === '')
    return { kind: 'text' };
  const schema = String(value);
  if (typeof value !== 'string' || isWorkflowInputExpression(value))
    return { kind: 'schema', text: schema };
  const fields = readAskAnAgentFields(value);
  return fields === null
    ? { kind: 'schema', text: schema }
    : { kind: 'fields', fields };
}

/** Whether the action reads its prompt from `prompt_file`. */
function readsPromptFile(inputs: WorkflowStepInputs): boolean {
  const file = inputs.prompt_file;
  // A non-blank file wins, as the action resolves it.
  return file !== undefined && String(file).trim().length > 0;
}

/** An Ask an agent step's inputs as its Setup shows them. */
export function readAskAnAgentSetup(
  inputs: WorkflowStepInputs,
): AskAnAgentSetupModel {
  return {
    promptSource: readsPromptFile(inputs) ? 'file' : 'inline',
    // Only a file that's one whole expression can resolve blank, so only
    // then is the inline prompt read instead: a path with fixed text around
    // an expression always names a file.
    promptFileExpression:
      readsPromptFile(inputs) &&
      typeof inputs.prompt_file === 'string' &&
      mayResolveBlank(inputs.prompt_file),
    prompt: text(inputs.prompt),
    promptFile: text(inputs.prompt_file),
    model: readModel(inputs.model),
    thinking: readThinking(inputs.thinking_effort),
    tools: readTools(inputs.permission_preset),
    response: readResponse(inputs.structured_output_schema),
    instructions: text(inputs.system_prompt),
    pluginCollection: text(inputs.plugin_collection_id),
    maxTurns: readMaxTurns(inputs.max_turns),
    persistSession: readBoolean(inputs.persist_session),
    settingSources: text(inputs.setting_sources),
    fastMode: readBoolean(inputs.fast_mode),
  };
}

/**
 * The inputs the layout edits for this step. An input whose value no
 * control can show (an expression, or a value no option names) stays in
 * More inputs, so nothing becomes uneditable.
 */
export function askAnAgentEditedInputs(
  inputs: WorkflowStepInputs,
): ReadonlySet<AskAnAgentInput> {
  const model = readAskAnAgentSetup(inputs);
  const edited = new Set<AskAnAgentInput>(ASK_AN_AGENT_INPUTS);
  const stringOnly: readonly AskAnAgentInput[] = [
    'prompt',
    'prompt_file',
    'system_prompt',
    'plugin_collection_id',
    'setting_sources',
  ];
  for (const key of stringOnly) {
    const value = inputs[key];
    // An inline prompt a prompt file overrides stays with the Prompt
    // control, read-only, whatever its type: the agent doesn't read it.
    if (
      key === 'prompt' &&
      model.promptSource === 'file' &&
      !model.promptFileExpression
    )
      continue;
    if (value !== undefined && typeof value !== 'string') edited.delete(key);
  }
  if (model.model.kind === 'other') edited.delete('model');
  if (model.thinking.kind === 'other') edited.delete('thinking_effort');
  if (model.tools.kind === 'other') edited.delete('permission_preset');
  if (model.maxTurns.kind === 'other') edited.delete('max_turns');
  if (model.persistSession.kind === 'other') edited.delete('persist_session');
  if (model.fastMode.kind === 'other') edited.delete('fast_mode');
  // A schema that isn't text stays in More inputs; one the rows can't show
  // is still edited as text here.
  const schema = inputs.structured_output_schema;
  if (schema !== undefined && typeof schema !== 'string')
    edited.delete('structured_output_schema');
  return edited;
}

/**
 * `setup` with the controls for `kept` inputs shown as kept: inputs More
 * inputs held when the panel opened stay there while they're edited, so a
 * value typed there never moves into a control mid-edit.
 */
export function keepInMoreInputs(
  setup: AskAnAgentSetupModel,
  inputs: WorkflowStepInputs,
  kept: ReadonlySet<string>,
): AskAnAgentSetupModel {
  const keep = <T>(
    key: AskAnAgentInput,
    choice: AskAnAgentChoice<T>,
  ): AskAnAgentChoice<T> => {
    const value = inputs[key];
    return kept.has(key) && value !== undefined
      ? { kind: 'other', text: String(value) }
      : choice;
  };
  return {
    ...setup,
    model: keep('model', setup.model),
    thinking: keep('thinking_effort', setup.thinking),
    tools: keep('permission_preset', setup.tools),
    maxTurns: keep('max_turns', setup.maxTurns),
    persistSession: keep('persist_session', setup.persistSession),
    fastMode: keep('fast_mode', setup.fastMode),
  };
}

/**
 * `inputs` with `key` set to `value`, or removed when `value` is undefined.
 * A key keeps its place, so the YAML only changes where the value did.
 */
export function setWorkflowStepInput(
  inputs: WorkflowStepInputs,
  key: string,
  value: WorkflowStepInputValue | undefined,
): Record<string, WorkflowStepInputValue> {
  // Built from entries, so an own `__proto__` input stays an own input.
  const entries: [string, WorkflowStepInputValue][] = [];
  let placed = false;
  for (const [current, existing] of Object.entries(inputs)) {
    if (current !== key) {
      entries.push([current, existing]);
      continue;
    }
    placed = true;
    if (value !== undefined) entries.push([current, value]);
  }
  if (!placed && value !== undefined) entries.push([key, value]);
  return Object.fromEntries(entries);
}

/**
 * Whether two input maps hold the same values, typed alike, in the same
 * order, so writing one in place of the other changes no YAML.
 */
export function sameWorkflowStepInputs(
  a: WorkflowStepInputs,
  b: WorkflowStepInputs,
): boolean {
  const left = Object.entries(a);
  const right = Object.entries(b);
  return (
    left.length === right.length &&
    left.every(([key, value], index) => {
      const other = right[index];
      return other !== undefined && other[0] === key && other[1] === value;
    })
  );
}

/**
 * The step's inputs with the ones More inputs shows replaced by `shown`:
 * the layout's inputs stay where they are, an edited one keeps its place,
 * and a new one goes last. Null when `shown` names an input the layout
 * edits: a rename or new key onto it would hide or drop a value, so it is
 * refused with the draft unchanged.
 */
export function mergeMoreInputs(
  inputs: WorkflowStepInputs,
  edited: ReadonlySet<string>,
  shown: WorkflowStepInputs,
): Record<string, WorkflowStepInputValue> | null {
  if (Object.keys(shown).some((key) => edited.has(key))) return null;
  // Built from entries, so an own `__proto__` input stays an own input.
  const entries: [string, WorkflowStepInputValue][] = [];
  const placed = new Set<string>();
  for (const [key, value] of Object.entries(inputs)) {
    if (edited.has(key)) entries.push([key, value]);
    else if (Object.prototype.hasOwnProperty.call(shown, key))
      entries.push([key, shown[key] ?? value]);
    else continue;
    placed.add(key);
  }
  for (const [key, value] of Object.entries(shown))
    if (!placed.has(key)) entries.push([key, value]);
  return Object.fromEntries(entries);
}

/**
 * The inputs the layout still edits after one of its own controls wrote
 * `next`: an input that now holds a value no control can show (a model
 * expression typed as an ID) moves to More inputs, so it stays editable.
 * Inputs More inputs held stay there.
 */
export function narrowEditedInputs<T extends string>(
  edited: ReadonlySet<T>,
  next: WorkflowStepInputs,
): ReadonlySet<T> {
  const now = new Set<string>(askAnAgentEditedInputs(next));
  const narrowed = new Set([...edited].filter((key) => now.has(key)));
  return narrowed.size === edited.size ? edited : narrowed;
}

/** The inputs More inputs shows: every one the layout doesn't edit. */
export function moreInputsOf(
  inputs: WorkflowStepInputs,
  edited: ReadonlySet<string>,
): Record<string, WorkflowStepInputValue> {
  return Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !edited.has(key)),
  );
}

/** An edit's result: the new inputs, or why it was refused. */
export type AskAnAgentEdit =
  | {
      readonly ok: true;
      readonly inputs: Record<string, WorkflowStepInputValue>;
    }
  | { readonly ok: false; readonly reason: string };

function applied(
  inputs: Record<string, WorkflowStepInputValue>,
): AskAnAgentEdit {
  return { ok: true, inputs };
}

/**
 * The step's `permission_preset` as the runner reads it: trimmed. An
 * expression stays as written.
 */
function presetOf(inputs: WorkflowStepInputs): string | undefined {
  const preset = inputs.permission_preset;
  return preset === undefined ? undefined : String(preset).trim();
}

/**
 * Every value the runner may read as `key`: the key itself and any other
 * input spelled so it reaches the runner under the same name.
 */
function runnerValues(
  inputs: WorkflowStepInputs,
  key: AskAnAgentInput,
): readonly WorkflowStepInputValue[] {
  const name = runnerInputName(key);
  return Object.entries(inputs)
    .filter(([other]) => runnerInputName(other) === name)
    .map(([, value]) => value);
}

/**
 * Whether the step sets a response schema, which Plan can't go with, under
 * any spelling the runner reads.
 */
function hasSchema(inputs: WorkflowStepInputs): boolean {
  return runnerValues(inputs, 'structured_output_schema').some(
    (schema) => String(schema).trim().length > 0,
  );
}

/** The step's presets under every spelling the runner reads, trimmed. */
function presetsOf(inputs: WorkflowStepInputs): readonly string[] {
  return runnerValues(inputs, 'permission_preset').map((preset) =>
    String(preset).trim(),
  );
}

/** The surest a conflict `level` rates any of the step's presets. */
function surest(
  inputs: WorkflowStepInputs,
  level: (preset: string) => number,
): number {
  return presetsOf(inputs).reduce(
    (sure, preset) => Math.max(sure, level(preset)),
    0,
  );
}

/** Whether No tools can be chosen for a step on `harness`. */
export function askAnAgentNoToolsOffered(harness: AskAnAgentHarness): boolean {
  // Codex can't turn its own tools off, and the panel never guesses a model
  // it can't resolve (CAN-7836 phase 03).
  return harness === 'claude';
}

/**
 * Whether a step set to No tools can't run on `harness`: Codex refuses it,
 * and a model the panel can't resolve may be Codex. Other harnesses run it.
 */
export function askAnAgentNoToolsRefused(harness: AskAnAgentHarness): boolean {
  return harness === 'codex' || harness === 'unknown';
}

/**
 * What a Tools preset lets the agent do, as each harness enforces it
 * (CAN-7836 phase 03), or what an unset preset falls back to (`null`).
 * Codex runs Read only in a read-only sandbox, where commands still run; No
 * tools turns off only the agent's own tools; under Plan, Cursor and Copilot
 * can still fetch and search the web.
 */
export function askAnAgentToolsDescription(
  tools: AskAnAgentTools | null,
  harness: AskAnAgentHarness,
): string {
  const connected =
    'Connected tools, such as the Feed, keep their own approval rules.';
  switch (tools) {
    case null:
      return harness === 'claude'
        ? `Not set, so the agent’s own tools are off. ${connected}`
        : harness === 'codex'
          ? 'Not set, so the agent runs read only.'
          : 'Not set: no tools on Claude models, read only on Codex models.';
    case 'none':
      return 'Turns off the agent’s own tools: it can’t read files or run commands. Tools connected separately, such as the Feed, stay available.';
    case 'read_only':
      return harness === 'claude'
        ? `Claude’s own tools can read and search files, but can’t edit files or run commands. ${connected}`
        : harness === 'codex'
          ? 'Runs in a read-only sandbox: can read files and run commands that don’t change anything.'
          : 'Can read and search files, and can’t edit them. On Codex models, commands that don’t change anything can run.';
    case 'dangerous_all':
      return 'Can read and edit files and run commands, without asking first.';
    case 'plan':
      return harness === 'codex'
        ? `Plans only: the agent’s own tools can read files and write the plan. ${connected}`
        : harness === 'claude'
          ? `Plans only: the agent’s own tools can read files, write the plan, and fetch and search the web, under Claude’s approval rules. ${connected}`
          : `Plans only: the agent’s own tools can read files and write the plan. Most harnesses can also fetch and search the web, under their own approval rules; on Cursor and Copilot models it can without asking. ${connected}`;
  }
}

/**
 * Whether a step on `harness` can set its own fast mode: only the Codex
 * runner reads `fast_mode`. A model the panel can't resolve may be Codex.
 */
export function askAnAgentMaxTurnsSettable(
  harness: AskAnAgentHarness,
): boolean {
  // Only the Claude runner forwards `max_turns`; a model the panel can't
  // resolve may be Claude.
  return harness === 'claude' || harness === 'unknown';
}

export function askAnAgentFastModeSettable(
  harness: AskAnAgentHarness,
): boolean {
  return harness === 'codex' || harness === 'unknown';
}

/**
 * What a step with no `fast_mode` does: a Claude step follows the run's
 * fast mode setting; a Codex step runs at regular speed.
 */
export function askAnAgentFastModeDescription(
  harness: AskAnAgentHarness,
): string {
  return harness === 'claude'
    ? 'Claude steps follow the workflow run’s fast mode setting; a step can’t change it.'
    : harness === 'other'
      ? 'This model’s runner has no per-step fast mode, so a step can’t change it.'
      : harness === 'codex'
        ? 'Default runs at regular speed on Codex models, whatever the run’s setting.'
        : 'Default follows the run’s fast mode setting on Claude models, and runs at regular speed on Codex models.';
}

/** Whether `text` is a Tools preset the action takes, or an expression. */
export function isAskAnAgentPresetValue(text: string): boolean {
  return (
    ASK_AN_AGENT_TOOLS.some((tools) => tools === text.trim()) ||
    // A finished expression, not one still being typed.
    templateExpressions(text).length > 0
  );
}

/**
 * Whether a response field may be optional on this harness: Codex runs
 * structured output in strict mode, where every field is required.
 */
export function askAnAgentOptionalFieldsSettable(
  harness: AskAnAgentHarness,
): boolean {
  return harness !== 'codex';
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Adds the path of each property `schema` doesn't list as required. */
function collectOptionalProperties(
  schema: unknown,
  path: string,
  out: Set<string>,
): void {
  if (!isSchemaObject(schema)) return;
  const properties = schema.properties;
  if (isSchemaObject(properties)) {
    const required = Array.isArray(schema.required)
      ? schema.required.filter(
          (name): name is string => typeof name === 'string',
        )
      : [];
    for (const [name, child] of Object.entries(properties)) {
      const at = path === '' ? name : `${path}.${name}`;
      if (!required.includes(name)) out.add(at);
      collectOptionalProperties(child, at, out);
    }
  }
  collectOptionalProperties(schema.items, `${path}[]`, out);
}

/**
 * The paths of the step's optional response properties, read from its
 * literal schema however it's written (nested objects and arrays too). An
 * expression schema is resolved only when the step runs, so it has none.
 */
function optionalFieldNames(inputs: WorkflowStepInputs): ReadonlySet<string> {
  const text = inputs.structured_output_schema;
  const out = new Set<string>();
  if (typeof text !== 'string' || text.trim() === '') return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return out;
  }
  collectOptionalProperties(parsed, '', out);
  return out;
}

/** Whether `after` has an optional response property `before` doesn't. */
function addsOptionalProperty(
  before: WorkflowStepInputs,
  after: WorkflowStepInputs,
): boolean {
  const had = optionalFieldNames(before);
  return [...optionalFieldNames(after)].some((path) => !had.has(path));
}

/** The name an input reaches the runner by (the executor's `toEnvKey`). */
function runnerInputName(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
}

/**
 * Other inputs that reach the runner under the same name as `key`, one the
 * panel sets: the runner may read either, so the panel can't say which.
 */
export function askAnAgentInputCollisions(
  inputs: WorkflowStepInputs,
  key: AskAnAgentInput,
): readonly string[] {
  const name = runnerInputName(key);
  return Object.keys(inputs).filter(
    (other) => other !== key && runnerInputName(other) === name,
  );
}

function collisionCount(inputs: WorkflowStepInputs): number {
  return ASK_AN_AGENT_INPUTS.reduce(
    (count, key) => count + askAnAgentInputCollisions(inputs, key).length,
    0,
  );
}

/**
 * The variable a workflow or trigger input reaches a step's runner as
 * (`INPUT_` and the executor's `toEnvKey` naming), so a host can pass the
 * workflow's inputs with the environment names a step inherits.
 */
export function askAnAgentRunnerVariable(name: string): string {
  return `INPUT_${runnerInputName(name)}`;
}

/**
 * Inputs `builtin/agent-prompt` gives a default (`action.yml`), which the
 * step runner always sets, so no inherited value reaches the runner.
 */
const ASK_AN_AGENT_DEFAULTED_INPUTS: ReadonlySet<AskAnAgentInput> = new Set([
  'prompt',
  'permission_preset',
  'persist_session',
]);

/**
 * Whether `after` lets the runner read a value Setup doesn't show that
 * `before` didn't: removing an input the step set itself exposes one it
 * inherits under that name.
 */
export function askAnAgentExposesInherited(
  before: WorkflowStepInputs,
  after: WorkflowStepInputs,
  inherited: readonly string[] = [],
  harnessOf?: (model: WorkflowStepInputValue | undefined) => AskAnAgentHarness,
): boolean {
  return (
    askAnAgentCollidingInputs(after, inherited, harnessOf?.(after.model))
      .length >
    askAnAgentCollidingInputs(before, inherited, harnessOf?.(before.model))
      .length
  );
}

/**
 * Inputs that reach the runner under the name of one Setup sets, so the
 * runner may read them instead of what Setup shows: other spellings in the
 * step's inputs, and `INPUT_*` values the step inherits from the
 * workflow's, job's or step's environment (`inherited`, by name).
 */
export function askAnAgentCollidingInputs(
  inputs: WorkflowStepInputs,
  inherited: readonly string[] = [],
  /**
   * The harness the step runs on: Codex takes its inputs from the step's
   * resolved inputs, not the environment, so nothing it inherits counts.
   */
  harness?: AskAnAgentHarness,
): readonly string[] {
  if (harness === 'codex') inherited = [];
  // An input the action defaults is always set by the step runner, over
  // anything inherited: only the others can be overridden.
  const owned = new Set(
    ASK_AN_AGENT_INPUTS.filter(
      (key) => !ASK_AN_AGENT_DEFAULTED_INPUTS.has(key),
    ).map((key) => `INPUT_${runnerInputName(key)}`),
  );
  return [
    ...ASK_AN_AGENT_INPUTS.flatMap((key) =>
      askAnAgentInputCollisions(inputs, key),
    ),
    // An inherited value reaches the runner only for an input the step
    // doesn't set itself: its own value wins.
    ...inherited.filter(
      (name) =>
        owned.has(name) &&
        !Object.keys(inputs).some(
          (key) => askAnAgentRunnerVariable(key) === name,
        ),
    ),
  ];
}

/** Whether another input reaches the runner as the prompt or its file. */
export function askAnAgentPromptCollides(inputs: WorkflowStepInputs): boolean {
  return (
    askAnAgentInputCollisions(inputs, 'prompt').length > 0 ||
    askAnAgentInputCollisions(inputs, 'prompt_file').length > 0
  );
}

export const ASK_AN_AGENT_REFUSALS = {
  inheritedInput:
    'The workflow gives this step that input too, in its environment or inputs, and the step would read it once its own is gone. Remove it there first.',
  promptFileBlank:
    'That file always resolves blank, so the agent would read no prompt. Name a file, or write the prompt here.',
  promptCollision:
    'Another input reaches the agent as the prompt or its file, so the panel can’t tell which it reads. Remove or rename it in More inputs first.',
  toolsCollision:
    'Another input reaches the agent as Tools too, so the panel can’t tell which it uses. Remove or rename it in More inputs first.',
  inputCollision:
    'That name reaches the agent as an input set above. Use another name.',
  optionalFieldsCodex:
    'Codex models need every response field required. Turn Required on for each field, or choose a Claude model.',
  presetIncomplete:
    'Tools takes none, read_only, dangerous_all or plan, or an expression. The step keeps its tools until then.',
  noToolsHarness:
    'No tools runs only on Claude models. Choose another model, or other tools.',
  noToolsModel:
    'This step runs with No tools, which Codex models can’t, and the panel can’t tell which harness this model runs on. Choose other tools first.',
  planWithFields: 'Plan can’t return fields. Set the response to Text first.',
  fieldsWithPlan:
    'A Plan step can’t return fields, and tools set by an expression may be Plan. Choose other tools first, or keep a text response.',
  fieldName: 'Each field needs a name, used once.',
  schemaInvalid:
    'The schema must be a JSON object, or an expression, with each ${{ … }} on one line. The step keeps the schema it has until it is.',
  schemaBlank:
    'Write the schema, or choose Text to have no schema. The step keeps the schema it has.',
  promptBlank:
    'Write the prompt first. The step reads its file until there’s a prompt here.',
  tooManyFields:
    'Up to 200 fields can be set here. Write a larger schema as text.',
} as const;

/** Sets the step's tools, or says why it can't. */
export function setAskAnAgentTools(
  inputs: WorkflowStepInputs,
  tools: AskAnAgentTools,
  harness: AskAnAgentHarness,
): AskAnAgentEdit {
  // The preset it has, however it's spaced, stays as written.
  if (presetOf(inputs) === tools) return applied({ ...inputs });
  if (askAnAgentInputCollisions(inputs, 'permission_preset').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.toolsCollision };
  if (tools === 'none' && !askAnAgentNoToolsOffered(harness))
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.noToolsHarness };
  if (tools === 'plan' && hasSchema(inputs))
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.planWithFields };
  const next = setWorkflowStepInput(inputs, 'permission_preset', tools);
  // A Plan step with no schema sets it blank: the step runner sets each
  // input the step gives over anything inherited, so no schema from the
  // workflow, a trigger or an earlier step reaches a Plan run, and the
  // runner reads a blank schema as none.
  return applied(
    tools === 'plan' && inputs.structured_output_schema === undefined
      ? setWorkflowStepInput(next, 'structured_output_schema', '')
      : next,
  );
}

/**
 * Removes the step's tools preset, so each harness uses its own default
 * (no tools on Claude, read only on Codex).
 */
export function clearAskAnAgentTools(
  inputs: WorkflowStepInputs,
): AskAnAgentEdit {
  if (askAnAgentInputCollisions(inputs, 'permission_preset').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.toolsCollision };
  return applied(setWorkflowStepInput(inputs, 'permission_preset', undefined));
}

/**
 * Sets the step's model, or `undefined` for the default, or says why it
 * can't: a step set to No tools keeps a model that runs it.
 */
export function setAskAnAgentModel(
  inputs: WorkflowStepInputs,
  model: string | undefined,
  harness: AskAnAgentHarness,
  /** The harness of the model the step has, when the caller knows it. */
  currentHarness?: AskAnAgentHarness,
): AskAnAgentEdit {
  const value = model === undefined || model === '' ? undefined : model;
  if (value === inputs.model)
    return applied(setWorkflowStepInput(inputs, 'model', value));
  // A preset that is, or may be, No tools can't move to a model that makes
  // that surer to fail; the state the step already had stays editable.
  const after = surest(inputs, (preset) => noToolsLevel(preset, harness));
  const before =
    currentHarness === undefined
      ? 0
      : surest(inputs, (preset) => noToolsLevel(preset, currentHarness));
  if (after > 0 && after > before)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.noToolsModel };
  // Codex can't return optional fields: a move to it waits until each is
  // required.
  if (
    !askAnAgentOptionalFieldsSettable(harness) &&
    currentHarness !== harness &&
    optionalFieldNames(inputs).size > 0
  )
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.optionalFieldsCodex };
  return applied(setWorkflowStepInput(inputs, 'model', value));
}

/** Sets the response, or says why it can't. Text removes the schema. */
export function setAskAnAgentResponse(
  inputs: WorkflowStepInputs,
  response: AskAnAgentResponse,
  /** The harness the step's model runs on, when the caller knows it. */
  harness?: AskAnAgentHarness,
): AskAnAgentEdit {
  // Another input that reaches the runner as the schema is one this can't
  // show or remove: the response waits until it's resolved in More inputs.
  if (askAnAgentInputCollisions(inputs, 'structured_output_schema').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.inputCollision };
  // Text removes a schema; a blank one the step keeps is no schema, and is
  // left as it is.
  // Text sets the schema blank rather than removing it, as Plan does: the
  // step runner sets each input the step gives over anything inherited,
  // and the runner reads a blank schema as none.
  if (response.kind === 'text')
    return applied(
      hasSchema(inputs)
        ? setWorkflowStepInput(inputs, 'structured_output_schema', '')
        : { ...inputs },
    );
  // Writing back the schema the step has is no change, whatever its tools.
  if (
    response.kind === 'schema' &&
    response.text === inputs.structured_output_schema
  )
    return applied({ ...inputs });
  // Another input that reaches the runner as Tools may be Plan, and one
  // that reaches it as the schema is one Text can't remove: a response
  // waits until they're resolved in More inputs.
  if (askAnAgentInputCollisions(inputs, 'permission_preset').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.toolsCollision };
  // A preset that is Plan refuses a schema. One set by an expression may be
  // Plan when the step runs, so a new schema is refused; one the step
  // already has stays editable, since editing it changes nothing about
  // that. An expression of one quoted preset is that preset.
  if (planLevel(presetOf(inputs)) === 2)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.fieldsWithPlan };
  if (planLevel(presetOf(inputs)) === 1 && !hasSchema(inputs))
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.fieldsWithPlan };
  // Text removes a schema; a blank one typed here is refused, so clearing
  // the box to retype never drops the schema the step has.
  if (response.kind === 'schema') {
    if (response.text.trim() === '')
      return { ok: false, reason: ASK_AN_AGENT_REFUSALS.schemaBlank };
    // Text the runner can't parse as a JSON object is kept as a draft, not
    // written; an expression is evaluated when the step runs.
    if (!isUsableSchemaText(response.text))
      return { ok: false, reason: ASK_AN_AGENT_REFUSALS.schemaInvalid };
    const next = setWorkflowStepInput(
      inputs,
      'structured_output_schema',
      response.text,
    );
    if (
      harness !== undefined &&
      !askAnAgentOptionalFieldsSettable(harness) &&
      addsOptionalProperty(inputs, next)
    )
      return { ok: false, reason: ASK_AN_AGENT_REFUSALS.optionalFieldsCodex };
    return applied(next);
  }
  // The rows show at most this many: more would hide them behind the text
  // editor with nothing to fix.
  if (response.fields.length > ASK_AN_AGENT_MAX_FIELDS)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.tooManyFields };
  // Names are written exactly as they are, so an existing field keeps its
  // key; only a blank or repeated one is refused.
  const names = response.fields.map((field) => field.name);
  if (
    names.some((name) => name.trim() === '') ||
    new Set(names).size < names.length
  )
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.fieldName };
  // On Codex a field can't become optional; one the step already had stays
  // editable.
  if (
    harness !== undefined &&
    !askAnAgentOptionalFieldsSettable(harness) &&
    addsOptionalProperty(
      inputs,
      setWorkflowStepInput(
        inputs,
        'structured_output_schema',
        writeAskAnAgentFields(response.fields),
      ),
    )
  )
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.optionalFieldsCodex };
  // No rows keeps a schema with no fields (Text removes a schema), and
  // writes nothing on a step that has none.
  if (response.fields.length === 0 && !hasSchema(inputs))
    return applied({ ...inputs });
  return applied(
    setWorkflowStepInput(
      inputs,
      'structured_output_schema',
      writeAskAnAgentFields(response.fields),
    ),
  );
}

/**
 * Why `after` can't replace `before`, checking only the coupled inputs an
 * edit changed (More inputs edits any of them): Plan next to a response
 * schema, or No tools on a model that can't run it. Null when it can.
 * Values the step already had are left as they are.
 */
/**
 * A preset written as an expression of one quoted value: that value,
 * trimmed as the runner reads the preset it resolves to.
 */
function staticPreset(preset: string): string | undefined {
  const match = /^\$\{\{\s*(['"])([^'"]*)\1\s*\}\}$/.exec(preset.trim());
  return match?.[2]?.trim();
}

/**
 * How sure it is that `preset` is Plan: 0 not, 1 possibly (an expression
 * the panel can't resolve), 2 certainly (`plan`, or one quoted `plan`).
 */
function planLevel(preset: string | undefined): number {
  if (preset === undefined) return 0;
  const value = isWorkflowInputExpression(preset)
    ? staticPreset(preset)
    : preset.trim();
  if (value === undefined) return 1;
  return value === 'plan' ? 2 : 0;
}

/**
 * How sure a No tools conflict is for `preset` on `harness`: 0 none, 1
 * possible (a model the panel can't resolve), 2 likely (an expression that
 * may be `none`, on Codex), 3 certain (`none` on Codex). An edit may not
 * make it surer.
 */
function noToolsLevel(
  preset: string | undefined,
  harness: AskAnAgentHarness,
): number {
  if (preset === undefined || !askAnAgentNoToolsRefused(harness)) return 0;
  const value = isWorkflowInputExpression(preset)
    ? staticPreset(preset)
    : preset.trim();
  if (value === undefined) return harness === 'codex' ? 2 : 1;
  if (value !== 'none') return 0;
  return harness === 'codex' ? 3 : 1;
}

export function askAnAgentInputsProblem(
  before: WorkflowStepInputs,
  after: WorkflowStepInputs,
  harnessOf: (model: WorkflowStepInputValue | undefined) => AskAnAgentHarness,
): string | null {
  // Only a conflict the edit brings in is refused: a combination the step
  // already had (an expression preset beside a model the panel can't
  // resolve, or beside a schema) stays editable.
  // Each conflict is 0 (none), 1 (possible: an expression or a model the
  // panel can't resolve) or 2 (certain: a literal preset the runner
  // refuses); an edit may not make one worse.
  // Every spelling the runner reads counts, so a second one can't hide a
  // conflict.
  const planConflict = (inputs: WorkflowStepInputs): number =>
    hasSchema(inputs) ? surest(inputs, planLevel) : 0;
  const noToolsConflict = (inputs: WorkflowStepInputs): number =>
    surest(inputs, (preset) => noToolsLevel(preset, harnessOf(inputs.model)));
  if (planConflict(after) > planConflict(before))
    return ASK_AN_AGENT_REFUSALS.fieldsWithPlan;
  if (noToolsConflict(after) > noToolsConflict(before))
    return ASK_AN_AGENT_REFUSALS.noToolsModel;
  const optionalConflict = (inputs: WorkflowStepInputs): number =>
    !askAnAgentOptionalFieldsSettable(harnessOf(inputs.model)) &&
    optionalFieldNames(inputs).size > 0
      ? 1
      : 0;
  if (optionalConflict(after) > optionalConflict(before))
    return ASK_AN_AGENT_REFUSALS.optionalFieldsCodex;
  if (collisionCount(after) > collisionCount(before))
    return ASK_AN_AGENT_REFUSALS.inputCollision;
  return null;
}

/**
 * Writes the prompt here: sets `prompt` to `text` (or keeps the inline
 * prompt the step has) and clears `prompt_file`, in one edit. Refused when
 * the prompt would be blank, which the action can't run: the file stays.
 */
export function writeAskAnAgentPromptHere(
  inputs: WorkflowStepInputs,
  text?: string,
): AskAnAgentEdit {
  if (askAnAgentPromptCollides(inputs))
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.promptCollision };
  const prompt = text ?? inputs.prompt;
  if (prompt === undefined || String(prompt).trim() === '')
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.promptBlank };
  const withPrompt = setWorkflowStepInput(inputs, 'prompt', prompt);
  // The file is set blank rather than removed: the step runner sets each
  // input the step gives over anything inherited, so no INPUT_PROMPT_FILE
  // from the workflow, a trigger or an earlier step can be read instead,
  // and a blank file reads the prompt here, as the action does.
  return applied(setWorkflowStepInput(withPrompt, 'prompt_file', ''));
}

/**
 * Reads the prompt from `file`: sets `prompt_file` and clears `prompt`, in
 * one edit, so a save never keeps an inline prompt the agent won't read.
 */
export function readAskAnAgentPromptFromFile(
  inputs: WorkflowStepInputs,
  file: string,
): Record<string, WorkflowStepInputValue> {
  const withFile = setWorkflowStepInput(inputs, 'prompt_file', file);
  return setWorkflowStepInput(withFile, 'prompt', undefined);
}
