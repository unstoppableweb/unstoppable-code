import { isJsonInputValue } from './run-workflow-setup';

export type TriggerInputType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'choice'
  | 'json';

export const TRIGGER_INPUT_TYPES: readonly {
  readonly value: TriggerInputType;
  readonly label: string;
}[] = [
  { value: 'string', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'Yes or no' },
  { value: 'choice', label: 'Choice' },
  { value: 'json', label: 'JSON' },
];

export interface TriggerInputRow {
  readonly name: string;
  readonly type: TriggerInputType;
  readonly typed: boolean;
  readonly description: string;
  readonly required: boolean;
  readonly defaultText: string;
  readonly optionsText: string;
  readonly minText: string;
  readonly maxText: string;
}

export const EMPTY_TRIGGER_INPUT_ROW: TriggerInputRow = {
  name: '',
  type: 'string',
  typed: true,
  description: '',
  required: false,
  defaultText: '',
  optionsText: '',
  minText: '',
  maxText: '',
};

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DEF_PROPERTIES: ReadonlySet<string> = new Set([
  'type',
  'description',
  'required',
  'default',
  'options',
  'min',
  'max',
]);

export const TRIGGER_INPUT_REFUSALS = {
  nameBlank: 'Each input needs a name.',
  namePattern: (name: string): string =>
    `“${name}” isn’t a name. Use letters, digits and _, starting with a letter or _.`,
  nameDuplicate: (name: string): string =>
    `“${name}” is used twice. Each name can be used once.`,
  choicesNeeded: (name: string): string =>
    `“${name}” needs at least one choice.`,
  choiceDuplicate: (name: string): string =>
    `“${name}” has a choice twice. Each choice can be listed once.`,
  numberBound: (name: string, bound: 'minimum' | 'maximum'): string =>
    `The ${bound} for “${name}” is a number.`,
  bounds: (name: string): string =>
    `The minimum for “${name}” is more than its maximum.`,
  defaultNumber: (name: string): string =>
    `The default for “${name}” is a number.`,
  defaultBounds: (name: string): string =>
    `The default for “${name}” is outside its minimum and maximum.`,
  defaultChoice: (name: string): string =>
    `The default for “${name}” is one of its choices.`,
  defaultJson: (name: string): string =>
    `The default for “${name}” is JSON, like {"a": 1}.`,
  modelAliasUnknown: (alias: string): string =>
    `“${alias}” isn’t a model alias this workflow knows.`,
  modelChoiceDuplicate: (name: string): string =>
    `Two choices for “${name}” are the same model. Each model can be listed once.`,
} as const;

export type ModelChoiceResolver = (choice: string) => string | null;

const MODEL_INPUT = 'model';

type InputDefJson = Record<string, unknown>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function finite(text: string): number | null {
  if (text.trim() === '') return null;
  const value = Number(text);
  return Number.isFinite(value) &&
    !(Number.isInteger(value) && !Number.isSafeInteger(value))
    ? value
    : null;
}

function choicesOf(row: TriggerInputRow): string[] {
  return row.optionsText.split('\n').filter((line) => line !== '');
}

function parseJson(text: string): { readonly value: unknown } | null {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

function defaultValue(row: TriggerInputRow): unknown {
  if (row.defaultText === '') return undefined;
  switch (row.type) {
    case 'string':
    case 'choice':
      return row.defaultText;
    case 'boolean':
      return row.defaultText === 'true';
    case 'number':
      return finite(row.defaultText) ?? undefined;
    case 'json':
      return parseJson(row.defaultText)?.value;
  }
}

function defOf(row: TriggerInputRow): InputDefJson {
  const def: InputDefJson = {};
  if (row.typed || row.type !== 'string') def.type = row.type;
  if (row.description !== '') def.description = row.description;
  if (row.required) def.required = true;
  if (row.type === 'choice') def.options = choicesOf(row);
  if (row.type === 'number') {
    const min = finite(row.minText);
    const max = finite(row.maxText);
    if (min !== null) def.min = min;
    if (max !== null) def.max = max;
  }
  const value = defaultValue(row);
  if (value !== undefined) def.default = value;
  return def;
}

export function writeTriggerInputRows(
  rows: readonly TriggerInputRow[],
): Record<string, InputDefJson> | undefined {
  if (rows.length === 0) return undefined;
  return Object.fromEntries(rows.map((row) => [row.name, defOf(row)]));
}

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    isRecord(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .sort()
            .map((key) => [key, inner[key]]),
        )
      : inner,
  );
}

function rowOf(name: string, def: unknown): TriggerInputRow | null {
  if (!isRecord(def)) return null;
  if (Object.keys(def).some((key) => !DEF_PROPERTIES.has(key))) return null;
  const rawType = own(def, 'type') ? def.type : undefined;
  const type = TRIGGER_INPUT_TYPES.find(
    (entry) => entry.value === (rawType ?? 'string'),
  )?.value;
  if (type === undefined) return null;
  const description = own(def, 'description') ? def.description : undefined;
  if (description !== undefined && typeof description !== 'string') return null;
  const options = own(def, 'options') ? def.options : undefined;
  if (
    options !== undefined &&
    (!Array.isArray(options) ||
      !options.every(
        (option) => typeof option === 'string' && !/[\r\n]/.test(option),
      ))
  )
    return null;
  const fallback = own(def, 'default') ? def.default : undefined;
  const min = own(def, 'min') ? def.min : undefined;
  const max = own(def, 'max') ? def.max : undefined;
  let defaultText = '';
  if (type === 'json') {
    if (fallback !== undefined) defaultText = JSON.stringify(fallback);
  } else if (
    typeof fallback === 'string' ||
    typeof fallback === 'number' ||
    typeof fallback === 'boolean'
  )
    defaultText = String(fallback);
  else if (fallback !== undefined) return null;
  return {
    name,
    type,
    typed: rawType !== undefined,
    description: description ?? '',
    required: own(def, 'required') && def.required === true,
    defaultText,
    optionsText: Array.isArray(options) ? options.join('\n') : '',
    minText: typeof min === 'number' ? String(min) : '',
    maxText: typeof max === 'number' ? String(max) : '',
  };
}

export function readTriggerInputRows(
  inputs: Readonly<Record<string, unknown>> | undefined,
): readonly TriggerInputRow[] | null {
  if (inputs === undefined) return [];
  const rows: TriggerInputRow[] = [];
  for (const [name, def] of Object.entries(inputs)) {
    const row = rowOf(name, def);
    if (row === null) return null;
    rows.push(row);
  }
  const written = writeTriggerInputRows(rows) ?? {};
  return sortedJson(written) === sortedJson(inputs) ? rows : null;
}

export function defaultChoiceIndex(
  row: TriggerInputRow,
  resolveModel?: ModelChoiceResolver,
): number {
  const choices = choicesOf(row);
  if (row.defaultText === '') return -1;
  const exact = choices.indexOf(row.defaultText);
  if (exact !== -1 || row.name !== MODEL_INPUT || resolveModel === undefined)
    return exact;
  const model = resolveModel(row.defaultText);
  return model === null
    ? -1
    : choices.findIndex((choice) => resolveModel(choice) === model);
}

export function triggerInputRowProblems(
  rows: readonly TriggerInputRow[],
  resolveModel?: ModelChoiceResolver,
): readonly (string | null)[] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  return rows.map((row) => {
    if (row.name.trim() === '') return TRIGGER_INPUT_REFUSALS.nameBlank;
    if (!NAME_PATTERN.test(row.name))
      return TRIGGER_INPUT_REFUSALS.namePattern(row.name);
    if ((counts.get(row.name) ?? 0) > 1)
      return TRIGGER_INPUT_REFUSALS.nameDuplicate(row.name);
    if (row.type === 'choice') {
      const choices = choicesOf(row);
      if (choices.length === 0)
        return TRIGGER_INPUT_REFUSALS.choicesNeeded(row.name);
      if (new Set(choices).size !== choices.length)
        return TRIGGER_INPUT_REFUSALS.choiceDuplicate(row.name);
      if (row.name === MODEL_INPUT && resolveModel !== undefined) {
        const models: string[] = [];
        for (const choice of choices) {
          const model = resolveModel(choice);
          if (model === null)
            return TRIGGER_INPUT_REFUSALS.modelAliasUnknown(choice);
          models.push(model);
        }
        if (new Set(models).size !== models.length)
          return TRIGGER_INPUT_REFUSALS.modelChoiceDuplicate(row.name);
        if (row.defaultText !== '') {
          const fallback = resolveModel(row.defaultText);
          if (fallback === null)
            return TRIGGER_INPUT_REFUSALS.modelAliasUnknown(row.defaultText);
          if (!models.includes(fallback))
            return TRIGGER_INPUT_REFUSALS.defaultChoice(row.name);
        }
      } else if (row.defaultText !== '' && !choices.includes(row.defaultText))
        return TRIGGER_INPUT_REFUSALS.defaultChoice(row.name);
    }
    if (
      row.name === MODEL_INPUT &&
      resolveModel !== undefined &&
      row.type === 'string' &&
      row.defaultText !== '' &&
      resolveModel(row.defaultText) === null
    )
      return TRIGGER_INPUT_REFUSALS.modelAliasUnknown(row.defaultText);
    if (row.type === 'number') {
      const min = finite(row.minText);
      const max = finite(row.maxText);
      if (row.minText.trim() !== '' && min === null)
        return TRIGGER_INPUT_REFUSALS.numberBound(row.name, 'minimum');
      if (row.maxText.trim() !== '' && max === null)
        return TRIGGER_INPUT_REFUSALS.numberBound(row.name, 'maximum');
      if (min !== null && max !== null && min > max)
        return TRIGGER_INPUT_REFUSALS.bounds(row.name);
      const fallback = finite(row.defaultText);
      if (row.defaultText !== '' && fallback === null)
        return TRIGGER_INPUT_REFUSALS.defaultNumber(row.name);
      if (
        fallback !== null &&
        ((min !== null && fallback < min) || (max !== null && fallback > max))
      )
        return TRIGGER_INPUT_REFUSALS.defaultBounds(row.name);
    }
    if (row.type === 'json' && row.defaultText !== '') {
      const parsed = parseJson(row.defaultText);
      if (parsed === null || !isJsonInputValue(parsed.value))
        return TRIGGER_INPUT_REFUSALS.defaultJson(row.name);
    }
    return null;
  });
}

export function triggerInputRowsWrite(
  rows: readonly TriggerInputRow[],
  inputs: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return (
    sortedJson(writeTriggerInputRows(rows) ?? {}) === sortedJson(inputs ?? {})
  );
}

export function triggerInputsKey(
  inputs: Readonly<Record<string, unknown>> | undefined,
): string {
  return sortedJson(inputs ?? {});
}

export interface TriggerInputRowsDraft {
  readonly rows: readonly TriggerInputRow[];
  readonly base: string;
}
