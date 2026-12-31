import * as yaml from 'js-yaml';
import {
  interpolateExpression,
  TEMPLATE_EXPRESSION_PATTERN,
} from './expression-evaluator';
import { literalSendInputs } from './host-send-agent-message';
import { parsePipelineText } from './parse-pipeline';
import type { NormalizedStep } from '../types/pipeline';
import {
  JSON_START,
  isJson,
  isJsonData,
  keepsWrittenSettings,
  type TextPart,
} from './json-setting-places';

type ExpressionContext = Parameters<typeof interpolateExpression>[1];

type ChildStepInput = 'pipeline_yaml' | 'inputs';
type ChildTextKind = ChildStepInput | 'maybe_pipeline_yaml' | 'maybe_inputs';

export type ChildTextReader = (
  kind: ChildTextKind,
  input?: string,
) => string | undefined;

interface TextSource {
  readonly context: ExpressionContext;
  readonly passedOn?: ChildTextReader;
}

const MAYBE = {
  pipeline_yaml: 'maybe_pipeline_yaml',
  inputs: 'maybe_inputs',
  maybe_pipeline_yaml: 'maybe_pipeline_yaml',
  maybe_inputs: 'maybe_inputs',
} as const satisfies Record<ChildTextKind, ChildTextKind>;
const ONE_INPUT =
  /^\$\{\{\s*inputs(?:\.[\w-]+|\[\s*(?:'[^']*'|"[^"]*")\s*\])\s*\}\}$/;
const RUN_PIPELINE = 'builtin/run-pipeline';
const UNQUOTED = '\0';
const DOLLAR = "${{ '$' }}";
const VALUE_MAPS: ReadonlySet<string> = new Set(['with', 'env', 'outputs']);
const TEXT_SETTINGS: ReadonlySet<string> = new Set([
  'run',
  'if',
  'name',
  'description',
]);
const BLOCK_SETTINGS: ReadonlySet<string> = new Set([
  ...Array.from(VALUE_MAPS),
  'jobs',
  'steps',
  'strategy',
  'defaults',
  'target',
]);
const JOB_TEMPLATES: ReadonlySet<string> = new Set([
  'run',
  'max_iterations',
  'continue_on_error',
]);
const JSON_STRING = /("(?:[^"\\]|\\[\s\S])*")/;
const NO_SETTINGS_LINE = /^(?:---)?\s*(?:#.*)?$/;
const SPARE_SIZE = 100_000;
const JOBS_SETTING = /(?:^|[{,])[ \t]*(["']?)jobs\1[ \t]*:/m;
const TYPED_SCALAR =
  /^(?:[-+]?[.\d][\w.+-]*|true|True|TRUE|false|False|FALSE)$/;
const NULL_SCALARS: ReadonlySet<string> = new Set([
  '',
  '~',
  'null',
  'Null',
  'NULL',
]);

function blockRefusal(setting: string | undefined): Error {
  return new Error(
    `An expression can't fill in ${setting === undefined ? 'a list entry' : `"${setting}"`} of a child workflow with settings. Write them in the child workflow, or take the whole child workflow from one expression.`,
  );
}

function startRefusal(): Error {
  return new Error(
    "Several expressions can't make up a child workflow or JSON together when its start comes from one of them. Write the start in the child workflow, or take the whole text from one expression.",
  );
}

function settingRefusal(): Error {
  return new Error(
    "A value can't add or change settings in JSON text that is inside other JSON. Write the settings there, or take the whole JSON text from one expression.",
  );
}

function typedScalar(text: string): string | number | boolean | null {
  const trimmed = text.trim();
  if (NULL_SCALARS.has(trimmed)) return null;
  if (!TYPED_SCALAR.test(trimmed)) return text;
  const value = yaml.load(trimmed, { schema: yaml.JSON_SCHEMA });
  return typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
    ? value
    : text;
}

function listOrBlock(text: string): object | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    const value = yaml.load(text, { schema: yaml.JSON_SCHEMA });
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

function isLargerThan(value: unknown, limit: number): boolean {
  let left = limit;
  const rest: unknown[] = [value];
  while (rest.length > 0) {
    const part = rest.pop();
    left -= typeof part === 'string' ? part.length + 1 : 1;
    if (left < 0) return true;
    if (typeof part !== 'object' || part === null) continue;
    for (const [name, entry] of Object.entries(part)) {
      if (!Array.isArray(part)) left -= name.length;
      rest.push(entry);
    }
  }
  return false;
}

function isPlainList(value: object): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry !== 'object' || entry === null)
  );
}

function unusedWord(template: string): string {
  const used = new Set(
    Array.from(template.matchAll(/fill\d+x/g), ([word]) => word),
  );
  let count = 0;
  while (used.has(`fill${String(count)}x`)) count += 1;
  return `fill${String(count)}x`;
}

interface MarkedTemplate {
  readonly text: string;
  readonly marker: string;
  readonly isOneExpression: boolean;
  readonly replace: (
    text: string,
    replacement: (expression: string, word: string) => string,
  ) => string;
  readonly fill: (text: string) => string;
}

function markExpressions(
  template: string,
  context: ExpressionContext = {},
): MarkedTemplate | undefined {
  if (template.search(TEMPLATE_EXPRESSION_PATTERN) === -1) return undefined;
  const expressions: string[] = [];
  const marker = unusedWord(template);
  const text = template.replace(TEMPLATE_EXPRESSION_PATTERN, (expression) => {
    expressions.push(expression);
    return `${marker}${String(expressions.length - 1)}e`;
  });
  const replace: MarkedTemplate['replace'] = (part, replacement) => {
    const [before = '', ...rest] = part.split(marker);
    return (
      before +
      rest
        .map((piece) => {
          const end = piece.indexOf('e');
          return (
            replacement(
              expressions[Number(piece.slice(0, end))] ?? '',
              `${marker}${piece.slice(0, end + 1)}`,
            ) + piece.slice(end + 1)
          );
        })
        .join('')
    );
  };
  return {
    text,
    marker,
    isOneExpression: text.trim() === `${marker}0e`,
    replace,
    fill: (part) =>
      replace(part, (expression) => interpolateExpression(expression, context)),
  };
}

function fillWhole(
  marked: MarkedTemplate,
  kind: ChildTextKind,
  { context, passedOn }: TextSource,
): string {
  const given = passedOn && context.inputs;
  if (!passedOn || typeof given !== 'object' || given === null)
    return marked.fill(marked.text);
  return marked.replace(marked.text, (expression) => {
    const from = ONE_INPUT.test(expression) ? kind : MAYBE[kind];
    const inputs = Object.defineProperties(
      {},
      Object.fromEntries(
        Object.keys(given).map((name) => [
          name,
          {
            enumerable: true,
            get: (): unknown =>
              passedOn(from, name) ?? Reflect.get(given, name),
          },
        ]),
      ),
    );
    const withPassedOn: ExpressionContext = new Proxy(context, {
      get: (target, name): unknown =>
        name === 'inputs' ? inputs : Reflect.get(target, name),
    });
    return interpolateExpression(expression, withPassedOn);
  });
}

function readTemplate(marked: string, marker: string): unknown {
  const unquoted = new yaml.Type('!unquoted', {
    kind: 'scalar',
    resolve: (text: unknown): boolean =>
      typeof text === 'string' && text.includes(marker),
    construct: (text: string): string => `${UNQUOTED}${text}`,
  });
  try {
    return parsePipelineText(
      marked,
      yaml.JSON_SCHEMA.extend({ implicit: [unquoted] }),
    );
  } catch (error) {
    const reason =
      error instanceof yaml.YAMLException
        ? error.reason
        : error instanceof Error
          ? error.message
          : String(error);
    throw Object.assign(
      new Error(
        `A child workflow must be valid before its values are filled in. Write each expression as the value of its own setting, or take the whole child workflow from one expression. What's wrong: ${reason}`,
      ),
      { cause: error },
    );
  }
}

function parseInputsJson(
  text: string,
  onSetting: (name: string) => void,
): void {
  try {
    JSON.parse(text, (name, value: unknown) => {
      onSetting(name);
      return value;
    });
  } catch (error) {
    throw Object.assign(
      new Error(
        'The inputs of a child workflow must be valid JSON before their values are filled in. Put quotes around text that holds an expression, or take the whole of "inputs" from one expression.',
      ),
      { cause: error },
    );
  }
}

function oneJsonValue(expression: string, text: string): string {
  try {
    JSON.parse(text);
    return text;
  } catch (error) {
    throw Object.assign(
      new Error(
        `An unquoted expression in the inputs of a child workflow must be one JSON value, and ${expression} isn't. Put quotes around it, or use toJson().`,
      ),
      { cause: error },
    );
  }
}

function jsonEntries(expression: string, text: string): string {
  return isJson(`[${text}]`) ? text : oneJsonValue(expression, text);
}

function fillJson(
  marked: MarkedTemplate,
  source: TextSource,
  fillUnquotedWord = marked.fill,
  readUnquoted = oneJsonValue,
): string {
  const { text, marker, replace } = marked;
  const fillParts = (
    fillString: (json: string) => string,
    fillUnquoted: (expression: string, word: string) => string,
  ): string =>
    text
      .split(JSON_STRING)
      .map((part, index) => {
        if (!part.includes(marker)) return part;
        return index % 2 === 1 ? fillString(part) : replace(part, fillUnquoted);
      })
      .join('');

  let isNameFilled = false;
  parseInputsJson(
    fillParts(
      (json) => json,
      (_expression, word) => JSON.stringify(word),
    ),
    (name) => {
      isNameFilled ||= name.includes(marker);
    },
  );
  if (isNameFilled)
    throw new Error(
      "An expression can't name an input of a child workflow. Write the name in the step.",
    );
  return fillParts(
    (json) =>
      JSON.stringify(
        fillMaybeWorkflow(
          replace(String(JSON.parse(json)), (expression) => expression),
          source,
        ),
      ),
    (expression, word) => readUnquoted(expression, fillUnquotedWord(word)),
  );
}

function fillChildInputs(template: string, source: TextSource): string {
  const marked = markExpressions(template, source.context);
  if (!marked) return template;
  return marked.isOneExpression
    ? fillWhole(marked, 'inputs', source)
    : fillJson(marked, source);
}

function comesFromOneValue(
  marked: MarkedTemplate,
  isWhole: (value: string) => boolean,
): boolean {
  const values: string[] = [];
  marked.replace(marked.text, (_expression, word) => {
    values.push(marked.fill(word));
    return word;
  });
  const [value = '', ...others] = values.filter((text) => text.trim() !== '');
  const isRestEmpty = marked
    .replace(marked.text, () => '')
    .split(/\r\n|\r|\n/)
    .every((line) => NO_SETTINGS_LINE.test(line));
  return isRestEmpty && others.length === 0 && isWhole(value);
}

function fillMaybeJson(marked: MarkedTemplate, source: TextSource): string {
  if (!JSON_START.test(marked.text)) {
    const filled = marked.fill(marked.text);
    if (isJsonData(filled) && !comesFromOneValue(marked, isJsonData))
      throw startRefusal();
    return filled;
  }
  try {
    return fillJson(marked, source);
  } catch (error) {
    const filled = marked.fill(marked.text);
    if (isJson(filled)) throw error;
    return filled;
  }
}

function asText(value: string): string {
  return value.replace(/\$\{\{/g, () => `${DOLLAR}{{`);
}

function isFilledIn(template: string): boolean {
  return Array.from(template.matchAll(TEMPLATE_EXPRESSION_PATTERN)).every(
    ([expression]) => expression === DOLLAR,
  );
}

function fillChildText(
  kind: ChildTextKind,
  template: string,
  source: TextSource,
): string {
  return isFilledIn(template)
    ? interpolateExpression(template, source.context)
    : CHILD_TEXT_FILLS[kind](template, source);
}

interface Step {
  readonly kind?: 'run_pipeline' | 'project_action';
  readonly literalInputs: ReadonlySet<string>;
}

interface Place {
  readonly key?: string;
  readonly parent?: string;
  readonly inJobs: boolean;
  readonly inMatrix: boolean;
  readonly step?: Step;
}

function isEvaluatedByChild(place: Place): boolean {
  const { key, parent, inJobs, inMatrix, step } = place;
  if (key === undefined) return false;
  if (parent === 'target' || parent === 'worktree') return true;
  if (!inJobs) return false;
  if (inMatrix) return parent === 'strategy' || parent === 'matrix';
  if (parent === 'with') return !step?.literalInputs.has(key);
  return (
    parent === 'env' ||
    parent === 'outputs' ||
    JOB_TEMPLATES.has(key) ||
    (key === 'name' && parent !== 'steps')
  );
}

function stepTextKind({ key, parent, step }: Place): ChildTextKind | undefined {
  if (parent !== 'with' || step?.kind === undefined) return undefined;
  const childInput = childStepInput(key);
  if (step.kind === 'run_pipeline') return childInput;
  return MAYBE[childInput ?? 'pipeline_yaml'];
}

function fillInlineChildWorkflow(template: string, source: TextSource): string {
  const marked = markExpressions(template, source.context);
  if (!marked) return template;
  if (marked.isOneExpression) return fillWhole(marked, 'pipeline_yaml', source);
  const { marker } = marked;

  const fillSetting = (written: string, place: Place): unknown => {
    const { key, parent, inMatrix } = place;
    if (!written.includes(marker)) return written;
    const isUnquoted = written.startsWith(UNQUOTED);
    const text = isUnquoted ? written.slice(UNQUOTED.length) : written;
    const kind = stepTextKind(place);
    const filled = kind
      ? fillChildText(
          kind,
          marked.replace(text, (expression) => expression),
          source,
        )
      : marked.fill(text);
    if (childStepInput(kind)) return filled;
    const isValue = parent !== undefined && VALUE_MAPS.has(parent);
    if (!inMatrix && !isValue && key !== undefined && BLOCK_SETTINGS.has(key)) {
      if (typedScalar(filled) === null) return null;
      throw blockRefusal(key);
    }
    if (!isUnquoted) return filled;
    if (isValue || (key !== undefined && TEXT_SETTINGS.has(key)))
      return typedScalar(filled);
    const data = listOrBlock(filled);
    if (data === undefined) return typedScalar(filled);
    if (!inMatrix && !isPlainList(data)) throw blockRefusal(key);
    if (isLargerThan(data, SPARE_SIZE + 2 * filled.length))
      throw new Error(
        `The value for ${key === undefined ? 'a list entry' : `"${key}"`} of a child workflow is too large once its YAML aliases are filled in.`,
      );
    return data;
  };

  const fillText = (written: string, place: Place): unknown => {
    const filled = fillSetting(written, place);
    return typeof filled === 'string' &&
      written.includes(marker) &&
      isEvaluatedByChild(place)
      ? asText(filled)
      : filled;
  };

  const plainText = (written: unknown): unknown =>
    typeof written === 'string'
      ? marked.fill(
          written.startsWith(UNQUOTED)
            ? written.slice(UNQUOTED.length)
            : written,
        )
      : written;

  const readStep = (step: object, settings: unknown): Step => {
    const uses = plainText(Reflect.get(step, 'uses'));
    if (typeof uses !== 'string') return { literalInputs: new Set() };
    const literalText: unknown =
      typeof settings === 'object' && settings !== null
        ? plainText(Reflect.get(settings, 'literal_text'))
        : undefined;
    return {
      literalInputs: literalSendInputs(uses, literalText),
      ...(isRunPipelineStep({ uses })
        ? { kind: 'run_pipeline' }
        : isProjectAction({ uses }) && { kind: 'project_action' }),
    };
  };

  const fill = (value: unknown, place: Place): unknown => {
    if (typeof value === 'string') return fillText(value, place);
    const { key, parent, inJobs, inMatrix, step } = place;
    if (Array.isArray(value))
      return value.map((entry) =>
        fill(entry, { parent: key, inJobs, inMatrix }),
      );
    if (typeof value !== 'object' || value === null) return value;
    const owner = key ?? parent;
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]): [string, unknown] => {
        if (name.includes(marker))
          throw new Error(
            "An expression can't name a setting of a child workflow. Write the name in the child workflow.",
          );
        return [
          name,
          fill(entry, {
            key: name,
            parent: owner,
            inJobs: inJobs || (owner === undefined && name === 'jobs'),
            inMatrix: inMatrix || (owner === 'strategy' && name === 'matrix'),
            step: name === 'with' ? readStep(value, entry) : step,
          }),
        ];
      }),
    );
  };

  return JSON.stringify(
    fill(readTemplate(marked.text, marker), {
      inJobs: false,
      inMatrix: false,
    }),
  );
}

function isReadableWithout(marked: MarkedTemplate): boolean {
  return ['', '0', '{}'].some((value) => {
    try {
      parsePipelineText(marked.replace(marked.text, () => value));
      return true;
    } catch {
      return false;
    }
  });
}

export function hasExpression(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.search(TEMPLATE_EXPRESSION_PATTERN) !== -1
  );
}

export function readInlineChildWorkflow(
  template: string,
): ReturnType<typeof parsePipelineText> | undefined {
  const marked = markExpressions(template);
  if (!marked) return parsePipelineText(template);
  if (marked.replace(marked.text, () => '').trim() === '') return undefined;
  let written: unknown;
  try {
    written = readTemplate(marked.text, marked.marker);
  } catch (error) {
    if (isReadableWithout(marked)) return undefined;
    throw error;
  }
  const settings = JSON.stringify(written, (_name, value: unknown) =>
    typeof value === 'string' && value.startsWith(UNQUOTED)
      ? value.slice(UNQUOTED.length)
      : value,
  );
  return parsePipelineText(
    marked.replace(settings, (expression) =>
      JSON.stringify(expression).slice(1, -1),
    ),
  );
}

function isWorkflow(text: string, marker: string): boolean {
  try {
    const written = readTemplate(text, marker);
    return typeof written === 'object' && written !== null && 'jobs' in written;
  } catch {
    return false;
  }
}

function fillMaybeWorkflow(template: string, source: TextSource): string {
  const marked = markExpressions(template, source.context);
  if (!marked) return template;
  if (marked.isOneExpression)
    return fillWhole(marked, 'maybe_pipeline_yaml', source);
  const { text, marker } = marked;
  if (isWorkflow(text, marker))
    return fillInlineChildWorkflow(template, source);
  const filled = fillMaybeJson(marked, source);
  const isWhole = (value: string): boolean => isWorkflow(value, marker);
  if (isWhole(filled) && !comesFromOneValue(marked, isWhole)) {
    readTemplate(text, marker);
    throw startRefusal();
  }
  return filled;
}

function fillMaybeInputs(template: string, source: TextSource): string {
  const marked = markExpressions(template, source.context);
  if (!marked) return template;
  return marked.isOneExpression
    ? fillWhole(marked, 'maybe_inputs', source)
    : fillMaybeWorkflow(template, source);
}

function isSameData(filled: unknown, safe: unknown): boolean {
  if (typeof safe !== 'object' || safe === null) return Object.is(filled, safe);
  if (
    typeof filled !== 'object' ||
    filled === null ||
    Array.isArray(filled) !== Array.isArray(safe)
  )
    return false;
  const filledEntries: [string, unknown][] = Object.entries(filled);
  const safeEntries: [string, unknown][] = Object.entries(safe);
  return (
    filledEntries.length === safeEntries.length &&
    safeEntries.every(([name, value], index) => {
      const [filledName, filledValue] = filledEntries[index] ?? [];
      return filledName === name && isSameData(filledValue, value);
    })
  );
}

function isSameWorkflow(filled: string, safe: string): boolean {
  try {
    return isSameData(
      readTemplate(filled, UNQUOTED),
      readTemplate(safe, UNQUOTED),
    );
  } catch {
    return false;
  }
}

function holdsWorkflow(text: string, marker: string): boolean {
  if (isWorkflow(text, marker)) return true;
  if (!JSON_START.test(text)) return false;
  try {
    return text
      .split(JSON_STRING)
      .some(
        (part, index) =>
          index % 2 === 1 &&
          part.includes(marker) &&
          holdsWorkflow(String(JSON.parse(part)), marker),
      );
  } catch {
    return false;
  }
}

function unescapeOnce(text: string): string {
  try {
    return String(JSON.parse(`"${text}"`));
  } catch {
    return text;
  }
}

function hasSameSettings(
  marked: MarkedTemplate,
  source: TextSource,
  written: string,
  filled: string,
  safe: string,
  fillUnquoted = marked.fill,
): boolean {
  if (!isJson(filled)) return false;
  const filledParts = filled.split(JSON_STRING);
  const safeParts = safe.split(JSON_STRING);
  const writtenParts = written
    .split(JSON_STRING)
    .map((part, index) => (index % 2 === 0 ? fillUnquoted(part) : part))
    .join('')
    .split(JSON_STRING);
  const fillInside = (part: string): string =>
    marked.replace(part, (_expression, word) =>
      unescapeOnce(fillUnquoted(word)),
    );
  const isSameInside = (
    inWritten: string,
    inFilled: string,
    inSafe: string,
  ): boolean => {
    const isSame = (safeText: string): boolean =>
      hasSameSettings(
        marked,
        source,
        inWritten,
        inFilled,
        safeText,
        fillInside,
      );
    if (isJson(inSafe)) return isSame(inSafe);
    if (!isJson(inFilled)) return true;
    try {
      if (!isJson(marked.replace(inWritten, () => '0')))
        return isSame(fillEachString(marked, inWritten, fillInside));
      return isSame(
        fillJson(
          { ...marked, text: inWritten },
          source,
          fillInside,
          jsonEntries,
        ),
      );
    } catch {
      return false;
    }
  };
  return (
    filledParts.length === safeParts.length &&
    writtenParts.length === safeParts.length &&
    safeParts.every((safePart, index) => {
      const filledPart = filledParts[index] ?? '';
      const writtenPart = writtenParts[index] ?? '';
      if (filledPart === safePart) return true;
      if (index % 2 === 0 || !writtenPart.includes(marked.marker)) return false;
      const [inWritten, inFilled, inSafe] = [
        writtenPart,
        filledPart,
        safePart,
      ].map((part) => String(JSON.parse(part)));
      if (inFilled === inSafe) return true;
      if (isWorkflow(inWritten, marked.marker))
        return isSameWorkflow(inFilled, inSafe);
      if (JSON_START.test(inWritten))
        return isSameInside(inWritten, inFilled, inSafe);
      return (
        !isJsonData(inFilled) ||
        comesFromOneValue(
          { ...marked, text: inWritten, fill: fillInside },
          isJsonData,
        )
      );
    })
  );
}

function endsInsideString(text: string): boolean {
  return text
    .split(JSON_STRING)
    .some((part, index) => index % 2 === 0 && part.includes('"'));
}

function fillStart(marked: MarkedTemplate): MarkedTemplate {
  let { text } = marked;
  while (!JSON_START.test(text) && text.includes(marked.marker)) {
    let isStart = true;
    text = marked.replace(text, (_expression, word) => {
      if (!isStart) return word;
      isStart = false;
      const value = marked.fill(word);
      if (
        value.includes(marked.marker) ||
        value.includes('${{') ||
        endsInsideString(value)
      )
        throw startRefusal();
      return value;
    });
  }
  return { ...marked, text };
}

function fillEachString(
  marked: MarkedTemplate,
  text: string,
  fillUnquoted = marked.fill,
  readPiece = (piece: string): string => piece,
): string {
  return text
    .split(JSON_STRING)
    .map((part, index) => {
      if (index % 2 === 0) {
        const piece = fillUnquoted(part);
        if (endsInsideString(readPiece(piece))) throw startRefusal();
        return piece;
      }
      if (!part.includes(marked.marker)) return part;
      const inside = String(JSON.parse(part));
      return JSON.stringify(
        JSON_START.test(inside)
          ? fillEachString(marked, inside, marked.fill, (piece) =>
              unescapeOnce(readPiece(piece)),
            )
          : marked.fill(inside),
      );
    })
    .join('');
}

function keepsEachString(
  marked: MarkedTemplate,
  source: TextSource,
  filled: string,
): boolean {
  try {
    const safe = fillEachString(marked, marked.text);
    return hasSameSettings(marked, source, marked.text, filled, safe);
  } catch {
    return false;
  }
}

function keepsEachSetting(marked: MarkedTemplate): boolean {
  const { text } = marked;
  const parts: TextPart[] = [];
  let end = 0;
  marked.replace(text, (_expression, word) => {
    const start = text.indexOf(word, end);
    parts.push(
      { text: text.slice(end, start), isValue: false },
      { text: marked.fill(word), isValue: true },
    );
    end = start + word.length;
    return word;
  });
  return keepsWrittenSettings([
    ...parts,
    { text: text.slice(end), isValue: false },
  ]);
}

function breaksInnerJson(
  marked: MarkedTemplate,
  text: string,
  fill = marked.fill,
  fillSafe = marked.fill,
): boolean {
  return text.split(JSON_STRING).some((part, index) => {
    if (index % 2 === 0 || !part.includes(marked.marker)) return false;
    const inside = String(JSON.parse(part));
    const fillInside = (word: string): string => unescapeOnce(fill(word));
    const filled = marked.replace(inside, (_expression, word) =>
      fillInside(word),
    );
    const safe = marked.replace(inside, (_expression, word) => fillSafe(word));
    return (
      isJsonData(filled) &&
      (!isJson(safe) ||
        breaksInnerJson(marked, inside, fillInside, (word) =>
          unescapeOnce(fillSafe(word)),
        ))
    );
  });
}

export function interpolateKeptText(
  template: string,
  context: ExpressionContext,
): string {
  const whole = markExpressions(template, context);
  if (!whole || whole.isOneExpression || isFilledIn(template))
    return interpolateExpression(template, context);
  const { marker } = whole;
  const filled = whole.fill(whole.text);
  if (isWorkflow(whole.text, marker)) {
    const safe = fillInlineChildWorkflow(template, { context });
    return isSameWorkflow(filled, safe) ? filled : safe;
  }
  if (JOBS_SETTING.test(whole.text) && isWorkflow(filled, UNQUOTED))
    readTemplate(whole.text, marker);
  if (
    !JSON_START.test(whole.text) &&
    (!isJsonData(filled) || comesFromOneValue(whole, isJsonData))
  )
    return filled;
  const marked = fillStart(whole);
  const { text } = marked;
  let safe: string;
  try {
    safe = fillJson(marked, { context }, marked.fill, jsonEntries);
    if (!isJson(safe) && !isJson(filled)) return filled;
    if (
      hasSameSettings(marked, { context }, text, filled, safe) &&
      keepsEachSetting(whole)
    )
      return filled;
  } catch (error) {
    if (!isJson(filled)) return filled;
    const written = marked.replace(text, () => '0');
    const isSplit =
      isJson(written) &&
      (holdsWorkflow(text, marker) ||
        written.split(JSON_STRING).length !== filled.split(JSON_STRING).length);
    if (
      isSplit ||
      !keepsEachString(marked, { context }, filled) ||
      !keepsEachSetting(whole)
    )
      throw error;
    return filled;
  }
  if (isJson(filled) && (!isJson(safe) || breaksInnerJson(marked, text)))
    throw settingRefusal();
  return safe;
}

export function interpolateActionInput(
  template: string,
  context: ExpressionContext,
): string {
  return interpolateKeptText(template, context);
}

const CHILD_TEXT_FILLS: Readonly<
  Record<ChildTextKind, (template: string, source: TextSource) => string>
> = {
  pipeline_yaml: fillInlineChildWorkflow,
  inputs: fillChildInputs,
  maybe_pipeline_yaml: fillMaybeWorkflow,
  maybe_inputs: fillMaybeInputs,
};

function childStepInput(name: string | undefined): ChildStepInput | undefined {
  return name === 'pipeline_yaml' || name === 'inputs' ? name : undefined;
}

function isRunPipelineStep(step: { readonly uses?: string }): boolean {
  return step.uses === RUN_PIPELINE;
}

export function isProjectAction(step: { readonly uses?: string }): boolean {
  return step.uses !== undefined && !step.uses.startsWith('builtin/');
}

export function interpolateStepInput(
  step: { readonly uses?: string },
  name: string,
  value: string,
  context: ExpressionContext,
  passedOn?: ChildTextReader,
): string {
  const childInput = isRunPipelineStep(step) ? childStepInput(name) : undefined;
  if (childInput)
    return fillChildText(childInput, value, { context, passedOn });
  return isProjectAction(step)
    ? interpolateActionInput(value, context)
    : interpolateExpression(value, context);
}

export function childStepInputReader(
  step: Pick<NormalizedStep, 'with'>,
  context: ExpressionContext,
  passedOn?: ChildTextReader,
): ChildTextReader {
  const read = new Map<string, string>();
  return (kind, input = kind) => {
    const template = step.with?.[input];
    if (typeof template !== 'string') return undefined;
    const key = `${kind} ${input}`;
    const text =
      read.get(key) ?? fillChildText(kind, template, { context, passedOn });
    read.set(key, text);
    return text;
  };
}
