import type { PipelineInputValue } from '@canopy/execution-engine/types/pipeline';
type ExpressionContext = Readonly<Record<string, unknown>>;

type TokenType =
  | 'identifier'
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'operator'
  | 'paren'
  | 'dot'
  | 'comma'
  | 'bracket';

interface Token {
  type: TokenType;
  value: string;
}

const MATRIX_CONTEXT_IDENTIFIERS = new Set(['matrix']);
const PHYSICAL_JOB_CONTEXT_IDENTIFIERS = new Set(['job', 'matrix']);

export interface EvaluationFunctions {
  success?: () => boolean;
  failure?: () => boolean;
  always?: () => boolean;
  cancelled?: () => boolean;
}

function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return String(value);
  }
  return '';
}

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < expression.length) {
    const current = expression[index];

    if (/\s/.test(current)) {
      index += 1;
      continue;
    }

    const twoCharOperator = expression.slice(index, index + 2);
    if (['&&', '||', '==', '!=', '<=', '>='].includes(twoCharOperator)) {
      tokens.push({ type: 'operator', value: twoCharOperator });
      index += 2;
      continue;
    }

    if (['!', '<', '>'].includes(current)) {
      tokens.push({ type: 'operator', value: current });
      index += 1;
      continue;
    }

    if (current === '(' || current === ')') {
      tokens.push({ type: 'paren', value: current });
      index += 1;
      continue;
    }

    if (current === '[' || current === ']') {
      tokens.push({ type: 'bracket', value: current });
      index += 1;
      continue;
    }

    if (current === '.') {
      tokens.push({ type: 'dot', value: current });
      index += 1;
      continue;
    }

    if (current === ',') {
      tokens.push({ type: 'comma', value: current });
      index += 1;
      continue;
    }

    if (current === "'" || current === '"') {
      const quote = current;
      let value = '';
      index += 1;
      while (index < expression.length && expression[index] !== quote) {
        if (expression[index] === '\\' && index + 1 < expression.length) {
          value += expression[index + 1];
          index += 2;
          continue;
        }
        value += expression[index];
        index += 1;
      }
      if (expression[index] !== quote) {
        throw new Error(`Unterminated string literal in "${expression}"`);
      }
      tokens.push({ type: 'string', value });
      index += 1;
      continue;
    }

    const numberMatch = expression.slice(index).match(/^\d+(?:\.\d+)?/);
    if (numberMatch) {
      tokens.push({ type: 'number', value: numberMatch[0] });
      index += numberMatch[0].length;
      continue;
    }

    const identifierMatch = expression
      .slice(index)
      .match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (identifierMatch) {
      const value = identifierMatch[0];
      if (value === 'true' || value === 'false') {
        tokens.push({ type: 'boolean', value });
      } else if (value === 'null') {
        tokens.push({ type: 'null', value });
      } else {
        tokens.push({ type: 'identifier', value });
      }
      index += value.length;
      continue;
    }

    throw new Error(`Unexpected token "${current}" in "${expression}"`);
  }

  return tokens;
}

function referencesContextIdentifiers(
  expression: string | boolean | undefined,
  identifiers: ReadonlySet<string>,
): boolean {
  if (typeof expression !== 'string' || !expression.trim()) {
    return false;
  }
  const tokens = tokenize(expression);
  return tokens.some(
    (token, index) =>
      token.type === 'identifier' &&
      identifiers.has(token.value) &&
      tokens[index - 1]?.type !== 'dot',
  );
}

export function referencesMatrixContext(
  expression: string | boolean | undefined,
): boolean {
  return referencesContextIdentifiers(expression, MATRIX_CONTEXT_IDENTIFIERS);
}

export function referencesPhysicalJobContext(
  expression: string | boolean | undefined,
): boolean {
  return referencesContextIdentifiers(
    expression,
    PHYSICAL_JOB_CONTEXT_IDENTIFIERS,
  );
}

class Parser {
  private index = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly context: ExpressionContext,
    private readonly functions: EvaluationFunctions,
    private readonly maxValueSize?: number,
  ) {}

  private checkValueSize(size: number): void {
    if (this.maxValueSize !== undefined && size > this.maxValueSize)
      throw new Error('Expression preview limit exceeded');
  }

  parse(): unknown {
    const value = this.parseOr();
    if (this.peek()) {
      throw new Error(`Unexpected token "${this.peek()?.value}"`);
    }
    return value;
  }

  private parseOr(evaluate = true): unknown {
    let left = this.parseAnd(evaluate);
    while (this.match('operator', '||')) {
      const right = this.parseAnd(evaluate && !Boolean(left));
      left = evaluate ? Boolean(left) || Boolean(right) : false;
    }
    return left;
  }

  private parseAnd(evaluate = true): unknown {
    let left = this.parseEquality(evaluate);
    while (this.match('operator', '&&')) {
      const right = this.parseEquality(evaluate && Boolean(left));
      left = evaluate ? Boolean(left) && Boolean(right) : false;
    }
    return left;
  }

  private parseEquality(evaluate = true): unknown {
    let left = this.parseRelational(evaluate);
    while (true) {
      if (this.match('operator', '==')) {
        const right = this.parseRelational(evaluate);
        left = evaluate ? left === right : false;
        continue;
      }
      if (this.match('operator', '!=')) {
        const right = this.parseRelational(evaluate);
        left = evaluate ? left !== right : false;
        continue;
      }
      return left;
    }
  }

  private parseRelational(evaluate = true): unknown {
    let left = this.parseUnary(evaluate);
    while (true) {
      if (this.match('operator', '<')) {
        const right = this.parseUnary(evaluate);
        left = evaluate ? this.compare(left, right, '<') : false;
        continue;
      }
      if (this.match('operator', '<=')) {
        const right = this.parseUnary(evaluate);
        left = evaluate ? this.compare(left, right, '<=') : false;
        continue;
      }
      if (this.match('operator', '>')) {
        const right = this.parseUnary(evaluate);
        left = evaluate ? this.compare(left, right, '>') : false;
        continue;
      }
      if (this.match('operator', '>=')) {
        const right = this.parseUnary(evaluate);
        left = evaluate ? this.compare(left, right, '>=') : false;
        continue;
      }
      return left;
    }
  }

  private parseUnary(evaluate = true): unknown {
    if (this.match('operator', '!')) {
      const operand = this.parseUnary(evaluate);
      return evaluate ? !Boolean(operand) : false;
    }
    return this.parsePrimary(evaluate);
  }

  private parsePrimary(evaluate = true): unknown {
    const token = this.peek();
    if (!token) {
      throw new Error('Unexpected end of expression');
    }

    if (this.match('paren', '(')) {
      const value = this.parseOr(evaluate);
      this.expect('paren', ')');
      return value;
    }

    if (token.type === 'string') {
      this.index += 1;
      return token.value;
    }

    if (token.type === 'number') {
      this.index += 1;
      return Number(token.value);
    }

    if (token.type === 'boolean') {
      this.index += 1;
      return token.value === 'true';
    }

    if (token.type === 'null') {
      this.index += 1;
      return null;
    }

    if (token.type === 'identifier') {
      return this.parseIdentifierExpression(evaluate);
    }

    throw new Error(`Unexpected token "${token.value}"`);
  }

  private parseIdentifierExpression(evaluate = true): unknown {
    const identifier = this.expect('identifier').value;
    let value: unknown;

    if (this.match('paren', '(')) {
      const args: unknown[] = [];
      if (!this.match('paren', ')')) {
        do {
          args.push(this.parseOr(evaluate));
        } while (this.match('comma', ','));
        this.expect('paren', ')');
      }
      value = evaluate ? this.invokeFunction(identifier, args) : undefined;
    } else {
      value = evaluate ? this.context[identifier] : undefined;
    }

    while (true) {
      if (this.match('dot', '.')) {
        const key = this.expect('identifier').value;
        value = evaluate ? this.readProperty(value, key) : undefined;
        continue;
      }

      if (this.match('bracket', '[')) {
        const key = this.parseOr(evaluate);
        this.expect('bracket', ']');
        value = evaluate ? this.readProperty(value, String(key)) : undefined;
        continue;
      }

      return value;
    }
  }

  private invokeFunction(name: string, args: unknown[]): unknown {
    switch (name) {
      case 'success':
        return this.functions.success?.() ?? true;
      case 'failure':
        return this.functions.failure?.() ?? false;
      case 'always':
        return this.functions.always?.() ?? true;
      case 'cancelled':
        return this.functions.cancelled?.() ?? false;
      case 'contains': {
        const [haystack, needle] = args;
        if (Array.isArray(haystack)) {
          this.checkValueSize(haystack.length);
          return haystack.includes(needle);
        }
        if (typeof haystack === 'string') {
          const text = stringifyValue(needle);
          this.checkValueSize(haystack.length + text.length);
          return haystack.includes(text);
        }
        return false;
      }
      case 'join': {
        const [value, separator = ','] = args;
        if (!Array.isArray(value)) {
          return '';
        }
        const gap = stringifyValue(separator);
        let size = value.length + Math.max(0, value.length - 1) * gap.length;
        this.checkValueSize(size);
        return value
          .map((entry) => {
            const text = stringifyValue(entry);
            size += text.length;
            this.checkValueSize(size);
            return text;
          })
          .join(gap);
      }
      case 'parseJson': {
        const [value] = args;
        if (typeof value !== 'string') return undefined;
        this.checkValueSize(value.length);
        if (value.trim().length === 0) return undefined;
        try {
          const result: unknown = JSON.parse(value);
          return result;
        } catch {
          throw new Error('parseJson() received invalid JSON');
        }
      }
      case 'toJson': {
        const [value] = args;
        if (value === undefined) {
          return '';
        }
        if (this.maxValueSize === undefined) return JSON.stringify(value);
        let size = 0;
        return JSON.stringify(value, (key, entry: unknown) => {
          size +=
            key.length + (typeof entry === 'string' ? entry.length : 0) + 1;
          this.checkValueSize(size);
          return entry;
        });
      }
      default:
        return undefined;
    }
  }

  private readProperty(value: unknown, key: string): unknown {
    if (value === null || value === undefined) {
      return undefined;
    }
    if (Array.isArray(value)) {
      const index = Number(key);
      return Number.isInteger(index) ? value[index] : undefined;
    }
    if (typeof value === 'object') {
      return Reflect.get(value, key);
    }
    return undefined;
  }

  private compare(left: unknown, right: unknown, operator: string): boolean {
    const comparable = (value: unknown): string | number | bigint => {
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'bigint'
      )
        return value;
      if (Array.isArray(value)) return value.join(',');
      if (value !== null && typeof value === 'object') return '[object Object]';
      return Number(value);
    };
    const a = comparable(left);
    const b = comparable(right);
    switch (operator) {
      case '<':
        return a < b;
      case '<=':
        return a <= b;
      case '>':
        return a > b;
      case '>=':
        return a >= b;
      default:
        return false;
    }
  }

  private expect(type: TokenType, value?: string): Token {
    const token = this.peek();
    if (!token || token.type !== type || (value && token.value !== value)) {
      throw new Error(
        `Expected ${value ? `"${value}"` : type} but found "${token?.value ?? 'end'}"`,
      );
    }
    this.index += 1;
    return token;
  }

  private match(type: TokenType, value?: string): boolean {
    const token = this.peek();
    if (!token || token.type !== type || (value && token.value !== value)) {
      return false;
    }
    this.index += 1;
    return true;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }
}

export function evaluateExpression(
  expression: string,
  context: ExpressionContext,
  functions: EvaluationFunctions = {},
): unknown {
  const trimmed = expression.trim();
  if (!trimmed) {
    return '';
  }
  const parser = new Parser(tokenize(trimmed), context, functions);
  return parser.parse();
}

export function evaluateCondition(
  expression: string | boolean | undefined,
  context: ExpressionContext,
  functions: EvaluationFunctions = {},
): boolean {
  if (typeof expression === 'boolean') {
    return expression;
  }
  if (!expression?.trim()) {
    return true;
  }
  return Boolean(evaluateExpression(expression, context, functions));
}

export const TEMPLATE_EXPRESSION_PATTERN = /\$\{\{\s*(.*?)\s*\}\}/g;

function* templateExpressions(
  template: string,
): Generator<{ start: number; end: number; expression: string }> {
  const { length } = template;
  const space = /\s/;
  const lineBreak = /[\n\r\u2028\u2029]/;
  const nextContent = new Int32Array(length + 1).fill(length);
  for (let i = length - 1; i >= 0; i -= 1)
    nextContent[i] = space.test(template.charAt(i))
      ? (nextContent[i + 1] ?? length)
      : i;
  const previousContent = new Int32Array(length + 1).fill(-1);
  const breaks = new Int32Array(length + 1);
  for (let i = 0; i < length; i += 1) {
    const char = template.charAt(i);
    previousContent[i + 1] = space.test(char) ? (previousContent[i] ?? -1) : i;
    breaks[i + 1] = (breaks[i] ?? 0) + (lineBreak.test(char) ? 1 : 0);
  }
  let close = -1;
  let from = 0;
  for (
    let open = template.indexOf('${{', from);
    open !== -1;
    open = template.indexOf('${{', from)
  ) {
    if (close < open + 3) close = template.indexOf('}}', open + 3);
    if (close === -1) return;
    const first = nextContent[open + 3] ?? length;
    const last = previousContent[close] ?? -1;
    if (first >= close || breaks[last + 1] === breaks[first]) {
      yield {
        start: open,
        end: close + 2,
        expression: template.slice(open + 3, close).trim(),
      };
      from = close + 2;
    } else {
      from = open + 1;
    }
  }
}

export function interpolateExpression(
  template: string,
  context: ExpressionContext,
  functions: EvaluationFunctions = {},
): string {
  return template.replace(
    TEMPLATE_EXPRESSION_PATTERN,
    (_match, expression: string) => {
      const value = evaluateExpression(expression, context, functions);
      return stringifyValue(value);
    },
  );
}

export function evaluateTemplateValue(
  template: string,
  context: ExpressionContext,
  functions: EvaluationFunctions = {},
): unknown {
  const match = template.trim().match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
  if (match) {
    return evaluateExpression(match[1], context, functions);
  }
  return interpolateExpression(template, context, functions);
}

function staticPropertyName(
  tokens: Token[],
  index: number,
): string | undefined {
  const next = tokens[index + 1];
  const name = tokens[index + 2];
  if (next?.type === 'dot') {
    return name?.type === 'identifier' ? name.value : undefined;
  }
  const close = tokens[index + 3];
  return next?.type === 'bracket' &&
    next.value === '[' &&
    name?.type === 'string' &&
    close?.type === 'bracket' &&
    close.value === ']'
    ? name.value
    : undefined;
}

export interface TemplateReference {
  readonly root: string;
  readonly property?: string;
}

function expressionReferences(
  expression: string,
): readonly TemplateReference[] | undefined {
  let tokens: Token[];
  try {
    tokens = tokenize(expression);
  } catch {
    return undefined;
  }
  return tokens.flatMap((token, index) => {
    if (token.type !== 'identifier') return [];
    const next = tokens[index + 1];
    if (tokens[index - 1]?.type === 'dot') return [];
    if (next?.type === 'paren' && next.value === '(') return [];
    const property = staticPropertyName(tokens, index);
    return [{ root: token.value, ...(property !== undefined && { property }) }];
  });
}

export function templateReferences(
  template: string,
): readonly TemplateReference[] | undefined {
  const found: TemplateReference[] = [];
  for (const match of Array.from(
    template.matchAll(TEMPLATE_EXPRESSION_PATTERN),
  )) {
    const references = expressionReferences(match[1] ?? '');
    if (!references) return undefined;
    found.push(...references);
  }
  return found;
}

function expressionInputReferences(
  expression: string,
): ReadonlySet<string> | undefined {
  const references = expressionReferences(expression);
  if (!references) return undefined;
  const names = new Set<string>();
  for (const { root, property } of references) {
    if (root !== 'inputs' || property === undefined) return undefined;
    names.add(property);
  }
  return names;
}

export function templateInputReferences(
  template: string,
): ReadonlySet<string> | undefined {
  const names = new Set<string>();
  for (const match of Array.from(
    template.matchAll(TEMPLATE_EXPRESSION_PATTERN),
  )) {
    const references = expressionInputReferences(match[1] ?? '');
    if (!references) return undefined;
    references.forEach((name) => names.add(name));
  }
  return names;
}

export function interpolateKnownInputs(
  template: string,
  inputs: Readonly<Record<string, PipelineInputValue>>,
  absentInputs: readonly string[] = [],
): string {
  return resolveKnownInputTemplate(template, inputs, absentInputs).text;
}

export function resolveKnownInputTemplate(
  template: string,
  inputs: Readonly<Record<string, PipelineInputValue>>,
  absentInputs: readonly string[] = [],
  limits?: {
    maxLength: number;
    maxExpressions: number;
    maxExpressionLength: number;
  },
): { text: string; complete: boolean } {
  if (limits && template.length > limits.maxLength)
    return { text: template, complete: false };
  if (!template.includes('${{')) return { text: template, complete: true };
  const context = { inputs };
  const absent = new Set(absentInputs);
  const known = (name: string): boolean =>
    Object.prototype.hasOwnProperty.call(inputs, name) || absent.has(name);
  let complete = true;
  let count = 0;
  let cursor = 0;
  let length = 0;
  const parts: string[] = [];
  for (const { start, end, expression } of templateExpressions(template)) {
    count += 1;
    if (
      limits &&
      (count > limits.maxExpressions ||
        expression.length > limits.maxExpressionLength)
    )
      return { text: template, complete: false };
    const references = expressionInputReferences(expression);
    let replacement: string | undefined;
    if (references && Array.from(references).every(known)) {
      try {
        replacement = stringifyValue(
          expression === ''
            ? ''
            : new Parser(
                tokenize(expression),
                context,
                {},
                limits?.maxLength,
              ).parse(),
        );
      } catch {}
    }
    complete &&= replacement !== undefined;
    const part = replacement ?? template.slice(start, end);
    length += start - cursor + part.length;
    if (limits && length > limits.maxLength)
      return { text: template, complete: false };
    parts.push(template.slice(cursor, start), part);
    cursor = end;
  }
  if (limits && length + template.length - cursor > limits.maxLength)
    return { text: template, complete: false };
  parts.push(template.slice(cursor));
  return { text: parts.join(''), complete };
}
