import { isWorkflowInputExpression } from './ask-an-agent-setup';

export type WorkflowInputType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'choice'
  | 'json';

export interface WorkflowInputSpec {
  readonly name: string;
  readonly type: WorkflowInputType;
  readonly description?: string;
  readonly required?: boolean;
  readonly defaultText?: string;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly resolveChoice?: (text: string) => string;
}

export type WorkflowInputsState =
  | { readonly kind: 'none' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly inputs: readonly WorkflowInputSpec[] };

export type WorkflowInputValue = string | number | boolean;

export const RUN_WORKFLOW_REFUSALS = {
  number: (name: string): string => `${name} is a number, like 3 or 2.5.`,
  between: (name: string, min?: number, max?: number): string =>
    min !== undefined && max !== undefined
      ? `${name} is a number from ${String(min)} to ${String(max)}.`
      : min !== undefined
        ? `${name} is a number, ${String(min)} or more.`
        : `${name} is a number, ${String(max)} or less.`,
  choice: (name: string): string => `Choose one of ${name}’s choices.`,
  json: (name: string): string => `${name} is JSON, like {"a": 1}.`,
  unsafeNumber: (name: string): string =>
    `${name} is too large to store exactly. Use a whole number up to 9007199254740991.`,
  notObject:
    'The inputs are a JSON object of text, numbers and true or false, like {"branch": "main"}.',
  expression:
    'An expression here could break these inputs when the step runs. Set the whole input from an expression in More inputs instead.',
} as const;

export function readWorkflowInputs(
  stored: string | undefined,
): Readonly<Record<string, WorkflowInputValue>> | null {
  if (stored === undefined || stored.trim() === '') return {};
  if (isWorkflowInputExpression(stored)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return null;
  const entries: [string, WorkflowInputValue][] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    )
      return null;
    if (
      typeof value === 'number' &&
      (!Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value)))
    )
      return null;
    if (
      isWorkflowInputExpression(name) ||
      (typeof value === 'string' && isWorkflowInputExpression(value))
    )
      return null;
    entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

export function workflowInputsNeedJson(stored: string | undefined): boolean {
  const values = readWorkflowInputs(stored);
  return (
    values !== null &&
    Object.values(values).some(
      (value) => typeof value === 'string' && value.includes('\r'),
    )
  );
}

export function writeWorkflowInputs(
  values: Readonly<Record<string, WorkflowInputValue>>,
): string | undefined {
  return Object.keys(values).length === 0 ? undefined : JSON.stringify(values);
}

const MAX_JSON_DEPTH = 256;
const MAX_JSON_CONTAINERS = 10_000;
const MAX_JSON_ENTRIES = 100_000;

export function isJsonInputValue(value: unknown): boolean {
  const stack: { readonly value: unknown; readonly depth: number }[] = [
    { value, depth: 0 },
  ];
  let containers = 0;
  let entries = 0;
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const current = frame.value;
    if (
      current === null ||
      typeof current === 'string' ||
      typeof current === 'boolean'
    )
      continue;
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current !== 'object') return false;
    containers += 1;
    if (frame.depth + 1 > MAX_JSON_DEPTH || containers > MAX_JSON_CONTAINERS)
      return false;
    const children: readonly unknown[] = Array.isArray(current)
      ? current
      : Object.values(current);
    entries += children.length;
    if (entries > MAX_JSON_ENTRIES) return false;
    for (const child of children)
      stack.push({ value: child, depth: frame.depth + 1 });
  }
  return true;
}

export function workflowInputValueFits(
  input: WorkflowInputSpec,
  value: WorkflowInputValue,
): boolean {
  const text = String(value);
  switch (input.type) {
    case 'string':
      return !text.includes('\r');
    case 'choice':
      return (input.options ?? []).includes(
        input.resolveChoice?.(text) ?? text,
      );
    case 'json':
    case 'number':
      return text.trim() !== '' && workflowInputProblem(input, text) === null;
    case 'boolean': {
      const normalized = text.trim().toLowerCase();
      return normalized === 'true' || normalized === 'false';
    }
  }
}

export function workflowInputText(
  value: WorkflowInputValue | undefined,
): string {
  return value === undefined ? '' : String(value);
}

export function workflowInputShown(
  input: WorkflowInputSpec,
  value: WorkflowInputValue | undefined,
): string {
  const text = workflowInputText(value);
  if (input.type === 'boolean') return text.trim().toLowerCase();
  if (input.type === 'choice') return input.resolveChoice?.(text) ?? text;
  return text;
}

export function workflowInputEmptyOverride(
  input: WorkflowInputSpec,
  value: WorkflowInputValue | undefined,
): boolean {
  return input.type === 'string' && value === '';
}

export function ownInput<T>(
  record: Readonly<Record<string, T>>,
  name: string,
): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, name)
    ? record[name]
    : undefined;
}

export function workflowInputProblem(
  input: WorkflowInputSpec,
  text: string,
): string | null {
  if (isWorkflowInputExpression(text)) return RUN_WORKFLOW_REFUSALS.expression;
  if (workflowInputBlank(input, text)) return null;
  switch (input.type) {
    case 'string':
    case 'boolean':
      return null;
    case 'number': {
      const value = Number(text.trim());
      if (!Number.isFinite(value))
        return RUN_WORKFLOW_REFUSALS.number(input.name);
      if (Number.isInteger(value) && !Number.isSafeInteger(value))
        return RUN_WORKFLOW_REFUSALS.unsafeNumber(input.name);
      if (
        (input.min !== undefined && value < input.min) ||
        (input.max !== undefined && value > input.max)
      )
        return RUN_WORKFLOW_REFUSALS.between(input.name, input.min, input.max);
      return null;
    }
    case 'choice':
      return (input.options ?? []).includes(input.resolveChoice?.(text) ?? text)
        ? null
        : RUN_WORKFLOW_REFUSALS.choice(input.name);
    case 'json': {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return RUN_WORKFLOW_REFUSALS.json(input.name);
      }
      return isJsonInputValue(parsed)
        ? null
        : RUN_WORKFLOW_REFUSALS.json(input.name);
    }
  }
}

export function setWorkflowInputValue(
  values: Readonly<Record<string, WorkflowInputValue>>,
  input: WorkflowInputSpec,
  text: string,
): Readonly<Record<string, WorkflowInputValue>> | null {
  if (workflowInputProblem(input, text) !== null) return null;
  const entries = Object.entries(values);
  if (workflowInputBlank(input, text))
    return Object.fromEntries(entries.filter(([name]) => name !== input.name));
  const value: WorkflowInputValue =
    input.type === 'number'
      ? Number(text.trim())
      : input.type === 'boolean'
        ? text === 'true'
        : text;
  const at = entries.findIndex(([name]) => name === input.name);
  if (at < 0) entries.push([input.name, value]);
  else entries[at] = [input.name, value];
  return Object.fromEntries(entries);
}

export function removeWorkflowInput(
  values: Readonly<Record<string, WorkflowInputValue>>,
  name: string,
): Readonly<Record<string, WorkflowInputValue>> {
  return Object.fromEntries(
    Object.entries(values).filter(([other]) => other !== name),
  );
}

function workflowInputBlank(input: WorkflowInputSpec, text: string): boolean {
  return input.type === 'number' || input.type === 'json'
    ? text.trim() === ''
    : text === '';
}

export function undeclaredWorkflowInputs(
  values: Readonly<Record<string, WorkflowInputValue>>,
  declared: readonly WorkflowInputSpec[],
): readonly string[] {
  return Object.keys(values).filter(
    (name) => !declared.some((input) => input.name === name),
  );
}
