/**
 * The step conditions the designer's Settings tab reads and writes
 * (CAN-7836 phase 02): a simple rule, an entry filter, or both, and nothing
 * else. Every form here is canonical: a condition reads as a rule or an entry
 * filter only when writing what was read gives back exactly the same text,
 * so a condition the person doesn't change is never rewritten. Anything else
 * is raw text, which the designer keeps as written.
 */
import type { WorkflowManualEntry } from './workflow-designer-trigger';

/** The comparisons the rule builder offers. */
export type WorkflowRuleOperator =
  | 'is'
  | 'is-not'
  | 'contains'
  | 'greater-than';

/**
 * `[value] [operator] [literal]`. `value` is a reference the executor
 * resolves: `inputs.<name>`, `steps.<id>.outputs.<name>` or
 * `needs.<job>.outputs.<name>`.
 */
export interface WorkflowRule {
  readonly value: string;
  readonly operator: WorkflowRuleOperator;
  readonly literal: string;
}

/** What a condition holds besides an entry filter. */
export type WorkflowConditionRest =
  | { readonly kind: 'none' }
  | { readonly kind: 'rule'; readonly rule: WorkflowRule }
  | { readonly kind: 'text'; readonly text: string };

/**
 * A step condition as Settings shows it: the entries it runs from (null when
 * it doesn't filter on them), and the rest.
 */
export interface WorkflowConditionView {
  readonly entries: readonly WorkflowManualEntry[] | null;
  readonly rest: WorkflowConditionRest;
  /** The run-context root its entry filter reads, kept when rewriting. */
  readonly root?: string;
}

// A property name the executor's tokenizer reads as a name: `true`, `false`
// and `null` are literals there, so `inputs.true` doesn't parse.
const IDENTIFIER =
  '(?!(?:true|false|null)(?![A-Za-z0-9_]))[A-Za-z_][A-Za-z0-9_]*';
const VALUE = new RegExp(
  `^(?:inputs\\.${IDENTIFIER}|steps\\.${IDENTIFIER}\\.outputs\\.${IDENTIFIER}|needs\\.${IDENTIFIER}\\.outputs\\.${IDENTIFIER})$`,
);
const NUMBER = /^\d+(?:\.\d+)?$/;
const TOKEN_WORD = /\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*/y;
const RULE_BINARY = /^(\S+) (==|!=|>) (.+)$/;
const RULE_CONTAINS = /^contains\((\S+), (.+)\)$/;

const TYPE_OF: Readonly<Record<WorkflowManualEntry, string>> = {
  run: 'dispatch',
  'approved-plan': 'plan_ready',
  'new-task': 'task_ready',
};
const ENTRY_OF: Readonly<Partial<Record<string, WorkflowManualEntry>>> = {
  dispatch: 'run',
  plan_ready: 'approved-plan',
  task_ready: 'new-task',
};
/** The entry an event type starts, only for the three it names. */
function entryOfType(type: string): WorkflowManualEntry | undefined {
  return Object.prototype.hasOwnProperty.call(ENTRY_OF, type)
    ? ENTRY_OF[type]
    : undefined;
}
const ENTRY_ORDER: readonly WorkflowManualEntry[] = [
  'run',
  'approved-plan',
  'new-task',
];

/**
 * A step's `if:` as the condition text Settings edits: `''` for none. YAML
 * can store a boolean or a number, which the executor honours as written,
 * so it reads as that text and an edit beside it keeps it.
 */
export function readStepCondition(condition: unknown): string {
  if (typeof condition === 'string') return condition;
  if (typeof condition === 'boolean' || typeof condition === 'number')
    return String(condition);
  return '';
}

type ConditionToken = {
  readonly kind:
    | 'operator'
    | 'open'
    | 'close'
    | 'open-bracket'
    | 'close-bracket'
    | 'dot'
    | 'comma'
    | 'literal'
    | 'identifier';
  readonly value: string;
  /** A quoted literal's text, with its escapes decoded as the executor does. */
  readonly text?: string;
};

/** `expression` as the executor's tokenizer reads it, or null where it throws. */
function conditionTokens(expression: string): ConditionToken[] | null {
  const tokens: ConditionToken[] = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression.charAt(index);
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    const pair = expression.slice(index, index + 2);
    if (['&&', '||', '==', '!=', '<=', '>='].includes(pair)) {
      tokens.push({ kind: 'operator', value: pair });
      index += 2;
      continue;
    }
    const single: Readonly<Record<string, ConditionToken['kind']>> = {
      '!': 'operator',
      '<': 'operator',
      '>': 'operator',
      '(': 'open',
      ')': 'close',
      '[': 'open-bracket',
      ']': 'close-bracket',
      '.': 'dot',
      ',': 'comma',
    };
    const kind = Object.prototype.hasOwnProperty.call(single, char)
      ? single[char]
      : undefined;
    if (kind !== undefined) {
      tokens.push({ kind, value: char });
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      let text = '';
      index += 1;
      while (index < expression.length && expression.charAt(index) !== char) {
        if (expression.charAt(index) === '\\') index += 1;
        text += expression.charAt(index);
        index += 1;
      }
      if (index >= expression.length) return null;
      tokens.push({ kind: 'literal', value: char, text });
      index += 1;
      continue;
    }
    TOKEN_WORD.lastIndex = index;
    const word = TOKEN_WORD.exec(expression)?.[0];
    if (word === undefined) return null;
    // Only these three words are literals: `constructor` and the like are
    // names, as the executor reads them.
    tokens.push({
      kind:
        /^\d/.test(word) ||
        word === 'true' ||
        word === 'false' ||
        word === 'null'
          ? 'literal'
          : 'identifier',
      value: word,
    });
    index += word.length;
  }
  return tokens;
}

/** How deep groups, calls, brackets and `!` may nest before parsing stops. */
const MAX_CONDITION_DEPTH = 200;

/**
 * Whether the executor parses `expression` as a condition: the grammar of
 * its expression evaluator (`||`, `&&`, equality, comparison, `!`, groups,
 * literals, function calls and property reads), checked without evaluating
 * anything. The job runner evaluates a step's `if:` as written, so a
 * `${{ }}` around it doesn't parse either. Nesting deeper than a fixed limit
 * doesn't count as parsing, so a crafted condition can't exhaust the stack.
 */
export function parsesAsCondition(expression: string): boolean {
  const tokens = conditionTokens(expression);
  if (tokens === null || tokens.length === 0) return false;
  let at = 0;
  let depth = 0;
  const take = (kind: ConditionToken['kind'], value?: string): boolean => {
    const token = tokens[at];
    if (token?.kind !== kind || (value !== undefined && token.value !== value))
      return false;
    at += 1;
    return true;
  };
  const nested = (read: () => boolean): boolean => {
    if (depth >= MAX_CONDITION_DEPTH) return false;
    depth += 1;
    try {
      return read();
    } finally {
      depth -= 1;
    }
  };
  const binary =
    (operators: readonly string[], next: () => boolean) => (): boolean => {
      if (!next()) return false;
      while (operators.some((operator) => take('operator', operator)))
        if (!next()) return false;
      return true;
    };
  const primary = (): boolean => {
    if (take('open')) return or() && take('close');
    if (take('literal')) return true;
    if (!take('identifier')) return false;
    if (take('open') && !take('close')) {
      do if (!or()) return false;
      while (take('comma'));
      if (!take('close')) return false;
    }
    for (;;) {
      if (take('dot')) {
        if (!take('identifier')) return false;
      } else if (take('open-bracket')) {
        if (!or() || !take('close-bracket')) return false;
      } else return true;
    }
  };
  const unary = (): boolean =>
    take('operator', '!') ? nested(unary) : primary();
  const relational = binary(['<=', '>=', '<', '>'], unary);
  const equality = binary(['==', '!='], relational);
  const and = binary(['&&'], equality);
  const orBody = binary(['||'], and);
  const or = (): boolean => nested(orBody);
  return or() && at === tokens.length;
}

/**
 * What an expression reads of the run context: its entry (`event_name`),
 * and the entries whose event data it reads. `unknown` when it reads the
 * context in a way that isn't spelled out: the context or its event data
 * whole, a key worked out while it runs, or text the executor can't read.
 * The guards treat `unknown` as reading anything (CAN-7836).
 */
export interface ContextUse {
  readonly eventName: boolean;
  readonly data: ReadonlySet<WorkflowManualEntry>;
  readonly unknown: boolean;
}

const NO_CONTEXT: ContextUse = {
  eventName: false,
  data: new Set(),
  unknown: false,
};

/**
 * What `expression` reads of the run context under one of `roots`. Only
 * static property reads count as known: `.key`, or `['key']` with a quoted
 * name. Anything else under a root is `unknown`. Text in a literal reads
 * nothing, and a name after a dot is a property, not a root.
 */
export function contextUse(
  expression: string,
  roots: readonly string[],
): ContextUse {
  const tokens = conditionTokens(expression);
  if (tokens === null)
    return { eventName: false, data: new Set(), unknown: true };
  let eventName = false;
  let unknown = false;
  const data = new Set<WorkflowManualEntry>();
  // A static key at `at`, as `.key` or `['key']`, and where it ends.
  const keyAt = (
    at: number,
  ): { readonly key: string; readonly next: number } | 'none' | 'computed' => {
    const first = tokens[at];
    const second = tokens[at + 1];
    if (first?.kind === 'dot')
      return second?.kind === 'identifier'
        ? { key: second.value, next: at + 2 }
        : 'computed';
    if (first?.kind !== 'open-bracket') return 'none';
    const third = tokens[at + 2];
    return second?.kind === 'literal' &&
      second.text !== undefined &&
      third?.kind === 'close-bracket'
      ? { key: second.text, next: at + 3 }
      : 'computed';
  };
  tokens.forEach((token, index) => {
    if (token.kind !== 'identifier') return;
    // A name after a dot is a property; one before `(` is a function.
    if (tokens[index - 1]?.kind === 'dot') return;
    if (tokens[index + 1]?.kind === 'open') return;
    if (token.value === 'env') {
      const envKey = keyAt(index + 1);
      if (
        envKey !== 'none' &&
        envKey !== 'computed' &&
        isBrandEventNameKey(envKey.key, roots)
      )
        eventName = true;
      return;
    }
    if (!roots.includes(token.value)) return;
    const first = keyAt(index + 1);
    if (first === 'none' || first === 'computed') {
      unknown = true;
      return;
    }
    if (first.key === 'event_name') {
      eventName = true;
      return;
    }
    if (first.key !== 'event') return;
    const second = keyAt(first.next);
    const entry =
      typeof second === 'object' ? entryOfType(second.key) : undefined;
    if (entry === undefined) unknown = true;
    else data.add(entry);
  });
  return { eventName, data, unknown };
}

/** Whether `condition` is always truthy without evaluating anything. */
function isAlwaysTrue(condition: unknown): boolean {
  if (condition === undefined || condition === null || condition === true)
    return true;
  if (typeof condition === 'number') return condition !== 0;
  if (typeof condition !== 'string') return false;
  if (condition.trim() === '') return true;
  return stripEnclosingParens(condition) === 'true';
}

/**
 * The gating condition beside an entry filter, or null when `condition`
 * always runs on its entries (absent, empty, `true`, or a pure entry filter).
 * Any non-null guard may keep a step or job from running, so guards must not
 * assume it already ran on entries without its event data (CAN-7836).
 */
export function conditionGuard(
  condition: unknown,
  roots: readonly string[],
): string | null {
  if (isAlwaysTrue(condition)) return null;
  if (typeof condition !== 'string') return String(condition);
  const filter = readEntryCondition(condition, roots);
  if (filter !== null) {
    if (filter.rest === null || isAlwaysTrue(filter.rest)) return null;
    return filter.rest.trim();
  }
  return condition.trim();
}

/** Whether `use` reads anything of the run context's entry or event data. */
export function readsContext(use: ContextUse): boolean {
  return use.eventName || use.unknown || use.data.size > 0;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;
const isSpace = (char: string): boolean => /\s/.test(char);

/**
 * The text of each `${{ }}` the executor interpolates in a step's `value`.
 * Its pattern is `${{\s*(.*?)\s*}}`: from an opening to the first `}}`
 * after it, with line breaks allowed only in the space around the
 * expression; where that fails, the next opening is tried. One pass: each
 * opening's closing, the space after it and the next line break are found
 * moving forward only.
 */
export function templateExpressions(value: string): readonly string[] {
  const found: string[] = [];
  let at = 0;
  let close = -1;
  let end = -1;
  let lineBreak = -1;
  for (;;) {
    const open = value.indexOf('${{', at);
    if (open < 0) return found;
    if (close < open + 3) {
      close = value.indexOf('}}', open + 3);
      // No opening after this one can close either.
      if (close < 0) return found;
      end = close;
      while (end > open + 3 && isSpace(value.charAt(end - 1))) end -= 1;
    }
    let start = open + 3;
    while (start < end && isSpace(value.charAt(start))) start += 1;
    // The first line break from `start`, scanned only once: what lies
    // before `lineBreak` was already found to hold none.
    if (lineBreak < start) lineBreak = start;
    while (lineBreak < end && !LINE_BREAK.test(value.charAt(lineBreak)))
      lineBreak += 1;
    if (lineBreak >= end) {
      found.push(value.slice(start, end));
      at = close + 2;
    } else at = open + 1;
  }
}

/**
 * The `with` keys the executor keeps unevaluated: a send step's text and
 * references when it sets `literal_text: true`.
 */
export function literalWithKeys(step: {
  readonly uses?: unknown;
  readonly with?: unknown;
}): ReadonlySet<string> {
  const inputs: unknown = step.with;
  const literal: unknown =
    typeof inputs === 'object' && inputs !== null && 'literal_text' in inputs
      ? inputs.literal_text
      : undefined;
  return step.uses === 'builtin/send-agent-message' &&
    (literal === true ||
      (typeof literal === 'string' && literal.trim().toLowerCase() === 'true'))
    ? new Set(['text', 'text_references'])
    : new Set();
}

const MAX_TEMPLATE_SCAN_NODES = 10_000;
const BRAND_EVENT_NAME_ENV = /\b([A-Za-z][A-Za-z0-9_]*)_EVENT_NAME\b/gi;

function isBrandEventNameKey(name: string, roots: readonly string[]): boolean {
  if (!name.toUpperCase().endsWith('_EVENT_NAME')) return false;
  const prefix = name
    .slice(0, -'_EVENT_NAME'.length)
    .replace(/_/g, '')
    .toLowerCase();
  if (prefix === '') return false;
  return roots.some((root) => root.toLowerCase() === prefix);
}

function textReadsEventNameEnv(
  text: string,
  roots: readonly string[],
): boolean {
  BRAND_EVENT_NAME_ENV.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BRAND_EVENT_NAME_ENV.exec(text)) !== null) {
    const prefix = (match[1] ?? '').replace(/_/g, '').toLowerCase();
    if (roots.some((root) => root.toLowerCase() === prefix)) return true;
  }
  return false;
}

/**
 * Iteratively collects `${{ }}` expressions from `value` without recursing on
 * the JS call stack. Returns `false` if the structure exceeds
 * `MAX_TEMPLATE_SCAN_NODES` so callers fail closed.
 */
function addTemplates(
  value: unknown,
  into: string[],
  envScan?: { readonly roots: readonly string[]; readsEventNameEnv: boolean },
): boolean {
  const stack: unknown[] = [value];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    visited += 1;
    if (visited > MAX_TEMPLATE_SCAN_NODES) return false;
    if (typeof item === 'string') {
      if (
        envScan !== undefined &&
        !envScan.readsEventNameEnv &&
        textReadsEventNameEnv(item, envScan.roots)
      )
        envScan.readsEventNameEnv = true;
      // One at a time: a spread of many matches would exceed the engine's
      // argument limit.
      for (const expression of templateExpressions(item)) into.push(expression);
      continue;
    }
    if (Array.isArray(item)) {
      for (let index = item.length - 1; index >= 0; index -= 1)
        stack.push(item[index]);
      continue;
    }
    if (typeof item === 'object' && item !== null) {
      const values = Object.values(item);
      for (let index = values.length - 1; index >= 0; index -= 1)
        stack.push(values[index]);
    }
  }
  return true;
}

const INTERPOLATED_STEP_FIELDS: ReadonlySet<string> = new Set([
  'run',
  'env',
  'with',
  'target',
]);

function scanStepTemplates(
  step: object,
  roots?: readonly string[],
): {
  readonly expressions: readonly string[];
  readonly truncated: boolean;
  readonly readsEventNameEnv: boolean;
} {
  const found: string[] = [];
  const envScan =
    roots !== undefined ? { roots, readsEventNameEnv: false } : undefined;
  let truncated = false;
  const literal = literalWithKeys(step);
  for (const [key, field] of Object.entries(step)) {
    if (!INTERPOLATED_STEP_FIELDS.has(key)) continue;
    const value: unknown = field;
    if (key === 'with' && typeof value === 'object' && value !== null) {
      for (const [input, inputValue] of Object.entries(value)) {
        if (literal.has(input)) continue;
        if (!addTemplates(inputValue, found, envScan)) {
          truncated = true;
          return {
            expressions: found,
            truncated,
            readsEventNameEnv: envScan?.readsEventNameEnv ?? false,
          };
        }
      }
    } else if (!addTemplates(value, found, envScan)) {
      truncated = true;
      return {
        expressions: found,
        truncated,
        readsEventNameEnv: envScan?.readsEventNameEnv ?? false,
      };
    }
  }
  return {
    expressions: found,
    truncated,
    readsEventNameEnv: envScan?.readsEventNameEnv ?? false,
  };
}

/**
 * The `${{ }}` expressions the executor interpolates in a step (`run`, `env`,
 * `with` minus a send step's literal text, and `target`). Fields such as
 * `working_directory`, `name`, `id`, and `uses` stay literal, and `if` is
 * evaluated whole.
 */
export function stepTemplates(step: object): readonly string[] {
  return scanStepTemplates(step).expressions;
}

interface JobEnvSummary {
  readonly combined: ContextUse;
  readonly eventNameCount: number;
  readonly unknownCount: number;
  readonly dataCounts: Readonly<Record<WorkflowManualEntry, number>>;
  /** Only keys whose templates read the run context. */
  readonly byKey: ReadonlyMap<string, ContextUse>;
}

const EMPTY_JOB_ENV: JobEnvSummary = {
  combined: NO_CONTEXT,
  eventNameCount: 0,
  unknownCount: 0,
  dataCounts: { run: 0, 'approved-plan': 0, 'new-task': 0 },
  byKey: new Map(),
};

/** What a job's `env` reads, scanned once per job and roots. */
const JOB_ENV_USE = new WeakMap<object, Map<string, JobEnvSummary>>();

function jobEnvSummary(env: unknown, roots: readonly string[]): JobEnvSummary {
  if (typeof env !== 'object' || env === null || Array.isArray(env))
    return EMPTY_JOB_ENV;
  const rootsKey = roots.join('\n');
  const byRoots = JOB_ENV_USE.get(env) ?? new Map<string, JobEnvSummary>();
  JOB_ENV_USE.set(env, byRoots);
  const cached = byRoots.get(rootsKey);
  if (cached !== undefined) return cached;
  const byKey = new Map<string, ContextUse>();
  let eventNameCount = 0;
  let unknownCount = 0;
  const dataCounts: Record<WorkflowManualEntry, number> = {
    run: 0,
    'approved-plan': 0,
    'new-task': 0,
  };
  for (const [key, value] of Object.entries(env)) {
    const expressions: string[] = [];
    const complete = addTemplates(value, expressions);
    if (complete && expressions.length === 0) continue;
    const uses = expressions.map((text) => contextUse(text, roots));
    if (!complete)
      uses.push({ eventName: false, data: new Set(), unknown: true });
    const use = combinedUse(uses);
    if (!readsContext(use)) continue;
    byKey.set(key, use);
    if (use.eventName) eventNameCount += 1;
    if (use.unknown) unknownCount += 1;
    for (const entry of use.data) dataCounts[entry] += 1;
  }
  const summary: JobEnvSummary =
    byKey.size === 0
      ? EMPTY_JOB_ENV
      : {
          combined: useFromCounts(eventNameCount, unknownCount, dataCounts),
          eventNameCount,
          unknownCount,
          dataCounts,
          byKey,
        };
  byRoots.set(rootsKey, summary);
  return summary;
}

function useFromCounts(
  eventNameCount: number,
  unknownCount: number,
  dataCounts: Readonly<Record<WorkflowManualEntry, number>>,
): ContextUse {
  const data = new Set<WorkflowManualEntry>();
  for (const entry of ENTRY_ORDER) if (dataCounts[entry] > 0) data.add(entry);
  return eventNameCount > 0 || unknownCount > 0 || data.size > 0
    ? { eventName: eventNameCount > 0, data, unknown: unknownCount > 0 }
    : NO_CONTEXT;
}

function combinedUse(uses: Iterable<ContextUse>): ContextUse {
  let eventName = false;
  let unknown = false;
  const data = new Set<WorkflowManualEntry>();
  for (const use of uses) {
    eventName ||= use.eventName;
    unknown ||= use.unknown;
    for (const entry of use.data) data.add(entry);
  }
  return eventName || unknown || data.size > 0
    ? { eventName, data, unknown }
    : NO_CONTEXT;
}

function addTemplateValue(value: string, into: string[]): void {
  const trimmed = value.trim();
  if (
    trimmed.startsWith('${{') &&
    trimmed.endsWith('}}') &&
    trimmed.length >= 5
  ) {
    into.push(trimmed.slice(3, -2).trim());
    return;
  }
  for (const expression of templateExpressions(value)) into.push(expression);
}

function jobMatrixTemplates(job: object): string[] {
  const strategy: unknown = 'strategy' in job ? job.strategy : undefined;
  if (
    typeof strategy !== 'object' ||
    strategy === null ||
    !('matrix' in strategy)
  )
    return [];
  const matrix: unknown = strategy.matrix;
  const expressions: string[] = [];
  if (typeof matrix === 'string') {
    addTemplateValue(matrix, expressions);
  } else if (
    typeof matrix === 'object' &&
    matrix !== null &&
    !Array.isArray(matrix)
  ) {
    for (const axis of Object.values(matrix))
      if (typeof axis === 'string') addTemplateValue(axis, expressions);
  }
  return expressions;
}

function jobNonEnvStartupTemplates(job: object): string[] {
  const expressions = jobMatrixTemplates(job);
  const name: unknown = 'name' in job ? job.name : undefined;
  if (typeof name === 'string')
    for (const expression of templateExpressions(name))
      expressions.push(expression);
  const maxIterations: unknown =
    'max_iterations' in job ? job.max_iterations : undefined;
  if (typeof maxIterations === 'string')
    for (const expression of templateExpressions(maxIterations))
      expressions.push(expression);
  const continueOnError: unknown =
    'continue_on_error' in job ? job.continue_on_error : undefined;
  if (typeof continueOnError === 'string')
    addTemplateValue(continueOnError, expressions);
  return expressions;
}

function jobOutputTemplates(job: object): string[] {
  const outputs: unknown = 'outputs' in job ? job.outputs : undefined;
  if (typeof outputs !== 'object' || outputs === null || Array.isArray(outputs))
    return [];
  const expressions: string[] = [];
  for (const value of Object.values(outputs))
    if (typeof value === 'string')
      for (const expression of templateExpressions(value))
        expressions.push(expression);
  return expressions;
}

/**
 * What a job's `strategy.matrix` reads of the run context when expanded via
 * `evaluateTemplateValue` (whole-value or inline templates on the matrix or
 * its axis values).
 */
export function jobMatrixContextUse(
  job: object,
  roots: readonly string[],
): ContextUse {
  const expressions = jobMatrixTemplates(job);
  return expressions.length === 0
    ? NO_CONTEXT
    : combinedUse(expressions.map((text) => contextUse(text, roots)));
}

/**
 * Whether `job.if` references physical-job context (`job` or `matrix`) or fails
 * to tokenize, which causes the executor to expand a dynamic matrix before
 * evaluating `job.if`.
 */
export function jobConditionDefersMatrix(condition: unknown): boolean {
  if (typeof condition !== 'string' || condition.trim() === '') return false;
  const tokens = conditionTokens(condition);
  if (tokens === null) return true;
  return tokens.some(
    (token, index) =>
      token.kind === 'identifier' &&
      (token.value === 'job' || token.value === 'matrix') &&
      tokens[index - 1]?.kind !== 'dot',
  );
}

/**
 * What a job's startup fields read of the run context before steps run (and
 * before `max_iterations === 0` skips them): `env`, `name`, `max_iterations`,
 * `continue_on_error`, and `strategy.matrix`.
 */
export function jobStartupContextUse(
  job: object,
  roots: readonly string[],
): ContextUse {
  const uses: ContextUse[] = [
    jobEnvSummary('env' in job ? job.env : undefined, roots).combined,
  ];
  for (const text of jobNonEnvStartupTemplates(job))
    uses.push(contextUse(text, roots));
  return combinedUse(uses);
}

/**
 * What a job's `outputs` read of the run context when the job finalizes
 * (skipped when `max_iterations === 0`).
 */
export function jobOutputsContextUse(
  job: object,
  roots: readonly string[],
): ContextUse {
  const expressions = jobOutputTemplates(job);
  return expressions.length === 0
    ? NO_CONTEXT
    : combinedUse(expressions.map((text) => contextUse(text, roots)));
}

function expressionReadsInputs(expression: string): boolean {
  const tokens = conditionTokens(expression);
  if (tokens === null) return true;
  return tokens.some(
    (token, index) =>
      token.kind === 'identifier' &&
      token.value === 'inputs' &&
      tokens[index - 1]?.kind !== 'dot' &&
      tokens[index + 1]?.kind !== 'open',
  );
}

/**
 * Whether `job` has any startup expression (`max_iterations`,
 * `continue_on_error`, dynamic `strategy.matrix`, or templated `name` / `env`)
 * that can throw or skip the job before any step runs.
 */
export function jobHasStartupExpressions(job: object): boolean {
  const maxIterations: unknown =
    'max_iterations' in job ? job.max_iterations : undefined;
  if (typeof maxIterations === 'string') return true;
  const continueOnError: unknown =
    'continue_on_error' in job ? job.continue_on_error : undefined;
  if (typeof continueOnError === 'string') return true;
  if (jobNonEnvStartupTemplates(job).length > 0) return true;
  const env: unknown = 'env' in job ? job.env : undefined;
  if (typeof env === 'object' && env !== null && !Array.isArray(env)) {
    for (const value of Object.values(env)) {
      if (typeof value === 'string' && templateExpressions(value).length > 0)
        return true;
    }
  }
  return false;
}

/**
 * Whether any evaluated job-level expression (`env`, `name`, `max_iterations`,
 * `continue_on_error`, `strategy.matrix`, or `outputs` when steps run) reads
 * workflow `inputs` or fails to tokenize.
 */
export function jobReadsInputs(job: object): boolean {
  const expressions = jobNonEnvStartupTemplates(job);
  const env: unknown = 'env' in job ? job.env : undefined;
  if (
    typeof env === 'object' &&
    env !== null &&
    !Array.isArray(env) &&
    !addTemplates(env, expressions)
  )
    return true;
  const maxIterations: unknown =
    'max_iterations' in job ? job.max_iterations : undefined;
  if (maxIterations !== 0)
    for (const expression of jobOutputTemplates(job))
      expressions.push(expression);
  return expressions.some(expressionReadsInputs);
}

/**
 * Whether any evaluated template or condition on `step` reads workflow `inputs`
 * or fails to tokenize.
 */
export function stepReadsInputs(step: object): boolean {
  const condition: unknown = 'if' in step ? step.if : undefined;
  if (
    typeof condition === 'string' &&
    condition.trim() !== '' &&
    expressionReadsInputs(condition)
  )
    return true;
  const scanned = scanStepTemplates(step);
  if (scanned.truncated) return true;
  return scanned.expressions.some(expressionReadsInputs);
}

/**
 * What a step's templates read of the run context, together with its job's
 * `env`, which the executor interpolates and passes to each step that
 * doesn't set the same key. The workflow's `env` reaches steps as written,
 * so it reads nothing (CAN-7836). A job's `env` is scanned once per job.
 */
function expressionEnvReads(expression: string, keys: Set<string>): boolean {
  const tokens = conditionTokens(expression);
  if (tokens === null)
    return /(?<![A-Za-z0-9_])env(?![A-Za-z0-9_])/.test(expression);
  let computed = false;
  tokens.forEach((token, index) => {
    if (token.kind !== 'identifier' || token.value !== 'env') return;
    if (tokens[index - 1]?.kind === 'dot' || tokens[index + 1]?.kind === 'open')
      return;
    const next = tokens[index + 1];
    const name = tokens[index + 2];
    if (next?.kind === 'dot' && name?.kind === 'identifier') {
      keys.add(name.value);
      return;
    }
    if (
      next?.kind === 'open-bracket' &&
      name?.kind === 'literal' &&
      name.text !== undefined &&
      tokens[index + 3]?.kind === 'close-bracket'
    ) {
      keys.add(name.text);
      return;
    }
    computed = true;
  });
  return computed;
}

export function templateContextUse(
  step: object,
  roots: readonly string[],
  jobEnv?: unknown,
): ContextUse {
  const scanned = scanStepTemplates(step, roots);
  const uses = scanned.expressions.map((text) => contextUse(text, roots));
  if (scanned.readsEventNameEnv)
    uses.push({ eventName: true, data: new Set(), unknown: false });
  if (scanned.truncated)
    uses.push({ eventName: false, data: new Set(), unknown: true });
  const summary = jobEnvSummary(jobEnv, roots);
  if (summary.byKey.size === 0) return combinedUse(uses);
  const stepEnv: unknown = 'env' in step ? step.env : undefined;
  if (
    typeof stepEnv !== 'object' ||
    stepEnv === null ||
    Array.isArray(stepEnv)
  ) {
    uses.push(summary.combined);
    return combinedUse(uses);
  }
  // Step condition and template interpolation run against the job environment
  // before `step.env` overrides apply to the step's execution environment, so
  // keep any job env key read through `env.*` or computed `env`.
  const interpolatedEnvKeys = new Set<string>();
  let readsAllJobEnv = scanned.truncated;
  for (const expr of scanned.expressions) {
    if (expressionEnvReads(expr, interpolatedEnvKeys)) readsAllJobEnv = true;
  }
  const stepIf: unknown = 'if' in step ? step.if : undefined;
  if (typeof stepIf === 'string' && stepIf.trim() !== '') {
    const trimmed = stepIf.trim();
    const ifBody =
      trimmed.startsWith('${{') && trimmed.endsWith('}}') && trimmed.length >= 5
        ? trimmed.slice(3, -2)
        : stepIf;
    if (expressionEnvReads(ifBody, interpolatedEnvKeys)) readsAllJobEnv = true;
  }
  if (readsAllJobEnv) {
    uses.push(summary.combined);
    return combinedUse(uses);
  }
  let eventNameCount = summary.eventNameCount;
  let unknownCount = summary.unknownCount;
  const dataCounts: Record<WorkflowManualEntry, number> = {
    run: summary.dataCounts.run,
    'approved-plan': summary.dataCounts['approved-plan'],
    'new-task': summary.dataCounts['new-task'],
  };
  for (const key of Object.keys(stepEnv)) {
    if (interpolatedEnvKeys.has(key)) continue;
    const overridden = summary.byKey.get(key);
    if (overridden === undefined) continue;
    if (overridden.eventName) eventNameCount -= 1;
    if (overridden.unknown) unknownCount -= 1;
    for (const entry of overridden.data) dataCounts[entry] -= 1;
  }
  uses.push(useFromCounts(eventNameCount, unknownCount, dataCounts));
  return combinedUse(uses);
}

/**
 * A condition as the designer's guards read it (CAN-7836): none; plain,
 * reading nothing of the run context; a canonical entry filter Settings
 * writes, whose rest reads nothing of it; or one that reads the run context
 * some other way, which the guards don't try to decide and refuse instead.
 */
export type ConditionShape =
  | { readonly kind: 'none' }
  | { readonly kind: 'plain' }
  | {
      readonly kind: 'filter';
      readonly entries: readonly WorkflowManualEntry[];
      /** Whether `writeEntryCondition` reproduces the exact condition text. */
      readonly canonical: boolean;
    }
  | { readonly kind: 'context' };

export function conditionShape(
  condition: unknown,
  roots: readonly string[],
): ConditionShape {
  if (condition === undefined || condition === null) return { kind: 'none' };
  if (typeof condition === 'boolean' || typeof condition === 'number')
    return { kind: 'plain' };
  if (typeof condition !== 'string') return { kind: 'context' };
  if (condition.trim() === '') return { kind: 'none' };
  const filter = readEntryCondition(condition, roots);
  if (filter !== null)
    return filter.rest === null || !readsContext(contextUse(filter.rest, roots))
      ? {
          kind: 'filter',
          entries: filter.entries,
          canonical:
            writeEntryCondition(filter.entries, filter.rest, filter.root) ===
            condition,
        }
      : { kind: 'context' };
  return readsContext(contextUse(condition, roots))
    ? { kind: 'context' }
    : { kind: 'plain' };
}

/**
 * Whether `condition` checks the run context in a spelling Settings doesn't
 * write (including non-canonical legacy single-entry spellings), so Settings
 * shows it read-only and the edit guard refuses to overwrite or write it.
 */
export function isSettingsConditionLocked(
  condition: unknown,
  roots: readonly string[],
): boolean {
  const shape = conditionShape(condition, roots);
  return (
    shape.kind === 'context' || (shape.kind === 'filter' && !shape.canonical)
  );
}

/**
 * Whether `step` can stop its job on `entry`—either because its condition
 * fails to parse/throws or because the step can run on `entry`. Even with
 * `continue_on_error: true`, condition evaluation, template interpolation,
 * pauses, and post-step refusals can still stop the job.
 */
export function stepCanStopOnEntry(
  step: unknown,
  entry: WorkflowManualEntry,
  roots: readonly string[],
): boolean {
  if (typeof step !== 'object' || step === null) return false;
  const condition: unknown = 'if' in step ? step.if : undefined;
  if (
    typeof condition === 'string' &&
    condition.trim() !== '' &&
    !parsesAsCondition(condition)
  )
    return true;
  if (conditionNeverRuns(condition, roots)) return false;
  const shape = conditionShape(condition, roots);
  if (shape.kind === 'filter' && !shape.entries.includes(entry)) return false;
  return true;
}

/** Whether `value` is a reference the rule builder reads and writes. */
export function isWorkflowRuleValue(value: string): boolean {
  return VALUE.test(value);
}

/**
 * A literal as the executor's tokenizer reads it, quoted with single quotes,
 * or double ones when it holds a single quote. Null when it holds both, or a
 * backslash or line break, which the builder leaves to "Write it as text".
 */
function quote(literal: string): string | null {
  if (/[\\\n\r]/.test(literal)) return null;
  if (!literal.includes("'")) return `'${literal}'`;
  if (!literal.includes('"')) return `"${literal}"`;
  return null;
}

/**
 * The condition text for `rule`, or null when it can't be written: a value
 * that isn't a reference, a literal it can't quote, or "is greater than"
 * with something other than a number.
 */
export function writeWorkflowRule(rule: WorkflowRule): string | null {
  if (!VALUE.test(rule.value)) return null;
  if (rule.operator === 'greater-than')
    return NUMBER.test(rule.literal) ? `${rule.value} > ${rule.literal}` : null;
  const literal = quote(rule.literal);
  if (literal === null) return null;
  switch (rule.operator) {
    case 'is':
      return `${rule.value} == ${literal}`;
    case 'is-not':
      return `${rule.value} != ${literal}`;
    case 'contains':
      return `contains(${rule.value}, ${literal})`;
  }
}

/** A quoted literal's text, when `text` is exactly one quoted literal. */
function unquote(text: string): string | null {
  const single = /^'([^'\\\n\r]*)'$/.exec(text);
  if (single) return single[1] ?? '';
  const double = /^"([^"\\\n\r]*)"$/.exec(text);
  return double ? (double[1] ?? '') : null;
}

/**
 * The rule `text` is, or null. Only the exact forms `writeWorkflowRule`
 * writes are read, so writing the rule back gives the same text.
 */
export function readWorkflowRule(text: string): WorkflowRule | null {
  const candidates: WorkflowRule[] = [];
  const binary = RULE_BINARY.exec(text);
  if (binary) {
    const [, value = '', op, right = ''] = binary;
    if (op === '>') {
      candidates.push({ value, operator: 'greater-than', literal: right });
    } else {
      const literal = unquote(right);
      if (literal !== null)
        candidates.push({
          value,
          operator: op === '==' ? 'is' : 'is-not',
          literal,
        });
    }
  }
  const contains = RULE_CONTAINS.exec(text);
  if (contains) {
    const literal = unquote(contains[2] ?? '');
    if (literal !== null)
      candidates.push({
        value: contains[1] ?? '',
        operator: 'contains',
        literal,
      });
  }
  return candidates.find((rule) => writeWorkflowRule(rule) === text) ?? null;
}

function entryTest(root: string, entry: WorkflowManualEntry): string {
  return `${root}.event_name == '${TYPE_OF[entry]}'`;
}

/** The text that limits a step to `entries`, read from `root`. */
function entryFilter(
  entries: readonly WorkflowManualEntry[],
  root: string,
): string {
  const ordered = ENTRY_ORDER.filter((entry) => entries.includes(entry));
  if (ordered.length === 1) return entryTest(root, ordered[0] ?? 'run');
  return `(${ordered.map((entry) => entryTest(root, entry)).join(' || ')})`;
}

/**
 * The condition for an entry filter and the rest, joined with `&&`. A
 * filter of no entries means none: the step then has only the rest. The
 * rest is wrapped in parentheses when it follows a filter, so an `||` in it
 * can't widen the filter.
 */
export function writeEntryCondition(
  entries: readonly WorkflowManualEntry[] | null,
  rest: string | null,
  root: string,
): string | undefined {
  const filter =
    entries === null || entries.length === 0
      ? null
      : entryFilter(entries, root);
  if (filter === null) return rest ?? undefined;
  return rest === null ? filter : `${filter} && (${rest})`;
}

/**
 * Removes every pair of balanced outer parentheses enclosing the whole
 * expression in one linear pass, returning the trimmed inner text.
 */
function stripEnclosingParens(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpace(text.charAt(start))) start += 1;
  while (end > start && isSpace(text.charAt(end - 1))) end -= 1;
  if (
    start + 1 >= end ||
    text.charAt(start) !== '(' ||
    text.charAt(end - 1) !== ')'
  )
    return text.slice(start, end);
  const opens: number[] = [];
  let left = start;
  while (left < end && text.charAt(left) === '(') {
    opens.push(left);
    left += 1;
    while (left < end && isSpace(text.charAt(left))) left += 1;
  }
  const closes: number[] = [];
  let right = end - 1;
  while (right >= left && text.charAt(right) === ')') {
    closes.push(right);
    right -= 1;
    while (right >= left && isSpace(text.charAt(right))) right -= 1;
  }
  const maxPairs = Math.min(opens.length, closes.length);
  if (maxPairs === 0) return text.slice(start, end);
  const innerStart = (opens[maxPairs - 1] ?? start) + 1;
  const innerEnd = closes[maxPairs - 1] ?? end;
  let depth = maxPairs;
  let minDepth = maxPairs;
  let quoteChar: string | null = null;
  for (let index = innerStart; index < innerEnd; index += 1) {
    const char = text.charAt(index);
    if (quoteChar !== null) {
      if (char === '\\') index += 1;
      else if (char === quoteChar) quoteChar = null;
      continue;
    }
    if (char === "'" || char === '"') quoteChar = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return text.slice(start, end);
      if (depth < minDepth) minDepth = depth;
    }
  }
  if (depth !== maxPairs || quoteChar !== null || minDepth <= 0)
    return text.slice(start, end);
  const strippedStart = (opens[minDepth - 1] ?? start) + 1;
  const strippedEnd = closes[minDepth - 1] ?? end;
  return text.slice(strippedStart, strippedEnd).trim();
}

/** Whether `text` is one parenthesized group, from its first to last char. */
function wholeGroup(text: string): boolean {
  if (!text.startsWith('(') || !text.endsWith(')')) return false;
  let depth = 0;
  let quoteChar: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoteChar !== null) {
      if (char === '\\') index += 1;
      else if (char === quoteChar) quoteChar = null;
      continue;
    }
    if (char === "'" || char === '"') quoteChar = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0 && index !== text.length - 1) return false;
    }
  }
  return depth === 0 && quoteChar === null;
}

/**
 * Today's single entry test (CAN-4224 phase 04): exactly
 * `<root>.event_name == '<type>'`, either quote, any spacing.
 */
function singleEntry(
  text: string,
  roots: ReadonlySet<string>,
): { readonly entry: WorkflowManualEntry; readonly root: string } | null {
  const match =
    /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*event_name\s*==\s*(['"])([a-z_]+)\2\s*$/.exec(
      text,
    );
  const root = match?.[1];
  const entry = entryOfType(match?.[3] ?? '');
  if (root === undefined || entry === undefined || !roots.has(root))
    return null;
  return { entry, root };
}

/**
 * The entries a condition limits a step to, and the rest of it. It reads
 * today's single entry test in any spacing, and otherwise only the exact
 * forms `writeEntryCondition` writes: two entries joined with `||` in
 * parentheses, and either followed by `&& (<rest>)`. Null for anything else,
 * including a condition with no entry filter.
 */
export function readEntryCondition(
  condition: unknown,
  roots: readonly string[],
): {
  readonly entries: readonly WorkflowManualEntry[];
  readonly rest: string | null;
  readonly root: string;
} | null {
  if (typeof condition !== 'string') return null;
  const rootSet = new Set(roots);
  const single = singleEntry(condition, rootSet);
  if (single) return { entries: [single.entry], rest: null, root: single.root };
  for (const root of roots) {
    for (const entries of ENTRY_FILTERS) {
      const filter = entryFilter(entries, root);
      if (condition === filter) return { entries, rest: null, root };
      const prefix = `${filter} && `;
      if (!condition.startsWith(prefix)) continue;
      const group = condition.slice(prefix.length);
      if (!wholeGroup(group)) continue;
      const rest = group.slice(1, -1);
      if (rest.trim() === '') continue;
      return { entries, rest, root };
    }
  }
  return null;
}

/** Every filter Settings can write: one entry, or two. */
const ENTRY_FILTERS: readonly (readonly WorkflowManualEntry[])[] = [
  ['run'],
  ['approved-plan'],
  ['new-task'],
  ['run', 'approved-plan'],
  ['run', 'new-task'],
  ['approved-plan', 'new-task'],
];

function readRest(text: string): WorkflowConditionRest {
  const rule = readWorkflowRule(text);
  return rule ? { kind: 'rule', rule } : { kind: 'text', text };
}

/**
 * A step's condition as Settings shows it. The entry filter is read only
 * from the canonical forms, so a filter Settings shows is one it would write
 * the same way. `conditionText` is the condition as the step stores it
 * (`''` for none).
 */
export function readWorkflowCondition(
  conditionText: string,
  roots: readonly string[],
): WorkflowConditionView {
  if (conditionText === '') return { entries: null, rest: { kind: 'none' } };
  const filtered = readEntryCondition(conditionText, roots);
  if (
    filtered !== null &&
    writeEntryCondition(filtered.entries, filtered.rest, filtered.root) ===
      conditionText
  )
    return {
      entries: filtered.entries,
      rest: filtered.rest === null ? { kind: 'none' } : readRest(filtered.rest),
      root: filtered.root,
    };
  return { entries: null, rest: readRest(conditionText) };
}

/**
 * The condition text for `view`, or null when its rule can't be written.
 * `undefined` means no condition.
 */
export function writeWorkflowCondition(
  view: WorkflowConditionView,
  defaultRoot: string,
): string | undefined | null {
  let rest: string | null;
  switch (view.rest.kind) {
    case 'none':
      rest = null;
      break;
    case 'text': {
      const text = view.rest.text.trim();
      rest = text === '' ? null : view.rest.text;
      break;
    }
    case 'rule': {
      const written = writeWorkflowRule(view.rest.rule);
      if (written === null) return null;
      rest = written;
      break;
    }
  }
  return writeEntryCondition(view.entries, rest, view.root ?? defaultRoot);
}

/** Only literal false conditions prove that a new condition cannot run. */
export function conditionNeverRuns(
  condition: unknown,
  roots: readonly string[],
): boolean {
  if (typeof condition === 'boolean') return !condition;
  if (typeof condition === 'number') return condition === 0;
  if (typeof condition !== 'string') return false;
  const text = stripEnclosingParens(condition);
  if (/^(?:false|null|0|''|"")$/.test(text)) return true;
  const filter = readEntryCondition(text, roots);
  if (filter === null || filter.rest === null) return false;
  return /^(?:false|null|0|''|"")$/.test(stripEnclosingParens(filter.rest));
}
