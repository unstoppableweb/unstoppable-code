import type { WorkflowManualEntry } from './workflow-designer-trigger';

export type WorkflowRuleOperator =
  | 'is'
  | 'is-not'
  | 'contains'
  | 'greater-than';

export interface WorkflowRule {
  readonly value: string;
  readonly operator: WorkflowRuleOperator;
  readonly literal: string;
}

export type WorkflowConditionRest =
  | { readonly kind: 'none' }
  | { readonly kind: 'rule'; readonly rule: WorkflowRule }
  | { readonly kind: 'text'; readonly text: string };

export interface WorkflowConditionView {
  readonly entries: readonly WorkflowManualEntry[] | null;
  readonly rest: WorkflowConditionRest;
  readonly root?: string;
}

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
  readonly text?: string;
};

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

const MAX_CONDITION_DEPTH = 200;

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

function isAlwaysTrue(condition: unknown): boolean {
  if (condition === undefined || condition === null || condition === true)
    return true;
  if (typeof condition === 'number') return condition !== 0;
  if (typeof condition !== 'string') return false;
  if (condition.trim() === '') return true;
  return stripEnclosingParens(condition) === 'true';
}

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

export function readsContext(use: ContextUse): boolean {
  return use.eventName || use.unknown || use.data.size > 0;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;
const isSpace = (char: string): boolean => /\s/.test(char);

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
      if (close < 0) return found;
      end = close;
      while (end > open + 3 && isSpace(value.charAt(end - 1))) end -= 1;
    }
    let start = open + 3;
    while (start < end && isSpace(value.charAt(start))) start += 1;
    if (lineBreak < start) lineBreak = start;
    while (lineBreak < end && !LINE_BREAK.test(value.charAt(lineBreak)))
      lineBreak += 1;
    if (lineBreak >= end) {
      found.push(value.slice(start, end));
      at = close + 2;
    } else at = open + 1;
  }
}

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

interface JobEnvSummary {
  readonly combined: ContextUse;
  readonly eventNameCount: number;
  readonly unknownCount: number;
  readonly dataCounts: Readonly<Record<WorkflowManualEntry, number>>;
  readonly byKey: ReadonlyMap<string, ContextUse>;
}

const EMPTY_JOB_ENV: JobEnvSummary = {
  combined: NO_CONTEXT,
  eventNameCount: 0,
  unknownCount: 0,
  dataCounts: { run: 0, 'approved-plan': 0, 'new-task': 0 },
  byKey: new Map(),
};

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

export function jobMatrixContextUse(
  job: object,
  roots: readonly string[],
): ContextUse {
  const expressions = jobMatrixTemplates(job);
  return expressions.length === 0
    ? NO_CONTEXT
    : combinedUse(expressions.map((text) => contextUse(text, roots)));
}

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

export type ConditionShape =
  | { readonly kind: 'none' }
  | { readonly kind: 'plain' }
  | {
      readonly kind: 'filter';
      readonly entries: readonly WorkflowManualEntry[];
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

export function isSettingsConditionLocked(
  condition: unknown,
  roots: readonly string[],
): boolean {
  const shape = conditionShape(condition, roots);
  return (
    shape.kind === 'context' || (shape.kind === 'filter' && !shape.canonical)
  );
}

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

export function isWorkflowRuleValue(value: string): boolean {
  return VALUE.test(value);
}

function quote(literal: string): string | null {
  if (/[\\\n\r]/.test(literal)) return null;
  if (!literal.includes("'")) return `'${literal}'`;
  if (!literal.includes('"')) return `"${literal}"`;
  return null;
}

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

function unquote(text: string): string | null {
  const single = /^'([^'\\\n\r]*)'$/.exec(text);
  if (single) return single[1] ?? '';
  const double = /^"([^"\\\n\r]*)"$/.exec(text);
  return double ? (double[1] ?? '') : null;
}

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

function entryFilter(
  entries: readonly WorkflowManualEntry[],
  root: string,
): string {
  const ordered = ENTRY_ORDER.filter((entry) => entries.includes(entry));
  if (ordered.length === 1) return entryTest(root, ordered[0] ?? 'run');
  return `(${ordered.map((entry) => entryTest(root, entry)).join(' || ')})`;
}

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
