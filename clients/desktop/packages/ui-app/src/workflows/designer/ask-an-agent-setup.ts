import { THINKING_LEVELS, type ThinkingLevel } from '@canopy/protocol/thinking';

export type WorkflowStepInputValue = string | number | boolean;
export type WorkflowStepInputs = Readonly<
  Record<string, WorkflowStepInputValue>
>;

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

export const ASK_AN_AGENT_TOOLS = [
  'none',
  'read_only',
  'dangerous_all',
  'plan',
] as const;
export type AskAnAgentTools = (typeof ASK_AN_AGENT_TOOLS)[number];

export const ASK_AN_AGENT_TOOLS_LABELS: Readonly<
  Record<AskAnAgentTools, string>
> = {
  none: 'No tools',
  read_only: 'Read only',
  dangerous_all: 'Full access',
  plan: 'Plan',
};

export type AskAnAgentHarness = 'claude' | 'codex' | 'other' | 'unknown';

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
  | { readonly kind: 'schema'; readonly text: string };

export type AskAnAgentChoice<T> =
  | { readonly kind: 'unset' }
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'other'; readonly text: string };

export interface AskAnAgentSetupModel {
  readonly promptSource: 'inline' | 'file';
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

function isWholeWorkflowExpression(text: string): boolean {
  const trimmed = text.trim();
  const spans = templateExpressions(trimmed);
  return (
    spans.length === 1 &&
    spans[0]?.start === 0 &&
    spans[0].end === trimmed.length
  );
}

function mayResolveBlank(text: string): boolean {
  const spans = templateExpressions(text);
  return (
    spans.length > 0 && replaceExpressions(text, spans, () => '').trim() === ''
  );
}

export function askAnAgentPromptFileResolvesBlank(text: string): boolean {
  const spans = templateExpressions(text);
  if (spans.length === 0) return text.trim() === '';
  if (replaceExpressions(text, spans, () => '').trim() !== '') return false;
  return spans.every((span) => {
    let body = text.slice(span.start + 3, span.end - 2).trim();
    while (body.startsWith('(') && body.endsWith(')'))
      body = body.slice(1, -1).trim();
    return body === 'null' || /^(['"])\s*\1$/.test(body);
  });
}

interface ExpressionSpan {
  readonly start: number;
  readonly end: number;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;
const WHITESPACE = /\s/;

function templateExpressions(text: string): readonly ExpressionSpan[] {
  const spans: ExpressionSpan[] = [];
  const isSpace = (at: number): boolean => WHITESPACE.test(text.charAt(at));
  let from = 0;
  for (;;) {
    const start = text.indexOf('${{', from);
    if (start === -1) return spans;
    let body = start + 3;
    while (body < text.length && isSpace(body)) body += 1;
    let at = body;
    while (
      at < text.length &&
      !text.startsWith('}}', at) &&
      !LINE_BREAK.test(text.charAt(at))
    )
      at += 1;
    if (at >= text.length) return spans;
    if (text.startsWith('}}', at)) {
      spans.push({ start, end: at + 2 });
      from = at + 2;
      continue;
    }
    let after = at;
    while (after < text.length && isSpace(after)) after += 1;
    if (text.startsWith('}}', after)) {
      spans.push({ start, end: after + 2 });
      from = after + 2;
      continue;
    }
    let last = at - 1;
    while (last > start && isSpace(last)) last -= 1;
    from =
      last - 2 > start && text.startsWith('${{', last - 2) ? last - 2 : at + 1;
  }
}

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

function schemaCheck(text: string): 'json' | 'run' | 'invalid' {
  const trimmed = text.trim();
  if (isWholeWorkflowExpression(trimmed)) return 'json';
  const spans = templateExpressions(trimmed);
  const asValues = replaceExpressions(trimmed, spans, () => 'null');
  if (isJsonObjectText(asValues)) return 'json';
  if (spans.length === 0 || asValues.includes('${{')) return 'invalid';
  return 'run';
}

export function askAnAgentSchemaCheckedAtRun(text: string): boolean {
  return schemaCheck(text) === 'run';
}

function isUsableSchemaText(text: string): boolean {
  return schemaCheck(text) !== 'invalid';
}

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
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return isTools(trimmed)
    ? { kind: 'value', value: trimmed }
    : { kind: 'other', text: String(value) };
}

function readMaxTurns(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentChoice<string> {
  if (value === undefined) return { kind: 'unset' };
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

export const ASK_AN_AGENT_MAX_FIELDS = 200;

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
  return writeAskAnAgentFields(fields) === schema ? fields : null;
}

function readResponse(
  value: WorkflowStepInputValue | undefined,
): AskAnAgentResponse {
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

function readsPromptFile(inputs: WorkflowStepInputs): boolean {
  const file = inputs.prompt_file;
  return file !== undefined && String(file).trim().length > 0;
}

export function readAskAnAgentSetup(
  inputs: WorkflowStepInputs,
): AskAnAgentSetupModel {
  return {
    promptSource: readsPromptFile(inputs) ? 'file' : 'inline',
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
  const schema = inputs.structured_output_schema;
  if (schema !== undefined && typeof schema !== 'string')
    edited.delete('structured_output_schema');
  return edited;
}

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

export function setWorkflowStepInput(
  inputs: WorkflowStepInputs,
  key: string,
  value: WorkflowStepInputValue | undefined,
): Record<string, WorkflowStepInputValue> {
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

export function mergeMoreInputs(
  inputs: WorkflowStepInputs,
  edited: ReadonlySet<string>,
  shown: WorkflowStepInputs,
): Record<string, WorkflowStepInputValue> | null {
  if (Object.keys(shown).some((key) => edited.has(key))) return null;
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

export function narrowEditedInputs<T extends string>(
  edited: ReadonlySet<T>,
  next: WorkflowStepInputs,
): ReadonlySet<T> {
  const now = new Set<string>(askAnAgentEditedInputs(next));
  const narrowed = new Set([...edited].filter((key) => now.has(key)));
  return narrowed.size === edited.size ? edited : narrowed;
}

export function moreInputsOf(
  inputs: WorkflowStepInputs,
  edited: ReadonlySet<string>,
): Record<string, WorkflowStepInputValue> {
  return Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !edited.has(key)),
  );
}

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

function presetOf(inputs: WorkflowStepInputs): string | undefined {
  const preset = inputs.permission_preset;
  return preset === undefined ? undefined : String(preset).trim();
}

function runnerValues(
  inputs: WorkflowStepInputs,
  key: AskAnAgentInput,
): readonly WorkflowStepInputValue[] {
  const name = runnerInputName(key);
  return Object.entries(inputs)
    .filter(([other]) => runnerInputName(other) === name)
    .map(([, value]) => value);
}

function hasSchema(inputs: WorkflowStepInputs): boolean {
  return runnerValues(inputs, 'structured_output_schema').some(
    (schema) => String(schema).trim().length > 0,
  );
}

function presetsOf(inputs: WorkflowStepInputs): readonly string[] {
  return runnerValues(inputs, 'permission_preset').map((preset) =>
    String(preset).trim(),
  );
}

function surest(
  inputs: WorkflowStepInputs,
  level: (preset: string) => number,
): number {
  return presetsOf(inputs).reduce(
    (sure, preset) => Math.max(sure, level(preset)),
    0,
  );
}

export function askAnAgentNoToolsOffered(harness: AskAnAgentHarness): boolean {
  return harness === 'claude';
}

export function askAnAgentNoToolsRefused(harness: AskAnAgentHarness): boolean {
  return harness === 'codex' || harness === 'unknown';
}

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
      return 'Turns off the agent’s own tools, so it can’t read files or run commands. Connected tools, such as the Feed, stay available.';
    case 'read_only':
      return harness === 'claude'
        ? `Claude’s own tools can read and search files, but can’t edit files or run commands. ${connected}`
        : harness === 'codex'
          ? 'Can read files and run commands that don’t change anything.'
          : 'Can read and search files, but can’t edit them. On Codex models, it can also run commands that don’t change anything.';
    case 'dangerous_all':
      return 'Can read and edit files and run commands, without asking first.';
    case 'plan':
      return harness === 'codex'
        ? `Plans only: the agent’s own tools can read files and write the plan. ${connected}`
        : harness === 'claude'
          ? `Plans only: the agent’s own tools can read files, write the plan, and fetch and search the web, under Claude’s approval rules. ${connected}`
          : `Plans only: the agent’s own tools can read files and write the plan. Most models can also fetch and search the web under their own approval rules. Cursor and Copilot models do it without asking. ${connected}`;
  }
}

export function askAnAgentMaxTurnsSettable(
  harness: AskAnAgentHarness,
): boolean {
  return harness === 'claude' || harness === 'unknown';
}

export function askAnAgentFastModeSettable(
  harness: AskAnAgentHarness,
): boolean {
  return harness === 'codex' || harness === 'unknown';
}

export function askAnAgentFastModeDescription(
  harness: AskAnAgentHarness,
): string {
  return harness === 'claude'
    ? 'Claude steps follow the workflow run’s fast mode setting; a step can’t change it.'
    : harness === 'other'
      ? 'This model can’t set fast mode per step.'
      : harness === 'codex'
        ? 'Default runs at regular speed on Codex models, whatever the run’s setting.'
        : 'Default follows the run’s fast mode setting on Claude models, and runs at regular speed on Codex models.';
}

export function isAskAnAgentPresetValue(text: string): boolean {
  return (
    ASK_AN_AGENT_TOOLS.some((tools) => tools === text.trim()) ||
    templateExpressions(text).length > 0
  );
}

export function askAnAgentOptionalFieldsSettable(
  harness: AskAnAgentHarness,
): boolean {
  return harness !== 'codex';
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function addsOptionalProperty(
  before: WorkflowStepInputs,
  after: WorkflowStepInputs,
): boolean {
  const had = optionalFieldNames(before);
  return [...optionalFieldNames(after)].some((path) => !had.has(path));
}

function runnerInputName(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
}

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

export function askAnAgentRunnerVariable(name: string): string {
  return `INPUT_${runnerInputName(name)}`;
}

const ASK_AN_AGENT_DEFAULTED_INPUTS: ReadonlySet<AskAnAgentInput> = new Set([
  'prompt',
  'permission_preset',
  'persist_session',
]);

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

export function askAnAgentCollidingInputs(
  inputs: WorkflowStepInputs,
  inherited: readonly string[] = [],
  harness?: AskAnAgentHarness,
): readonly string[] {
  if (harness === 'codex') inherited = [];
  const owned = new Set(
    ASK_AN_AGENT_INPUTS.filter(
      (key) => !ASK_AN_AGENT_DEFAULTED_INPUTS.has(key),
    ).map((key) => `INPUT_${runnerInputName(key)}`),
  );
  return [
    ...ASK_AN_AGENT_INPUTS.flatMap((key) =>
      askAnAgentInputCollisions(inputs, key),
    ),
    ...inherited.filter(
      (name) =>
        owned.has(name) &&
        !Object.keys(inputs).some(
          (key) => askAnAgentRunnerVariable(key) === name,
        ),
    ),
  ];
}

export function askAnAgentPromptCollides(inputs: WorkflowStepInputs): boolean {
  return (
    askAnAgentInputCollisions(inputs, 'prompt').length > 0 ||
    askAnAgentInputCollisions(inputs, 'prompt_file').length > 0
  );
}

export const ASK_AN_AGENT_REFUSALS = {
  inheritedInput:
    'The workflow also sets this input, in its environment or inputs. Remove it there first, or the step reads that value once this one is gone.',
  promptFileBlank:
    'That file name always comes out blank, so the agent would get no prompt. Name a file, or write the prompt here.',
  promptCollision:
    'Another input also sets the prompt or its file. Remove or rename it in More inputs first.',
  toolsCollision:
    'Another input also sets Tools. Remove or rename it in More inputs first.',
  inputCollision: 'An input above already uses that name. Use another name.',
  optionalFieldsCodex:
    'Codex models need every response field required. Turn Required on for each field, or choose a Claude model.',
  presetIncomplete:
    'Tools takes none, read_only, dangerous_all or plan, or an expression. The step keeps its tools until then.',
  noToolsHarness:
    'No tools runs only on Claude models. Choose another model, or other tools.',
  noToolsModel:
    'No tools doesn’t work on Codex models, and this model might be one. Choose other tools first.',
  planWithFields: 'Plan can’t return fields. Set the response to Text first.',
  fieldsWithPlan:
    'Plan can’t return fields, and Tools is Plan or an expression that may be Plan. Choose other tools first, or keep a text response.',
  fieldName: 'Each field needs a name, used once.',
  schemaInvalid:
    'The schema must be a JSON object or an expression, with each ${{ … }} on one line. Until then, the step keeps its current schema.',
  schemaBlank:
    'Write the schema, or choose Text to have no schema. Until then, the step keeps its current schema.',
  promptBlank:
    'Write the prompt first. The step reads its file until there’s a prompt here.',
  tooManyFields:
    'You can add up to 200 fields here. Write a larger schema as text.',
} as const;

export function setAskAnAgentTools(
  inputs: WorkflowStepInputs,
  tools: AskAnAgentTools,
  harness: AskAnAgentHarness,
): AskAnAgentEdit {
  if (presetOf(inputs) === tools) return applied({ ...inputs });
  if (askAnAgentInputCollisions(inputs, 'permission_preset').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.toolsCollision };
  if (tools === 'none' && !askAnAgentNoToolsOffered(harness))
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.noToolsHarness };
  if (tools === 'plan' && hasSchema(inputs))
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.planWithFields };
  const next = setWorkflowStepInput(inputs, 'permission_preset', tools);
  return applied(
    tools === 'plan' && inputs.structured_output_schema === undefined
      ? setWorkflowStepInput(next, 'structured_output_schema', '')
      : next,
  );
}

export function clearAskAnAgentTools(
  inputs: WorkflowStepInputs,
): AskAnAgentEdit {
  if (askAnAgentInputCollisions(inputs, 'permission_preset').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.toolsCollision };
  return applied(setWorkflowStepInput(inputs, 'permission_preset', undefined));
}

export function setAskAnAgentModel(
  inputs: WorkflowStepInputs,
  model: string | undefined,
  harness: AskAnAgentHarness,
  currentHarness?: AskAnAgentHarness,
): AskAnAgentEdit {
  const value = model === undefined || model === '' ? undefined : model;
  if (value === inputs.model)
    return applied(setWorkflowStepInput(inputs, 'model', value));
  const after = surest(inputs, (preset) => noToolsLevel(preset, harness));
  const before =
    currentHarness === undefined
      ? 0
      : surest(inputs, (preset) => noToolsLevel(preset, currentHarness));
  if (after > 0 && after > before)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.noToolsModel };
  if (
    !askAnAgentOptionalFieldsSettable(harness) &&
    currentHarness !== harness &&
    optionalFieldNames(inputs).size > 0
  )
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.optionalFieldsCodex };
  return applied(setWorkflowStepInput(inputs, 'model', value));
}

export function setAskAnAgentResponse(
  inputs: WorkflowStepInputs,
  response: AskAnAgentResponse,
  harness?: AskAnAgentHarness,
): AskAnAgentEdit {
  if (askAnAgentInputCollisions(inputs, 'structured_output_schema').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.inputCollision };
  if (response.kind === 'text')
    return applied(
      hasSchema(inputs)
        ? setWorkflowStepInput(inputs, 'structured_output_schema', '')
        : { ...inputs },
    );
  if (
    response.kind === 'schema' &&
    response.text === inputs.structured_output_schema
  )
    return applied({ ...inputs });
  if (askAnAgentInputCollisions(inputs, 'permission_preset').length > 0)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.toolsCollision };
  if (planLevel(presetOf(inputs)) === 2)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.fieldsWithPlan };
  if (planLevel(presetOf(inputs)) === 1 && !hasSchema(inputs))
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.fieldsWithPlan };
  if (response.kind === 'schema') {
    if (response.text.trim() === '')
      return { ok: false, reason: ASK_AN_AGENT_REFUSALS.schemaBlank };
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
  if (response.fields.length > ASK_AN_AGENT_MAX_FIELDS)
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.tooManyFields };
  const names = response.fields.map((field) => field.name);
  if (
    names.some((name) => name.trim() === '') ||
    new Set(names).size < names.length
  )
    return { ok: false, reason: ASK_AN_AGENT_REFUSALS.fieldName };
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

function staticPreset(preset: string): string | undefined {
  const match = /^\$\{\{\s*(['"])([^'"]*)\1\s*\}\}$/.exec(preset.trim());
  return match?.[2]?.trim();
}

function planLevel(preset: string | undefined): number {
  if (preset === undefined) return 0;
  const value = isWorkflowInputExpression(preset)
    ? staticPreset(preset)
    : preset.trim();
  if (value === undefined) return 1;
  return value === 'plan' ? 2 : 0;
}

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
  return applied(setWorkflowStepInput(withPrompt, 'prompt_file', ''));
}

export function readAskAnAgentPromptFromFile(
  inputs: WorkflowStepInputs,
  file: string,
): Record<string, WorkflowStepInputValue> {
  const withFile = setWorkflowStepInput(inputs, 'prompt_file', file);
  return setWorkflowStepInput(withFile, 'prompt', undefined);
}
