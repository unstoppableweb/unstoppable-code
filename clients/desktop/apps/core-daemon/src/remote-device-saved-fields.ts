import { chatTitleWords } from '@canopy/protocol';
import { AhoCorasickAutomaton } from '@canopy/protocol/agent-secrets';

export const HIDDEN = '<redacted>';
export const TERMINAL_CODE = new RegExp(
  `(?:${String.fromCharCode(0x1b)}\\[|${String.fromCharCode(0x9b)})[0-?]*[ -/]*[@-~]`,
  'g',
);
export const MAX_ESCAPE_LEVELS = 5;

const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g;
const JSON_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);

export function jsonUnescaped(text: string): string {
  return text.replace(
    JSON_ESCAPE,
    (escape: string, hex?: string, char?: string): string =>
      hex === undefined
        ? (JSON_ESCAPES.get(char ?? '') ?? escape)
        : String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

const HTML_ESCAPE = /&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));?/gi;
const HTML_SIGNS: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

export function htmlUnescaped(text: string): string {
  return text.replace(
    HTML_ESCAPE,
    (_: string, decimal?: string, hex?: string, name?: string): string => {
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return (
        HTML_SIGNS.get(name?.toLowerCase() ?? '') ??
        (code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd')
      );
    },
  );
}

const isJson = (value: string): boolean => {
  if (!/^\s*[[{]/.test(value)) return false;
  try {
    JSON.parse(value.trim());
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
};

const JSON_NAME = /^(\s*"(?:[^"\\]|\\.)*":) /gm;
const WIDEST_INDENT = 64;
const MOST_BLANKS = 500_000;
interface Unprinted {
  readonly start: string;
  readonly value?: unknown;
  readonly indent: number;
}
const printed = (json: unknown, isFlat = false): string => {
  const parts: string[] = [];
  let blanks = 0;
  const lineAt = (width: number): string => {
    if (width <= WIDEST_INDENT) return `\n${' '.repeat(width)}`;
    blanks += width;
    const isShort = isFlat || blanks > MOST_BLANKS;
    return `\n${' '.repeat(isShort ? 0 : width)}`;
  };
  const left: Unprinted[] = [{ start: '', value: json, indent: 0 }];
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { start, value, indent } = next;
    parts.push(start);
    if (value === undefined) continue;
    const isList = Array.isArray(value);
    const entries: [string, unknown][] =
      typeof value === 'object' && value !== null ? Object.entries(value) : [];
    if (entries.length === 0) {
      parts.push(JSON.stringify(value));
      continue;
    }
    const inside = indent + 2;
    parts.push(isList ? '[' : '{');
    left.push({ start: lineAt(indent) + (isList ? ']' : '}'), indent });
    for (let at = entries.length - 1; at >= 0; at -= 1) {
      const [name, entry] = entries[at];
      left.push({
        start: `${at > 0 ? ',' : ''}${lineAt(inside)}${isList ? '' : `${JSON.stringify(name)}: `}`,
        value: entry,
        indent: inside,
      });
    }
    if (!isFlat && blanks > MOST_BLANKS) return printed(json, true);
  }
  return parts.join('');
};
export const inLines = (value: string): string[] => {
  if (!isJson(value)) return [];
  const json = printed(JSON.parse(value.trim()));
  const lines = json.replace(/,$/gm, '');
  return [lines, lines.replace(JSON_NAME, '$1')];
};

const MARK = /\p{M}/gu;
const LINE_END = /\r(?=\n|$)/g;
const reduced = (text: string): string =>
  text
    .replace(LINE_END, '')
    .replace(MARK, '')
    .normalize('NFD')
    .replace(MARK, '');

const MIXED_END = /\r[\r\p{M}]/u;
const LINE_ENDS = /(?<![\r\p{M}])[\r\p{M}]+(?=\n|$)/gu;
const withEvenEnds = (text: string): string =>
  text.replace(LINE_ENDS, (end) => (MIXED_END.test(end) ? '' : end));

const SIGNS = /[^\p{L}\p{N}]+/gu;
const bare = (text: string): string =>
  text
    .replace(SIGNS, '')
    .normalize('NFKD')
    .replace(SIGNS, '')
    .toLowerCase()
    .toUpperCase();

const JSON_PART = /"([^"\\]*(?:\\.[^"\\]*)*)"(\s*:)?|-?\d[^\s,}\]]*|[{}]/g;
const LAST_ZEROS = /(?:\.|(\.\d*[1-9]))0+(?=e|$)/i;
const SHORTEST_FIELD = 7;
const LONGEST_NAME = 64;
interface SavedField {
  readonly name: string;
  readonly value: string;
  readonly isTitle: boolean;
}
const savedFields = (json: string): SavedField[] => {
  const fields: SavedField[] = [];
  const names = [''];
  for (const { 0: part, 1: text, 2: colon } of json.matchAll(JSON_PART)) {
    const name = names[names.length - 1];
    const saved = text === undefined ? part : jsonUnescaped(text);
    if (part === '{') names.push('');
    else if (part === '}') names.pop();
    else if (colon !== undefined) names[names.length - 1] = bare(saved);
    else if (name && [...name, ...bare(saved)].length >= SHORTEST_FIELD)
      for (const value of text === undefined
        ? [part, part.replace(LAST_ZEROS, '$1')]
        : [saved])
        for (const spelling of new Set([value, chatTitleWords(value)]))
          for (const read of [spelling, withEvenEnds(spelling)])
            fields.push({
              name,
              value: reduced(read),
              isTitle: spelling !== value,
            });
  }
  return fields.filter(({ value }) => bare(value) !== '');
};

interface NameEnd {
  readonly before: Map<string, NameEnd>;
  isName: boolean;
}
interface SavedValue {
  readonly value: string;
  readonly names: NameEnd;
}
interface SavedValues {
  readonly list: readonly SavedValue[];
  readonly search: AhoCorasickAutomaton;
}
const withNames = (fields: readonly SavedField[]): SavedValues => {
  const values = new Map<string, SavedValue>();
  for (const { name, value } of fields) {
    const saved: SavedValue = values.get(value) ?? {
      value,
      names: { before: new Map(), isName: false },
    };
    values.set(value, saved);
    let end = saved.names;
    for (const letter of [...name].slice(-LONGEST_NAME).reverse()) {
      const next: NameEnd = end.before.get(letter) ?? {
        before: new Map(),
        isName: false,
      };
      end.before.set(letter, next);
      end = next;
    }
    end.isName = true;
  }
  const list = [...values.values()];
  return { list, search: new AhoCorasickAutomaton([...values.keys()]) };
};

const PLAIN_LETTER = /[a-z\d]/i;
const ANY_LETTER = /[\p{L}\p{N}]/u;
const lettersOf = (sign: string): string => {
  if (!ANY_LETTER.test(sign)) return '';
  return sign < '\u0080' && PLAIN_LETTER.test(sign)
    ? sign.toUpperCase()
    : bare(sign);
};

const signBefore = (text: string, end: number): string =>
  text.slice(end - ((text.codePointAt(end - 2) ?? 0) > 0xffff ? 2 : 1), end);
const LETTER =
  /(?=\p{L})[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]|\p{Nd}/u;
const NEXT_SIGNS = 64;
interface Budget {
  steps: number;
}
const goesOn = (
  value: string,
  text: string,
  end: number,
  budget: Budget,
): boolean => {
  if (!LETTER.test(value.slice(-1))) return false;
  let next = text.slice(end, end + NEXT_SIGNS);
  if (/^[\\&]/.test(next)) {
    budget.steps -= next.length;
    for (let level = 1; level < MAX_ESCAPE_LEVELS; level += 1)
      next = reduced(jsonUnescaped(htmlUnescaped(next)));
  }
  return LETTER.test(String.fromCodePoint(next.codePointAt(0) ?? 0));
};

const MOST_STEPS = 1_000_000;
const STEPS_PER_SIGN = 64;
const PIECE = 1_024;
const PLAIN_LINE = /^[\t -~]*$/;
const heldIn = (
  lines: readonly string[],
  { list, search }: SavedValues,
  budget: Budget,
): Iterable<number> => {
  const starts: number[] = [];
  const codeEnds = new Set<number>();
  let text = '';
  for (const line of lines) {
    starts.push(text.length);
    if (PLAIN_LINE.test(line)) text += line;
    else
      for (const part of line.split(TERMINAL_CODE)) {
        text += reduced(part);
        codeEnds.add(text.length);
      }
    text += '\n';
  }
  const rowOf = (at: number): number => {
    let [low, high] = [0, starts.length];
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (starts[middle] <= at) low = middle;
      else high = middle;
    }
    return low;
  };
  const nameBefore = (names: NameEnd, end: number): number => {
    let known: NameEnd | undefined = names;
    let [start, found] = [end, -1];
    while (start > 0 && known !== undefined && budget.steps > 0) {
      const sign = signBefore(text, start);
      const letters = [...lettersOf(sign)].reverse();
      start -= sign.length;
      budget.steps -= 1 + letters.length;
      for (const letter of letters) {
        known = known?.before.get(letter);
        if (known?.isName) found = start;
      }
    }
    return found;
  };
  const held = new Set<number>();
  const check = (index: number, end: number): void => {
    budget.steps -= 1;
    const saved = list[index];
    const start = nameBefore(saved.names, end - saved.value.length);
    if (start < 0) return;
    if (!codeEnds.has(end) && goesOn(saved.value, text, end, budget)) return;
    for (let row = rowOf(start); starts[row] < end; row += 1) {
      budget.steps -= 1;
      held.add(row);
    }
  };
  let state = AhoCorasickAutomaton.START;
  for (let at = 0; at < text.length && budget.steps > 0; at += PIECE)
    state = search.scan(text.slice(at, at + PIECE), state, at, check);
  return budget.steps > 0 ? held : lines.keys();
};

const MAYBE_ESCAPED = /[\\&]/;
export type SavedFieldScreen = (
  text: string,
  shown: string,
  isTyped: boolean,
) => string;

export function createSavedFieldScreen(
  values: readonly string[],
): SavedFieldScreen {
  const fields = values.filter(isJson).flatMap(savedFields);
  if (fields.length === 0) return (_, shown) => shown;
  const anySpelling = withNames(fields);
  const asSaved = withNames(fields.filter(({ isTitle }) => !isTitle));

  return (text, shown, isTyped) => {
    const wanted = isTyped ? asSaved : anySpelling;
    const lines = text.split('\n');
    const steps = MOST_STEPS + STEPS_PER_SIGN * text.length;
    const [budget, evenBudget] = [{ steps }, { steps }];
    const hidden = new Set<number>();
    const plain = lines.map((line) => line.replace(TERMINAL_CODE, ''));
    let forms = plain.join('\n') === text ? [lines] : [lines, plain];
    for (let level = 1; forms.length > 0; level += 1) {
      for (const form of forms) {
        if (hidden.size < lines.length)
          for (const row of heldIn(form, wanted, budget)) hidden.add(row);
        const even = form.map(withEvenEnds);
        const isChanged = even.some((line, row) => line !== form[row]);
        if (isChanged && hidden.size < lines.length)
          for (const row of heldIn(even, wanted, evenBudget)) hidden.add(row);
      }
      if (hidden.size === lines.length) break;
      const next = new Map<string, string[]>();
      for (const form of forms)
        for (const unescaped of [jsonUnescaped, htmlUnescaped]) {
          const decoded = form.map((line) =>
            MAYBE_ESCAPED.test(line) ? unescaped(line) : line,
          );
          if (level < MAX_ESCAPE_LEVELS) next.set(decoded.join('\n'), decoded);
          else
            for (const [row, line] of decoded.entries())
              if (line !== form[row]) hidden.add(row);
        }
      for (const form of forms) next.delete(form.join('\n'));
      forms = [...next.values()];
    }
    if (hidden.size === 0) return shown;
    const left = shown.split('\n');
    const rowsOf = (from: number, to: number): string[] =>
      lines
        .slice(from, to)
        .map((line, at) => (hidden.has(from + at) ? HIDDEN : line));
    if (left.length === lines.length)
      return left
        .map((line, row) => (hidden.has(row) ? HIDDEN : line))
        .join('\n');
    const most = Math.min(left.length, lines.length) - 1;
    let [first, last] = [0, 0];
    while (first < most && left[first] === lines[first]) first += 1;
    while (
      last < most - first &&
      left[left.length - 1 - last] === lines[lines.length - 1 - last]
    )
      last += 1;
    const end = lines.length - last;
    return [...rowsOf(0, first), HIDDEN, ...rowsOf(end, lines.length)].join(
      '\n',
    );
  };
}
