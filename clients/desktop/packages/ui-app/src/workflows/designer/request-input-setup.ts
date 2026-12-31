import { isWorkflowInputExpression } from './ask-an-agent-setup';

export type RequestInputType = 'string' | 'boolean' | 'number' | 'choice';

export const REQUEST_INPUT_TYPES: readonly {
  readonly value: RequestInputType;
  readonly label: string;
}[] = [
  { value: 'string', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'Yes or no' },
  { value: 'choice', label: 'Choice' },
];

export interface RequestInputRow {
  readonly key: string;
  readonly label: string;
  readonly type: RequestInputType;
  readonly description: string;
  readonly required: boolean;
  readonly defaultText: string;
  readonly optionsText: string;
  readonly minText: string;
  readonly maxText: string;
  readonly multiline: boolean;
}

export const EMPTY_REQUEST_INPUT_ROW: RequestInputRow = {
  key: '',
  label: '',
  type: 'string',
  description: '',
  required: false,
  defaultText: '',
  optionsText: '',
  minText: '',
  maxText: '',
  multiline: false,
};

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const FIELD_PROPERTIES: ReadonlySet<string> = new Set([
  'key',
  'label',
  'type',
  'description',
  'required',
  'default',
  'options',
  'min',
  'max',
  'multiline',
]);

export const REQUEST_INPUT_REFUSALS = {
  keyBlank: 'Each input needs a key.',
  keyPattern: (key: string): string =>
    `“${key}” isn’t a key. Use letters, digits and _, starting with a letter or _.`,
  keyDuplicate: (key: string): string =>
    `“${key}” is used twice. Each key can be used once.`,
  labelBlank: (key: string): string => `Give “${key}” a label.`,
  choicesNeeded: (key: string): string => `“${key}” needs at least one choice.`,
  numberBound: (key: string, bound: 'minimum' | 'maximum'): string =>
    `The ${bound} for “${key}” is a number.`,
  defaultBounds: (
    key: string,
    min: number | null,
    max: number | null,
  ): string =>
    min !== null && max !== null
      ? `The default for “${key}” must be between ${String(min)} and ${String(max)}.`
      : min !== null
        ? `The default for “${key}” must be at least ${String(min)}.`
        : `The default for “${key}” must be at most ${String(max)}.`,
  choiceBlank: (key: string): string =>
    `A choice for “${key}” has no text. Give it some, or remove the line.`,
  unsafeNumber: (
    key: string,
    which: 'minimum' | 'maximum' | 'default',
  ): string =>
    `The ${which} for “${key}” is too large to store exactly. Use a whole number up to 9007199254740991.`,
  bounds: (key: string): string =>
    `The minimum for “${key}” is more than its maximum.`,
  defaultNumber: (key: string): string =>
    `The default for “${key}” is a number.`,
  defaultChoice: (key: string): string =>
    `The default for “${key}” is one of its choices.`,
  expression:
    'An expression here could break these inputs when the step runs. Set the whole input from an expression in More inputs instead.',
  refused:
    'The step can’t ask for these inputs as they are. Check each one’s key, label and type.',
} as const;

type FieldJson = Record<string, string | number | boolean | string[]>;

function finite(text: string): number | null {
  if (text.trim() === '') return null;
  const value = Number(text);
  return Number.isFinite(value) && !unsafeWhole(value) ? value : null;
}

function unsafeWhole(value: number): boolean {
  return Number.isInteger(value) && !Number.isSafeInteger(value);
}

function unsafeText(text: string): boolean {
  return text.trim() !== '' && unsafeWhole(Number(text));
}

function choicesOf(row: RequestInputRow): string[] {
  return row.optionsText.split('\n').filter((line) => line !== '');
}

function fieldJson(row: RequestInputRow): FieldJson {
  const field: FieldJson = { key: row.key, label: row.label, type: row.type };
  if (row.description !== '') field.description = row.description;
  if (row.required) field.required = true;
  if (row.type === 'choice') field.options = choicesOf(row);
  if (row.type === 'number') {
    const min = finite(row.minText);
    const max = finite(row.maxText);
    if (min !== null) field.min = min;
    if (max !== null) field.max = max;
  }
  if (row.type === 'string' && row.multiline) field.multiline = true;
  if (row.defaultText !== '') {
    if (row.type === 'boolean') field.default = row.defaultText === 'true';
    else if (row.type === 'number')
      field.default = finite(row.defaultText) ?? row.defaultText;
    else field.default = row.defaultText;
  }
  return field;
}

export function writeRequestInputRows(
  rows: readonly RequestInputRow[],
): string | undefined {
  if (rows.length === 0) return undefined;
  return JSON.stringify(rows.map(fieldJson));
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isType(value: unknown): value is RequestInputType {
  return REQUEST_INPUT_TYPES.some((type) => type.value === value);
}

function rowOf(value: unknown): RequestInputRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const record: Record<string, unknown> = { ...value };
  if (Object.keys(record).some((name) => !FIELD_PROPERTIES.has(name)))
    return null;
  const optional = (
    name: string,
    kind: 'string' | 'boolean' | 'number',
  ): boolean => record[name] === undefined || typeof record[name] === kind;
  if (
    !optional('description', 'string') ||
    !optional('required', 'boolean') ||
    !optional('multiline', 'boolean') ||
    !optional('min', 'number') ||
    !optional('max', 'number')
  )
    return null;
  const key = text(record.key);
  const label = text(record.label);
  const type = record.type;
  if (key === null || label === null || !isType(type)) return null;
  const options = record.options;
  if (
    options !== undefined &&
    (!Array.isArray(options) ||
      !options.every(
        (option): option is string =>
          typeof option === 'string' && !/[\r\n]/.test(option),
      ))
  )
    return null;
  const fallback = record.default;
  const defaultText =
    fallback === undefined
      ? ''
      : typeof fallback === 'string' ||
          typeof fallback === 'number' ||
          typeof fallback === 'boolean'
        ? String(fallback)
        : null;
  if (defaultText === null) return null;
  const description = text(record.description) ?? '';
  if (
    [key, label, description, defaultText].some((part) => /[\r\n]/.test(part))
  )
    return null;
  return {
    key,
    label,
    type,
    description,
    required: record.required === true,
    defaultText,
    optionsText: options === undefined ? '' : options.join('\n'),
    minText: typeof record.min === 'number' ? String(record.min) : '',
    maxText: typeof record.max === 'number' ? String(record.max) : '',
    multiline: record.multiline === true,
  };
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner))
      return inner;
    const record: Record<string, unknown> = { ...inner };
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((name) => [name, record[name]]),
    );
  });
}

export function readRequestInputRows(
  stored: string,
): readonly RequestInputRow[] | null {
  if (isWorkflowInputExpression(stored)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const rows: RequestInputRow[] = [];
  for (const value of parsed) {
    const row = rowOf(value);
    if (row === null) return null;
    rows.push(row);
  }
  if (requestInputRowProblems(rows).some((problem) => problem !== null))
    return null;
  return canonical(parsed) === canonical(rows.map(fieldJson)) ? rows : null;
}

export function requestInputRowProblems(
  rows: readonly RequestInputRow[],
): readonly (string | null)[] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
  return rows.map((row) => {
    const values = [
      row.key,
      row.label,
      row.description,
      row.defaultText,
      ...(row.type === 'choice' ? [row.optionsText] : []),
      ...(row.type === 'number' ? [row.minText, row.maxText] : []),
    ];
    if (values.some((value) => isWorkflowInputExpression(value)))
      return REQUEST_INPUT_REFUSALS.expression;
    if (row.key.trim() === '') return REQUEST_INPUT_REFUSALS.keyBlank;
    if (!KEY_PATTERN.test(row.key))
      return REQUEST_INPUT_REFUSALS.keyPattern(row.key);
    if ((counts.get(row.key) ?? 0) > 1)
      return REQUEST_INPUT_REFUSALS.keyDuplicate(row.key);
    if (row.label.trim() === '')
      return REQUEST_INPUT_REFUSALS.labelBlank(row.key);
    if (row.type === 'choice') {
      const choices = choicesOf(row);
      if (choices.length === 0)
        return REQUEST_INPUT_REFUSALS.choicesNeeded(row.key);
      if (choices.some((choice) => choice.trim() === ''))
        return REQUEST_INPUT_REFUSALS.choiceBlank(row.key);
      if (row.defaultText !== '' && !choices.includes(row.defaultText))
        return REQUEST_INPUT_REFUSALS.defaultChoice(row.key);
    }
    if (row.type === 'number') {
      const min = finite(row.minText);
      const max = finite(row.maxText);
      if (unsafeText(row.minText))
        return REQUEST_INPUT_REFUSALS.unsafeNumber(row.key, 'minimum');
      if (unsafeText(row.maxText))
        return REQUEST_INPUT_REFUSALS.unsafeNumber(row.key, 'maximum');
      if (unsafeText(row.defaultText))
        return REQUEST_INPUT_REFUSALS.unsafeNumber(row.key, 'default');
      if (row.minText.trim() !== '' && min === null)
        return REQUEST_INPUT_REFUSALS.numberBound(row.key, 'minimum');
      if (row.maxText.trim() !== '' && max === null)
        return REQUEST_INPUT_REFUSALS.numberBound(row.key, 'maximum');
      if (min !== null && max !== null && min > max)
        return REQUEST_INPUT_REFUSALS.bounds(row.key);
      const fallback = finite(row.defaultText);
      if (row.defaultText !== '' && fallback === null)
        return REQUEST_INPUT_REFUSALS.defaultNumber(row.key);
      if (
        fallback !== null &&
        ((min !== null && fallback < min) || (max !== null && fallback > max))
      )
        return REQUEST_INPUT_REFUSALS.defaultBounds(row.key, min, max);
    }
    return null;
  });
}
