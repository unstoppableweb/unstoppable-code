import { MORE_CREDENTIAL_NAMES } from '@canopy/core-runtime/node/vault/saved-secret-values';
import { SECRET_ASSIGNMENT_KEYS_SOURCE } from '@canopy/protocol/secret-redaction';

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

const COUNTED = `tokens\\\\{0,31}["'\`]?\\s{0,9}[:=]\\s{0,9}\\d[\\d.,]{0,31}(?![\\w-])`;
export const SECRET_NAME_SOURCE = `(?!${COUNTED})(?:${SECRET_ASSIGNMENT_KEYS_SOURCE}|authorization|cookie|${MORE_CREDENTIAL_NAMES}|(?<=[_-])(?:pass|pat|pin)(?![a-z]))\\d{0,32}(?:[_-](?!(?:count|limit|budget|usage|total|size|length)s?(?![a-z]))[\\w-]{1,64}(?![\\w-]))?`;

const SEPARATORS = [
  `\\\\{0,31}(?:["'\`]\\]?)?\\s*[?!+|&]{0,2}[:=]+>?`,
  `\\\\{0,31}["'\`]\\s*(?:[,>]|value\\s*=)`,
  `(?<=(?<![\\w-])--?[\\w-]{0,199})(?:[^\\S\\n]+|,\\s*|[\"'\`]?\\n\\s{0,99}-\\s+)(?=[^-\\s])`,
  `(?<=(?<!\\w)<[\\w.:-]{0,128})(?:\\s[^<>\\n]{0,256})?>`,
];
const NAME = new RegExp(
  `${SECRET_NAME_SOURCE}(?:${SEPARATORS.join('|')})[^\\S\\n]*`,
  'gim',
);
const NAME_FIELD = new RegExp(
  `(?:name|key|label)\\\\{0,31}["'\`]?\\s{0,9}[:=>]\\s{0,9}(?:\\\\{0,31}["'\`][^"'\`\\n]{0,200}?${SECRET_NAME_SOURCE}\\\\{0,31}["'\`]|["'\`]?[^"'\`\\n,;:={}]{0,200}?${SECRET_NAME_SOURCE}["'\`]?[^\\S\\n]*(?=[,;}\\])#<\\\\]|$))`,
  'gim',
);
const ORDINARY_NAME = /(?:name|key|label)\\*["'`]?\s*[:=>]/i;
const VALUE_FIELD =
  /(?<![\w.-])[\w.-]{0,64}?value[\w.-]{0,64}\\*["'`]?(?:\s*[:=>]+|(?<=(?<![\w-])--?[\w-]{0,199}\\{0,31}["'`]?)(?:[^\S\n]+|\s*,\s*)(?=[^-\s]))[^\S\n]*/gi;
const SECRET_NAME = new RegExp(SECRET_NAME_SOURCE, 'i');
const JOINED_LINES = /(?:[^\n]*\\\r?\n)*[^\n]*/g;
const STARTS_LINE = /^[+-]?\s*(?:-\s+)?\\*["'`]?[\w.-]*$/;
const ENDS_AT_SPACE = /(?:=|\w\s+)$/;
const QUOTE = /(?:[bfru]{1,2}|[$@]{1,2})?(\\{0,31})(["'`])(\2\2)?/iy;
const CLOSED = /(?=[\s,;)}\]]|$)(?![^\S\n]*(?:\n[^\S\n]+)?\+)/y;
const GOES_ON =
  /^(?:(?:[!&]\S{0,99}[^\S\n]+){0,3}[|>]|#|\\{1,31}[nr])|(?:^|[\\+])\s*$/;
const JOINED_BELOW = /\n[^\S\n]+\+/y;
const HEREDOC = /(?<!<)<<[-~]?[^\S\n]*[\\"']?(\w{1,99})/;
const SPACES = /\s*/y;
const LIST_ITEM = /^[+-]?\s*-\s(?!\s)/;
const OPENS_BLOCK = /\{\s*$/;
const OPENS_OR_CLOSES =
  /(?<!\w)(?:[bfru]{1,2})?(\\{0,31}["'`])|[([{]|([)\]}])|\n/gi;
const BLANK_LINE = /\n[^\S\n]*(?:\n|$)/g;

const matchAfter = (
  pattern: RegExp,
  text: string,
  at: number,
): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

const lineStart = (text: string, at: number): number =>
  at === 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1;

export const lineEnd = (text: string, at: number): number => {
  const end = text.indexOf('\n', at);
  return end < 0 ? text.length : end;
};

const withoutDiffSign = (line: string): string => line.replace(/^[+-]/, ' ');

const indent = (line: string): number =>
  LIST_ITEM.test(line)
    ? line.search(/-\s/)
    : line.length - withoutDiffSign(line).trimStart().length;

function heredocEnd(text: string, end: number, heredoc: string): number {
  for (let from = end + 1; from <= text.length;) {
    const to = lineEnd(text, from);
    if (withoutDiffSign(text.slice(from, to)).trim() === heredoc) return to;
    from = to + 1;
  }
  return text.length;
}

function valueBelow(text: string, line: string, lineTo: number): number {
  const first = lineTo + (matchAfter(SPACES, text, lineTo)?.[0].length ?? 0);
  if (first === text.length) return lineTo;
  const outer = indent(line);
  let end = LIST_ITEM.test(line)
    ? lineEnd(text, first)
    : (matchAfter(BLANK_LINE, text, first)?.index ?? text.length);
  for (let from = end + 1; from <= text.length;) {
    const to = lineEnd(text, from);
    const next = text.slice(from, to);
    if (next.trim() !== '') {
      if (indent(next) <= outer) break;
      end = to;
    }
    from = to + 1;
  }
  return end;
}

function quoteEnd(text: string, from: number, mark: string): number {
  if (/^(.)\1\1$/.test(mark)) return text.indexOf(mark, from);
  const quote = mark.slice(-1);
  let at = text.indexOf(quote, from);
  for (; at >= 0; at = text.indexOf(quote, at + 1)) {
    let slashes = 0;
    while (at - slashes > from && text[at - slashes - 1] === '\\') slashes += 1;
    if (slashes % (2 * mark.length) === mark.length - 1)
      return at - mark.length + 1;
  }
  return -1;
}

function allClosed(text: string, from: number, least: number): number {
  const needed: string[] = [];
  let found = matchAfter(OPENS_OR_CLOSES, text, from);
  while (found) {
    const { 0: sign, 1: quote, 2: closes, index } = found;
    let next = index + sign.length;
    if (quote !== undefined) {
      const end = quoteEnd(text, next, quote);
      if (end < 0) return text.length;
      next = end + quote.length;
    } else if (closes !== undefined) {
      if (needed.length === 0) return lineEnd(text, Math.max(least, index));
      if (needed[needed.length - 1] === closes) needed.pop();
    } else if (sign !== '\n') needed.push(')]}'['([{'.indexOf(sign)]);
    else if (needed.length === 0 && index >= least) return index;
    found = matchAfter(OPENS_OR_CLOSES, text, next);
  }
  return text.length;
}

function restOfLine(text: string, from: number, last: number): number {
  const lineTo = lineEnd(text, last);
  const heredoc = HEREDOC.exec(text.slice(from, lineTo))?.[1];
  const least =
    heredoc === undefined ? lineTo : heredocEnd(text, lineTo, heredoc);
  const end = allClosed(text, from, least);
  if (
    !GOES_ON.test(text.slice(from, end)) &&
    !matchAfter(JOINED_BELOW, text, end)
  )
    return end;
  const line = lineStart(text, from);
  const below = valueBelow(text, text.slice(line, lineEnd(text, line)), end);
  return allClosed(text, from, below);
}

function itemAround(
  text: string,
  name: RegExpExecArray,
  from: number,
): TextRange {
  let start = lineStart(text, name.index);
  const after = name.index + name[0].length;
  const first = lineEnd(text, after);
  const below = (): number =>
    text.slice(after, first).trim() === ''
      ? restOfLine(text, first, first)
      : first;
  if (!STARTS_LINE.test(text.slice(start, name.index)))
    return { start, end: below() };
  let end = first;
  const line = text.slice(start, end);
  const isItem = LIST_ITEM.test(line);
  const width = indent(line) + (isItem ? 2 : 0);
  while (!isItem && start > from) {
    const above = lineStart(text, start - 1);
    const read = text.slice(above, start - 1);
    if (width === 0 && read.trim() === '') break;
    start = above;
    if (read.trim() !== '' && indent(read) < width) break;
  }
  for (let at = end + 1; at <= text.length;) {
    const to = lineEnd(text, at);
    const read = text.slice(at, to);
    if (read.trim() === '' ? width === 0 : indent(read) < width) break;
    if (read.trim() !== '') end = to;
    at = to + 1;
  }
  return { start, end: isItem || end - start > line.length ? end : below() };
}

function valueAt(text: string, from: number, savedEnd?: number): TextRange {
  if (savedEnd && matchAfter(CLOSED, text, savedEnd))
    return { start: from, end: savedEnd };
  const quote = matchAfter(QUOTE, text, from);
  if (!quote) return { start: from, end: restOfLine(text, from, from) };
  const [opened, slashes, mark, more = ''] = quote;
  const closing = slashes + mark + more;
  const start = from + opened.length;
  const end = quoteEnd(text, start, closing);
  if (end < 0) return { start, end: text.length };
  const after = end + closing.length;
  return matchAfter(CLOSED, text, after) &&
    !HEREDOC.test(text.slice(start, end))
    ? { start, end }
    : { start, end: restOfLine(text, from, after) };
}

interface Entry {
  readonly width: number;
  readonly values: { start: number; end: number; width: number }[];
  isNamed: boolean;
  isSecret: boolean;
}

const entryAt = (width: number): Entry => ({
  width,
  values: [],
  isNamed: false,
  isSecret: false,
});

function linesNaming(text: string): ReadonlySet<number> {
  const lines = new Set<number>();
  let [from, to] = [0, lineEnd(text, 0)];
  for (const { index } of text.matchAll(NAME_FIELD)) {
    while (to < index) [from, to] = [to + 1, lineEnd(text, to + 1)];
    lines.add(from);
  }
  return lines;
}

function linesWithBoth(text: string): ReadonlySet<number> {
  const lines = new Set<number>();
  for (const { 0: joined, index } of text.matchAll(JOINED_LINES))
    if (joined.search(VALUE_FIELD) >= 0 && SECRET_NAME.test(joined))
      for (let at = 0; at <= joined.length; at = lineEnd(joined, at) + 1)
        lines.add(index + at);
  return lines;
}

function hiddenEntries(text: string): readonly Entry[] {
  const secretLines = linesNaming(text);
  const withBoth = linesWithBoth(text);
  if (secretLines.size + withBoth.size === 0) return [];
  const besideName = entryAt(-1);
  const outside = entryAt(-1);
  const entries = [outside];
  let entry = outside;
  let value: Entry['values'][number] | undefined;
  for (let from = 0; from <= text.length;) {
    const to = lineEnd(text, from);
    const line = text.slice(from, to);
    if (withoutDiffSign(line).trim() !== '') {
      const width = indent(line);
      if (value && width > value.width) value.end = to;
      else value = undefined;
      if (LIST_ITEM.test(line) || OPENS_BLOCK.test(line)) {
        entry = entryAt(width);
        entries.push(entry);
      } else if (width <= entry.width) entry = outside;
      if (secretLines.has(from)) entry.isSecret = true;
      else if (ORDINARY_NAME.test(line)) entry.isNamed = true;
      for (const { 0: field, index } of line.matchAll(VALUE_FIELD)) {
        value = {
          start: from + index + field.length,
          end: 0,
          width,
        };
        entry.values.push(value);
        if (withBoth.has(from)) besideName.values.push(value);
      }
    }
    from = to + 1;
  }
  if (secretLines.size === 0) return [besideName];
  const isPaired = entries.every(
    ({ isSecret, values }) => !isSecret || values.length > 0,
  );
  return entries
    .filter(({ isNamed, isSecret }) => !(isPaired && isNamed && !isSecret))
    .concat(besideName);
}

function valuesNearNames(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let done = 0;
  for (const { start: from, end: below } of hiddenEntries(text)
    .flatMap(({ values }) => values)
    .sort((a, b) => a.start - b.start)) {
    if (from < done) continue;
    const { start, end } = valueAt(text, from);
    done = Math.max(end, below);
    if (start < done) ranges.push({ start, end: done });
  }
  return ranges;
}

export function namedSecretValues(
  text: string,
  saved: ReadonlyMap<number, number>,
): TextRange[] {
  const values = valuesNearNames(text);
  let field = matchAfter(NAME_FIELD, text, 0);
  for (let from = 0; field; field = matchAfter(NAME_FIELD, text, from)) {
    const item = itemAround(text, field, from);
    values.push(item);
    from = item.end;
  }
  NAME.lastIndex = 0;
  for (let name = NAME.exec(text); name; name = NAME.exec(text)) {
    const from = NAME.lastIndex;
    const savedEnd = ENDS_AT_SPACE.test(name[0]) ? saved.get(from) : undefined;
    const { start, end } = valueAt(text, from, savedEnd);
    if (start < end) values.push({ start, end });
    NAME.lastIndex = Math.max(from, end);
  }
  return values;
}
