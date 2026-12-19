import {
  isRecord,
  type ScriptActionSourceKind,
} from '@canopy/protocol/script-actions';
import { type SourceReader } from './source-reader';

export interface ManifestEntry {
  name: string;
  entry: string;
  words: string[];
  kind: ScriptActionSourceKind;
  line: number | null;
  unavailableReason?: string;
}

/**
 * Strip `//` and `/* ... *\/` comments from JSONC while preserving string
 * literals and token boundaries (comments become whitespace so adjacent tokens
 * never fuse, e.g. `t/**\/rue` stays invalid). Recognizes both LF and CR line
 * terminators and rejects unterminated block comments.
 */
function stripJsoncComments(content: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;
  while (i < content.length) {
    const ch = content[i] ?? '';
    const next = content[i + 1] ?? '';
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      out += ' ';
      i += 2;
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      let closed = false;
      while (i < content.length) {
        if (content[i] === '*' && content[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (content[i] === '\n' || content[i] === '\r') out += content[i];
        i += 1;
      }
      if (!closed) throw new Error('Unterminated JSONC comment.');
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseObject(
  content: string,
  jsonc = false,
): Record<string, unknown> {
  const source = jsonc ? stripJsoncComments(content) : content;
  const value: unknown = JSON.parse(source);
  if (!isRecord(value)) throw new Error('Invalid manifest.');
  return value;
}

const MAX_YAML_DEPTH = 32;
const MAX_YAML_NODES = 20_000;
const MAX_YAML_LINES = 20_000;

interface YamlBudget {
  nodes: number;
}

function consumeYamlNode(budget: YamlBudget): void {
  budget.nodes += 1;
  if (budget.nodes > MAX_YAML_NODES) {
    throw new Error('YAML node limit exceeded.');
  }
}

function isYamlQuoteStart(line: string, index: number): boolean {
  if (index === 0) return true;
  const prev = line[index - 1] ?? '';
  if (prev === '[' || prev === '{' || prev === ',') return true;
  if (prev !== ' ' && prev !== '\t') return false;
  let j = index - 1;
  while (j >= 0 && (line[j] === ' ' || line[j] === '\t')) j -= 1;
  if (j < 0) return true;
  const before = line[j] ?? '';
  return (
    before === ':' ||
    before === '-' ||
    before === '[' ||
    before === '{' ||
    before === ','
  );
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? '';
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'" && isYamlQuoteStart(line, i)) {
      inSingle = true;
      continue;
    }
    if (ch === '"' && isYamlQuoteStart(line, i)) {
      inDouble = true;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return line.slice(0, i);
    }
  }
  if (inSingle || inDouble) throw new Error('Unterminated YAML string.');
  return line;
}

function decodeYamlScalarToken(trimmed: string): unknown {
  if (
    trimmed === '' ||
    trimmed === 'null' ||
    trimmed === 'Null' ||
    trimmed === 'NULL' ||
    trimmed === '~'
  )
    return null;
  if (trimmed === 'true' || trimmed === 'True' || trimmed === 'TRUE')
    return true;
  if (trimmed === 'false' || trimmed === 'False' || trimmed === 'FALSE')
    return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function isSafeYamlKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '__proto__' &&
    value !== 'constructor' &&
    value !== 'prototype'
  );
}

function normalizeYamlKey(decoded: unknown): string {
  const normalized =
    typeof decoded === 'string'
      ? decoded
      : typeof decoded === 'number' || typeof decoded === 'boolean'
        ? String(decoded)
        : null;
  if (!isSafeYamlKey(normalized) || normalized.length === 0) {
    throw new Error('Unsupported YAML mapping key.');
  }
  return normalized;
}

function parseYamlKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error('Empty YAML mapping key.');
  return normalizeYamlKey(decodeYamlScalarToken(trimmed));
}

/**
 * Single-pass recursive-descent parser for YAML flow collections (`[...]` and
 * `{...}`), sharing `MAX_YAML_DEPTH` and `MAX_YAML_NODES` with block parsing
 * so deeply nested or large inline structures execute in O(N) time.
 */
class FlowYamlParser {
  private pos = 0;

  public constructor(
    private readonly text: string,
    private readonly budget: YamlBudget,
  ) {}

  public parse(depth: number): unknown {
    this.skipWs();
    const value = this.parseValue(depth);
    this.skipWs();
    if (this.pos !== this.text.length) {
      throw new Error('Trailing content in YAML flow expression.');
    }
    return value;
  }

  private skipWs(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  private parseValue(depth: number): unknown {
    if (depth > MAX_YAML_DEPTH) throw new Error('YAML nesting limit exceeded.');
    consumeYamlNode(this.budget);
    this.skipWs();
    const ch = this.text[this.pos];
    if (ch === '[') return this.parseArray(depth + 1);
    if (ch === '{') return this.parseObject(depth + 1);
    if (ch === '"') return this.parseDoubleQuoted();
    if (ch === "'") return this.parseSingleQuoted();
    return this.parsePlainScalar();
  }

  private parseArray(depth: number): unknown[] {
    if (depth > MAX_YAML_DEPTH) throw new Error('YAML nesting limit exceeded.');
    this.pos += 1; // '['
    const out: unknown[] = [];
    this.skipWs();
    if (this.text[this.pos] === ']') {
      this.pos += 1;
      return out;
    }
    while (this.pos < this.text.length) {
      out.push(this.parseValue(depth));
      this.skipWs();
      const ch = this.text[this.pos];
      if (ch === ',') {
        this.pos += 1;
        this.skipWs();
        if (this.text[this.pos] === ']') {
          this.pos += 1;
          return out;
        }
        continue;
      }
      if (ch === ']') {
        this.pos += 1;
        return out;
      }
      throw new Error('Expected "," or "]" in YAML flow sequence.');
    }
    throw new Error('Unterminated YAML flow sequence.');
  }

  private parseObject(depth: number): Record<string, unknown> {
    if (depth > MAX_YAML_DEPTH) throw new Error('YAML nesting limit exceeded.');
    this.pos += 1; // '{'
    const out: Record<string, unknown> = {};
    this.skipWs();
    if (this.text[this.pos] === '}') {
      this.pos += 1;
      return out;
    }
    while (this.pos < this.text.length) {
      this.skipWs();
      const key = this.parseKey();
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        throw new Error('Duplicate YAML mapping key.');
      }
      this.skipWs();
      if (this.text[this.pos] !== ':') {
        throw new Error('Expected ":" in YAML flow mapping.');
      }
      this.pos += 1;
      this.skipWs();
      consumeYamlNode(this.budget);
      const next = this.text[this.pos];
      const val = next === ',' || next === '}' ? null : this.parseValue(depth);
      out[key] = val;
      this.skipWs();
      const sep = this.text[this.pos];
      if (sep === ',') {
        this.pos += 1;
        this.skipWs();
        if (this.text[this.pos] === '}') {
          this.pos += 1;
          return out;
        }
        continue;
      }
      if (sep === '}') {
        this.pos += 1;
        return out;
      }
      throw new Error('Expected "," or "}" in YAML flow mapping.');
    }
    throw new Error('Unterminated YAML flow mapping.');
  }

  private parseKey(): string {
    const ch = this.text[this.pos];
    let raw: unknown;
    if (ch === '"') raw = this.parseDoubleQuoted();
    else if (ch === "'") raw = this.parseSingleQuoted();
    else {
      const start = this.pos;
      while (this.pos < this.text.length) {
        const c = this.text[this.pos];
        if (c === ':' || c === ',' || c === '}' || c === ']' || c === '\n') {
          break;
        }
        this.pos += 1;
      }
      raw = decodeYamlScalarToken(this.text.slice(start, this.pos).trim());
    }
    return normalizeYamlKey(raw);
  }

  private parseDoubleQuoted(): string {
    const start = this.pos;
    this.pos += 1; // opening '"'
    let escaped = false;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      this.pos += 1;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        const parsed: unknown = JSON.parse(this.text.slice(start, this.pos));
        if (typeof parsed !== 'string')
          throw new Error('Invalid YAML double-quoted scalar.');
        return parsed;
      }
    }
    throw new Error('Unterminated YAML double-quoted scalar.');
  }

  private parseSingleQuoted(): string {
    this.pos += 1; // opening "'"
    let out = '';
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      this.pos += 1;
      if (ch === "'") {
        if (this.text[this.pos] === "'") {
          out += "'";
          this.pos += 1;
        } else {
          return out;
        }
      } else {
        out += ch;
      }
    }
    throw new Error('Unterminated YAML single-quoted scalar.');
  }

  private parsePlainScalar(): unknown {
    const start = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === ',' || ch === ']' || ch === '}' || ch === '[' || ch === '{') {
        break;
      }
      this.pos += 1;
    }
    const raw = this.text.slice(start, this.pos).trim();
    if (raw.length === 0) throw new Error('Empty YAML flow value.');
    return decodeYamlScalarToken(raw);
  }
}

function parseYamlScalar(
  raw: string,
  depth: number,
  budget: YamlBudget,
): unknown {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return new FlowYamlParser(trimmed, budget).parse(depth);
  }
  consumeYamlNode(budget);
  return decodeYamlScalarToken(trimmed);
}

function flowBalanceDelta(text: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'" && isYamlQuoteStart(text, i)) {
      inSingle = true;
      continue;
    }
    if (ch === '"' && isYamlQuoteStart(text, i)) {
      inDouble = true;
      continue;
    }
    if (ch === '[' || ch === '{') delta += 1;
    else if (ch === ']' || ch === '}') delta -= 1;
  }
  return delta;
}

function findMappingColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'" && isYamlQuoteStart(text, i)) {
      inSingle = true;
      continue;
    }
    if (ch === '"' && isYamlQuoteStart(text, i)) {
      inDouble = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      depth -= 1;
      continue;
    }
    if (ch === ':' && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') return i;
    }
  }
  return -1;
}

const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?$/;

function isBlockScalarHeader(text: string): boolean {
  return BLOCK_SCALAR_HEADER_RE.test(text);
}

interface YamlLine {
  readonly indent: number;
  readonly text: string;
  readonly blank: boolean;
}

function collectBlockScalar(
  lines: readonly YamlLine[],
  start: number,
  parentIndent: number,
  header: string,
): { readonly value: string; readonly next: number } {
  const folded = header.startsWith('>');
  const chomp: 'strip' | 'keep' | 'clip' = header.includes('-')
    ? 'strip'
    : header.includes('+')
      ? 'keep'
      : 'clip';
  const collected: {
    readonly indent: number;
    readonly text: string;
    readonly blank: boolean;
  }[] = [];
  let index = start;
  const indentMatch = /[1-9]/.exec(header);
  let contentIndent: number | null = indentMatch
    ? parentIndent + Number(indentMatch[0])
    : null;
  while (index < lines.length) {
    const line = lines[index];
    if (!line) break;
    if (line.blank) {
      collected.push({ indent: 0, text: '', blank: true });
      index += 1;
      continue;
    }
    if (line.indent <= parentIndent) break;
    if (contentIndent === null) contentIndent = line.indent;
    if (line.indent < contentIndent) break;
    collected.push({
      indent: line.indent - contentIndent,
      text: line.text,
      blank: false,
    });
    index += 1;
  }
  let trailingBlanks = 0;
  while (collected.length > 0 && collected[collected.length - 1]?.blank) {
    collected.pop();
    trailingBlanks += 1;
  }
  let body = '';
  if (!folded) {
    body = collected
      .map((entry) =>
        entry.blank ? '' : `${' '.repeat(entry.indent)}${entry.text}`,
      )
      .join('\n');
  } else {
    let i = 0;
    while (i < collected.length) {
      const entry = collected[i];
      if (!entry) break;
      if (entry.blank) {
        let blankRun = 0;
        while (i < collected.length && collected[i]?.blank) {
          blankRun += 1;
          i += 1;
        }
        const nextEntry = collected[i];
        const prevEntry = collected[i - blankRun - 1];
        if (!prevEntry) {
          body += '\n'.repeat(blankRun);
        } else if (
          prevEntry.indent > 0 ||
          (nextEntry && nextEntry.indent > 0)
        ) {
          body += '\n'.repeat(blankRun + 1);
        } else {
          body += '\n'.repeat(blankRun);
        }
        continue;
      }
      const rendered = `${' '.repeat(entry.indent)}${entry.text}`;
      if (i > 0) {
        const prev = collected[i - 1];
        if (prev && !prev.blank) {
          body += prev.indent === 0 && entry.indent === 0 ? ' ' : '\n';
        }
      }
      body += rendered;
      i += 1;
    }
  }
  if (body.length === 0) {
    const value = chomp === 'keep' ? '\n'.repeat(trailingBlanks) : '';
    return { value, next: index };
  }
  const suffix =
    chomp === 'strip'
      ? ''
      : chomp === 'keep'
        ? `\n${'\n'.repeat(trailingBlanks)}`
        : '\n';
  return { value: `${body}${suffix}`, next: index };
}

function collectPlainScalarContinuation(
  lines: readonly YamlLine[],
  startText: string,
  startNextIndex: number,
  parentIndent: number,
): { readonly text: string; readonly next: number } {
  // Quoted scalars do not continue as plain multiline scalars.
  if (startText.startsWith('"') || startText.startsWith("'")) {
    return { text: startText, next: startNextIndex };
  }
  let combined = startText;
  let index = startNextIndex;
  let pendingBlanks = 0;
  let lastConsumed = startNextIndex;
  while (index < lines.length) {
    const line = lines[index];
    if (!line) break;
    if (line.blank) {
      pendingBlanks += 1;
      index += 1;
      continue;
    }
    if (line.indent <= parentIndent) break;
    combined +=
      pendingBlanks > 0
        ? `${'\n'.repeat(pendingBlanks)}${line.text}`
        : ` ${line.text}`;
    pendingBlanks = 0;
    index += 1;
    lastConsumed = index;
  }
  return { text: combined, next: lastConsumed };
}

function collectMultilineFlow(
  lines: readonly YamlLine[],
  startText: string,
  startNextIndex: number,
): { readonly text: string; readonly next: number } {
  let combined = startText;
  let balance = flowBalanceDelta(startText);
  let index = startNextIndex;
  while (balance > 0 && index < lines.length) {
    const line = lines[index];
    index += 1;
    if (!line || line.blank) continue;
    combined = `${combined} ${line.text}`;
    balance += flowBalanceDelta(line.text);
  }
  if (balance !== 0) {
    throw new Error('Unterminated multiline YAML flow collection.');
  }
  return { text: combined, next: index };
}

function nextNonBlank(lines: readonly YamlLine[], from: number): number {
  let index = from;
  while (index < lines.length && lines[index]?.blank) index += 1;
  return index;
}

function parseYamlBlock(
  lines: readonly YamlLine[],
  start: number,
  minIndent: number,
  depth: number,
  budget: YamlBudget,
): { readonly value: unknown; readonly next: number } {
  if (depth > MAX_YAML_DEPTH) throw new Error('YAML nesting limit exceeded.');
  const firstIdx = nextNonBlank(lines, start);
  if (firstIdx >= lines.length) return { value: null, next: firstIdx };
  const first = lines[firstIdx];
  if (!first || first.indent < minIndent)
    return { value: null, next: firstIdx };
  const blockIndent = first.indent;

  if (first.text === '-' || first.text.startsWith('- ')) {
    consumeYamlNode(budget);
    const items: unknown[] = [];
    let index = firstIdx;
    while (index < lines.length) {
      index = nextNonBlank(lines, index);
      if (index >= lines.length) break;
      const line = lines[index];
      if (!line || line.indent < blockIndent) break;
      if (line.indent > blockIndent)
        throw new Error('Invalid YAML sequence indentation.');
      if (line.text !== '-' && !line.text.startsWith('- ')) break;
      const rest = line.text.slice(1).trimStart();
      if (rest.length === 0) {
        consumeYamlNode(budget);
        const nested = parseYamlBlock(
          lines,
          index + 1,
          blockIndent + 1,
          depth + 1,
          budget,
        );
        items.push(nested.value);
        index = nested.next;
        continue;
      }
      if (isBlockScalarHeader(rest)) {
        consumeYamlNode(budget);
        const scalar = collectBlockScalar(lines, index + 1, blockIndent, rest);
        items.push(scalar.value);
        index = scalar.next;
        continue;
      }
      if (rest.startsWith('[') || rest.startsWith('{')) {
        const flow = collectMultilineFlow(lines, rest, index + 1);
        items.push(parseYamlScalar(flow.text, depth + 1, budget));
        index = flow.next;
        continue;
      }
      const colon = findMappingColon(rest);
      if (colon > 0) {
        consumeYamlNode(budget);
        const key = parseYamlKey(rest.slice(0, colon));
        const afterColon = rest.slice(colon + 1).trim();
        const entry: Record<string, unknown> = {};
        const itemEntryIndent = blockIndent + (line.text.length - rest.length);
        if (isBlockScalarHeader(afterColon)) {
          consumeYamlNode(budget);
          const scalar = collectBlockScalar(
            lines,
            index + 1,
            itemEntryIndent,
            afterColon,
          );
          entry[key] = scalar.value;
          index = scalar.next;
        } else if (afterColon.startsWith('[') || afterColon.startsWith('{')) {
          const flow = collectMultilineFlow(lines, afterColon, index + 1);
          entry[key] = parseYamlScalar(flow.text, depth + 1, budget);
          index = flow.next;
        } else if (afterColon.length > 0) {
          const plain = collectPlainScalarContinuation(
            lines,
            afterColon,
            index + 1,
            itemEntryIndent,
          );
          entry[key] = parseYamlScalar(plain.text, depth + 1, budget);
          index = plain.next;
        } else {
          consumeYamlNode(budget);
          const nested = parseYamlBlock(
            lines,
            index + 1,
            blockIndent + 1,
            depth + 1,
            budget,
          );
          entry[key] = nested.value;
          index = nested.next;
        }
        const siblingIdx = nextNonBlank(lines, index);
        if (siblingIdx < lines.length) {
          const sibling = lines[siblingIdx];
          if (sibling && sibling.indent >= itemEntryIndent) {
            const extra = parseYamlBlock(
              lines,
              siblingIdx,
              sibling.indent,
              depth + 1,
              budget,
            );
            if (isRecord(extra.value)) {
              for (const [k, v] of Object.entries(extra.value)) {
                if (Object.prototype.hasOwnProperty.call(entry, k)) {
                  throw new Error('Duplicate YAML mapping key.');
                }
                entry[k] = v;
              }
            }
            index = extra.next;
          }
        }
        items.push(entry);
        continue;
      }
      const plainItem = collectPlainScalarContinuation(
        lines,
        rest,
        index + 1,
        blockIndent,
      );
      items.push(parseYamlScalar(plainItem.text, depth + 1, budget));
      index = plainItem.next;
    }
    return { value: items, next: index };
  }

  consumeYamlNode(budget);
  const out: Record<string, unknown> = {};
  let index = firstIdx;
  while (index < lines.length) {
    index = nextNonBlank(lines, index);
    if (index >= lines.length) break;
    const line = lines[index];
    if (!line || line.indent < blockIndent) break;
    if (line.indent > blockIndent)
      throw new Error('Invalid YAML mapping indentation.');
    if (line.text === '-' || line.text.startsWith('- ')) break;
    const colon = findMappingColon(line.text);
    if (colon < 0) throw new Error('Invalid YAML mapping line.');
    const key = parseYamlKey(line.text.slice(0, colon));
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw new Error('Duplicate YAML mapping key.');
    }
    const rest = line.text.slice(colon + 1).trim();
    if (isBlockScalarHeader(rest)) {
      consumeYamlNode(budget);
      const scalar = collectBlockScalar(lines, index + 1, blockIndent, rest);
      out[key] = scalar.value;
      index = scalar.next;
      continue;
    }
    if (rest.startsWith('[') || rest.startsWith('{')) {
      const flow = collectMultilineFlow(lines, rest, index + 1);
      out[key] = parseYamlScalar(flow.text, depth + 1, budget);
      index = flow.next;
      continue;
    }
    if (rest.length > 0) {
      const plain = collectPlainScalarContinuation(
        lines,
        rest,
        index + 1,
        blockIndent,
      );
      out[key] = parseYamlScalar(plain.text, depth + 1, budget);
      index = plain.next;
      continue;
    }
    const nextIdx = nextNonBlank(lines, index + 1);
    const nextLine = lines[nextIdx];
    if (!nextLine || nextLine.indent <= blockIndent) {
      if (
        nextLine &&
        nextLine.indent === blockIndent &&
        (nextLine.text === '-' || nextLine.text.startsWith('- '))
      ) {
        const nested = parseYamlBlock(
          lines,
          nextIdx,
          blockIndent,
          depth + 1,
          budget,
        );
        out[key] = nested.value;
        index = nested.next;
      } else {
        consumeYamlNode(budget);
        out[key] = null;
        index += 1;
      }
      continue;
    }
    const nested = parseYamlBlock(
      lines,
      nextIdx,
      blockIndent + 1,
      depth + 1,
      budget,
    );
    out[key] = nested.value;
    index = nested.next;
  }
  return { value: out, next: index };
}

/**
 * Bounded, zero-dependency YAML subset parser for `pnpm-workspace.yaml` and
 * `Taskfile.yml`. Rejects YAML anchors, aliases, and tags before parsing,
 * bounds line count before allocating line entries, and shares depth and node
 * budgets across block and flow forms (including implicit nulls).
 */
export function parseYaml(content: string): unknown {
  if (/(?:^|[\s,[{])[*&!][^\s]/m.test(content))
    throw new Error('YAML aliases and tags are unsupported.');
  const lines: YamlLine[] = [];
  let inBlockScalarIndent: number | null = null;
  let lineStart = 0;
  let rawLineCount = 0;
  while (lineStart < content.length) {
    rawLineCount += 1;
    if (rawLineCount > MAX_YAML_LINES) {
      throw new Error('YAML line limit exceeded.');
    }
    const nl = content.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? content.length : nl;
    const raw =
      lineEnd > lineStart && content[lineEnd - 1] === '\r'
        ? content.slice(lineStart, lineEnd - 1)
        : content.slice(lineStart, lineEnd);
    lineStart = nl === -1 ? content.length + 1 : nl + 1;

    if (raw.trim() === '') {
      if (inBlockScalarIndent !== null) {
        lines.push({ indent: 0, text: '', blank: true });
      }
      continue;
    }
    if (raw.trim() === '---' || raw.trim() === '...') {
      inBlockScalarIndent = null;
      continue;
    }
    const leading = /^ */.exec(raw)?.[0].length ?? 0;
    if (raw[leading] === '\t') throw new Error('Tabs are unsupported in YAML.');
    if (inBlockScalarIndent !== null) {
      if (leading > inBlockScalarIndent) {
        lines.push({ indent: leading, text: raw.slice(leading), blank: false });
        continue;
      }
      inBlockScalarIndent = null;
    }
    const stripped = stripYamlComment(raw).trimEnd();
    const trimmed = stripped.slice(leading);
    if (trimmed.length === 0) continue;
    lines.push({ indent: leading, text: trimmed, blank: false });
    if (/^-\s+[^|>\s].*:\s*[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(trimmed)) {
      const afterDash = trimmed.slice(1).trimStart();
      inBlockScalarIndent = leading + (trimmed.length - afterDash.length);
    } else if (
      /:\s*[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(trimmed) ||
      /^-\s+[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(trimmed)
    ) {
      inBlockScalarIndent = leading;
    }
  }
  const firstIdx = nextNonBlank(lines, 0);
  if (firstIdx >= lines.length) return null;
  const budget: YamlBudget = { nodes: 0 };
  const first = lines[firstIdx];
  if (first && (first.text.startsWith('{') || first.text.startsWith('['))) {
    const flow = collectMultilineFlow(lines, first.text, firstIdx + 1);
    const trailing = nextNonBlank(lines, flow.next);
    if (trailing < lines.length) {
      throw new Error('Trailing unparsed YAML content.');
    }
    return new FlowYamlParser(flow.text, budget).parse(0);
  }
  const parsed = parseYamlBlock(lines, firstIdx, 0, 0, budget);
  if (nextNonBlank(lines, parsed.next) < lines.length) {
    throw new Error('Trailing unparsed YAML content.');
  }
  return parsed.value;
}

/**
 * Bounded linear-time parser for single-line literal string arrays in
 * `Cargo.toml` (e.g. `members = ["crates/*"]`). Avoids nested regex
 * quantifiers on malformed input.
 */
function parseLiteralTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new Error('Unsupported workspace array.');
  }
  const items: string[] = [];
  let i = 1;
  const end = trimmed.length - 1;
  const skipWs = (): void => {
    while (i < end && (trimmed[i] === ' ' || trimmed[i] === '\t')) i += 1;
  };
  skipWs();
  while (i < end) {
    const quote = trimmed[i];
    if (quote !== '"' && quote !== "'") {
      throw new Error('Unsupported workspace array.');
    }
    i += 1;
    const start = i;
    while (i < end && trimmed[i] !== quote) {
      const ch = trimmed[i];
      if (ch === '\r' || ch === '\n' || (quote === '"' && ch === '\\')) {
        throw new Error('Unsupported workspace array.');
      }
      i += 1;
    }
    if (i >= end || trimmed[i] !== quote) {
      throw new Error('Unsupported workspace array.');
    }
    items.push(trimmed.slice(start, i));
    i += 1;
    skipWs();
    if (i < end) {
      if (trimmed[i] !== ',') {
        throw new Error('Unsupported workspace array.');
      }
      i += 1;
      skipWs();
    }
  }
  return items;
}

export function literalTomlArray(
  content: string,
  section: string,
  key: string,
): string[] {
  let active = false;
  for (const line of content.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      active = header[1] === section;
      continue;
    }
    if (!active) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const field = line.slice(0, eq).trim();
    if (field !== key) continue;
    const rhs = stripYamlComment(line.slice(eq + 1)).trim();
    return parseLiteralTomlStringArray(rhs);
  }
  return [];
}

function parseManifestUncached(
  file: string,
  content: string,
  manager: string,
): ManifestEntry[] {
  const entries: ManifestEntry[] = [];
  const add = (
    name: string,
    words: string[],
    kind: ScriptActionSourceKind,
    line: number | null = null,
    sourceEntry?: string,
  ): void => {
    if (name && name.length <= 512 && !/[\0\r\n]/.test(name))
      entries.push({
        name,
        entry: sourceEntry ?? name,
        words,
        kind,
        line,
        ...(name.startsWith('-')
          ? {
              unavailableReason:
                'Option-like task names are unavailable for this command runner.',
            }
          : {}),
      });
  };
  if (
    file === 'package.json' ||
    file === 'composer.json' ||
    file.startsWith('deno.json')
  ) {
    const obj = parseObject(content, file.endsWith('jsonc'));
    const scripts = file.startsWith('deno') ? obj.tasks : obj.scripts;
    if (scripts !== undefined && !isRecord(scripts))
      throw new Error('Invalid script entries.');
    if (isRecord(scripts))
      for (const name of Object.keys(scripts).sort()) {
        if (file === 'package.json' && typeof scripts[name] === 'string')
          add(name, [manager, 'run', name], 'package-json');
        if (
          file === 'composer.json' &&
          !/^(pre-|post-)/.test(name) &&
          (typeof scripts[name] === 'string' || Array.isArray(scripts[name]))
        )
          add(name, ['composer', 'run', name], 'composer');
        if (
          file.startsWith('deno') &&
          (typeof scripts[name] === 'string' || isRecord(scripts[name]))
        )
          add(name, ['deno', 'task', name], 'deno');
      }
  } else if (/^(GNUmakefile|Makefile|makefile)$/.test(file)) {
    content.split(/\r?\n/).forEach((line, i) => {
      const match =
        /^([A-Za-z0-9_][A-Za-z0-9_.-]*(?: +[A-Za-z0-9_][A-Za-z0-9_.-]*)*)\s*:(?![:=])([^=]*)$/.exec(
          line,
        );
      if (match?.[1])
        for (const name of match[1].split(/ +/))
          add(name, ['make', name], 'makefile', i + 1);
    });
  } else if (/^(justfile|Justfile|\.justfile)$/.test(file)) {
    let privateRecipe = false;
    content.split(/\r?\n/).forEach((line, i) => {
      if (/^\[.*\bprivate\b/.test(line)) {
        privateRecipe = true;
        return;
      }
      if (/^(?:import|mod|alias|set|export)\b/.test(line)) return;
      const match = /^([A-Za-z][\w-]*)(?:\s+[^:=]*)?\s*:(?![=])/.exec(line);
      if (match?.[1] && !privateRecipe)
        add(match[1], ['just', match[1]], 'justfile', i + 1);
      if (line.trim() && !line.startsWith('#') && !line.startsWith('['))
        privateRecipe = false;
    });
  } else if (/^Taskfile/.test(file) || /^taskfile/.test(file)) {
    const obj = parseYaml(content);
    if (!isRecord(obj) || !isRecord(obj.tasks))
      throw new Error('Invalid Taskfile tasks.');
    for (const name of Object.keys(obj.tasks).sort()) {
      const task = obj.tasks[name];
      if (
        typeof task === 'string' ||
        Array.isArray(task) ||
        (isRecord(task) && task.internal !== true)
      )
        add(name, ['task', name], 'taskfile');
    }
  } else if (file === 'pyproject.toml') {
    let section = '';
    content.split(/\r?\n/).forEach((line, i) => {
      const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
      if (header) {
        section = header[1] ?? '';
        return;
      }
      const match =
        /^([A-Za-z_][\w-]*)\s*=\s*(?:'[^'\r\n]*'|"[^"\\\r\n]*")\s*(?:#.*)?$/.exec(
          line,
        );
      if (match?.[1] && section === 'tool.poe.tasks')
        add(
          match[1],
          ['poe', match[1]],
          'pyproject',
          i + 1,
          `${section}.${match[1]}`,
        );
      if (
        match?.[1] &&
        section === 'tool.pdm.scripts' &&
        !match[1].startsWith('_')
      )
        add(
          match[1],
          ['pdm', 'run', match[1]],
          'pyproject',
          i + 1,
          `${section}.${match[1]}`,
        );
    });
  } else if (file === 'Cargo.toml') {
    if (/^\s*\[(?:package|workspace)\]/m.test(content))
      for (const action of ['build', 'test', 'clippy', 'fmt'])
        add(action, ['cargo', action], 'cargo');
  } else if (file === 'go.mod' && /^module\s+\S+/m.test(content)) {
    add('build', ['go', 'build', './...'], 'go');
    add('test', ['go', 'test', './...'], 'go');
  }
  return entries;
}

export async function packageManager(
  reader: SourceReader,
  pkg: string,
  manifest: string | undefined,
): Promise<{ manager: string; evidence: string; unavailableReason?: string }> {
  let explicit: unknown;
  if (manifest) {
    try {
      explicit = parseObject(manifest).packageManager;
    } catch {
      /* Manifest parsing reports separately. */
    }
  }
  if (typeof explicit === 'string') {
    const manager = explicit.split('@')[0];
    if (manager && ['pnpm', 'yarn', 'bun', 'npm'].includes(manager))
      return { manager, evidence: explicit };
    reader.diagnose(
      pkg ? `${pkg}/package.json` : 'package.json',
      'unsupported',
      'Unknown package manager; using lockfile precedence.',
    );
  }
  // Only the lockfile's presence selects the manager, so its contents are
  // never read: lockfiles routinely exceed the source limit, and dependency
  // updates must not invalidate script approvals.
  for (const directory of pkg ? ['', pkg] : ['']) {
    for (const [file, manager] of [
      ['pnpm-lock.yaml', 'pnpm'],
      ['yarn.lock', 'yarn'],
      ['bun.lock', 'bun'],
      ['bun.lockb', 'bun'],
      ['package-lock.json', 'npm'],
    ] as const) {
      const name = directory ? `${directory}/${file}` : file;
      const failures = reader.failureCount;
      const present = await reader.exists(name);
      if (!present && reader.failureCount > failures)
        return {
          manager,
          evidence: `${name}:unverified`,
          unavailableReason:
            'Package manager evidence could not be verified. Rescan after fixing the source.',
        };
      if (present) return { manager, evidence: name };
    }
  }
  return { manager: 'npm', evidence: 'npm-default' };
}

const manifestCache = new Map<string, ManifestEntry[]>();
/** Cache bounded parser results by exact source digest; discovery inputs are always read again. */
export function parseManifest(
  file: string,
  content: string,
  manager: string,
  sourceDigest: string,
): ManifestEntry[] {
  const key = JSON.stringify([file, manager, sourceDigest]);
  const previous = manifestCache.get(key);
  if (previous)
    return previous.map((entry) => ({ ...entry, words: [...entry.words] }));
  const unique = new Map<string, ManifestEntry>();
  for (const entry of parseManifestUncached(file, content, manager)) {
    const identity = JSON.stringify([entry.kind, entry.entry]);
    if (!unique.has(identity)) unique.set(identity, entry);
  }
  const entries = Array.from(unique.values()).slice(0, 201);
  manifestCache.set(key, entries);
  if (manifestCache.size > 128) {
    const first = manifestCache.keys().next().value;
    if (first) manifestCache.delete(first);
  }
  return entries.map((entry) => ({ ...entry, words: [...entry.words] }));
}
