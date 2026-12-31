const MAX_REPEAT = 1000;
const MAX_REPEAT_PRODUCT = 1000;
const QUANTIFIER_START = new Set('*+?{');
const MAX_DEPTH = 64;
const MAX_PATTERN_LENGTH = 1024;
const MAX_EXPANDED_SIZE = 1_000_000;
const ESCAPE_LETTERS = new Set('aftnrvxdDsSwWbBAzpPQ');
const CLASS_ESCAPE_LETTERS = new Set('aftnrvxdDsSwWpP');
const CLASS_LIKE_ESCAPES = new Set('dDsSwWpP');
const CATEGORY_LETTERS = new Set('CLMNPSZ');
const POSIX_CLASSES = new Set([
  'alnum',
  'alpha',
  'ascii',
  'blank',
  'cntrl',
  'digit',
  'graph',
  'lower',
  'print',
  'punct',
  'space',
  'upper',
  'word',
  'xdigit',
]);
function propertyKey(name: string): string {
  return name.toLowerCase().replace(/[\s_-]/g, '');
}

const PROPERTY_NAMES: ReadonlySet<string> = new Set(
  [
    'Any',
    'ASCII',
    'Assigned',
    'Cn',
    'LC',
    'C',
    'Cc',
    'Cf',
    'Co',
    'Cs',
    'L',
    'Ll',
    'Lm',
    'Lo',
    'Lt',
    'Lu',
    'M',
    'Mc',
    'Me',
    'Mn',
    'N',
    'Nd',
    'Nl',
    'No',
    'P',
    'Pc',
    'Pd',
    'Pe',
    'Pf',
    'Pi',
    'Po',
    'Ps',
    'S',
    'Sc',
    'Sk',
    'Sm',
    'So',
    'Z',
    'Zl',
    'Zp',
    'Zs',
    'Other',
    'Control',
    'Format',
    'Private_Use',
    'Surrogate',
    'Letter',
    'Lowercase_Letter',
    'Modifier_Letter',
    'Other_Letter',
    'Titlecase_Letter',
    'Uppercase_Letter',
    'Mark',
    'Combining_Mark',
    'Spacing_Mark',
    'Enclosing_Mark',
    'Nonspacing_Mark',
    'Number',
    'Decimal_Number',
    'Letter_Number',
    'Other_Number',
    'Punctuation',
    'Connector_Punctuation',
    'Dash_Punctuation',
    'Close_Punctuation',
    'Final_Punctuation',
    'Initial_Punctuation',
    'Other_Punctuation',
    'Open_Punctuation',
    'Symbol',
    'Currency_Symbol',
    'Modifier_Symbol',
    'Math_Symbol',
    'Other_Symbol',
    'Separator',
    'Line_Separator',
    'Paragraph_Separator',
    'Space_Separator',
    'Adlam',
    'Ahom',
    'Arabic',
    'Armenian',
    'Avestan',
    'Balinese',
    'Bamum',
    'Batak',
    'Bengali',
    'Bhaiksuki',
    'Bopomofo',
    'Brahmi',
    'Braille',
    'Buginese',
    'Buhid',
    'Carian',
    'Chakma',
    'Cham',
    'Cherokee',
    'Chorasmian',
    'Common',
    'Coptic',
    'Cuneiform',
    'Cypriot',
    'Cyrillic',
    'Deseret',
    'Devanagari',
    'Dogra',
    'Duployan',
    'Elbasan',
    'Elymaic',
    'Ethiopic',
    'Georgian',
    'Glagolitic',
    'Gothic',
    'Grantha',
    'Greek',
    'Gujarati',
    'Gurmukhi',
    'Han',
    'Hangul',
    'Hanunoo',
    'Hatran',
    'Hebrew',
    'Hiragana',
    'Inherited',
    'Javanese',
    'Kaithi',
    'Kannada',
    'Katakana',
    'Kawi',
    'Kharoshthi',
    'Khmer',
    'Khojki',
    'Khudawadi',
    'Lao',
    'Latin',
    'Lepcha',
    'Limbu',
    'Lisu',
    'Lycian',
    'Lydian',
    'Mahajani',
    'Makasar',
    'Malayalam',
    'Mandaic',
    'Manichaean',
    'Marchen',
    'Medefaidrin',
    'Miao',
    'Modi',
    'Mongolian',
    'Mro',
    'Multani',
    'Myanmar',
    'Nabataean',
    'Nandinagari',
    'Newa',
    'Nko',
    'Nushu',
    'Ogham',
    'Oriya',
    'Osage',
    'Osmanya',
    'Palmyrene',
    'Phoenician',
    'Rejang',
    'Runic',
    'Samaritan',
    'Saurashtra',
    'Sharada',
    'Shavian',
    'Siddham',
    'Sinhala',
    'Sogdian',
    'Soyombo',
    'Sundanese',
    'Syriac',
    'Tagalog',
    'Tagbanwa',
    'Takri',
    'Tamil',
    'Tangsa',
    'Tangut',
    'Telugu',
    'Thaana',
    'Thai',
    'Tibetan',
    'Tifinagh',
    'Tirhuta',
    'Toto',
    'Ugaritic',
    'Vai',
    'Vithkuqi',
    'Wancho',
    'Yezidi',
    'Yi',
  ].map(propertyKey),
);

type Next = number | undefined;

function boundedIndexOf(
  p: string,
  search: string,
  from: number,
  limit: number,
): number {
  const found = p.slice(from, from + limit + search.length).indexOf(search);
  return found < 0 ? -1 : from + found;
}

const isSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdfff;
const isOctal = (c: string | undefined): boolean =>
  c !== undefined && c >= '0' && c <= '7';
const isHex = (c: string | undefined): boolean =>
  c !== undefined && /^[0-9A-Fa-f]$/.test(c);
const isDigit = (c: string | undefined): boolean =>
  c !== undefined && c >= '0' && c <= '9';

function unicodeClass(p: string, i: number): Next {
  const open = p[i + 2];
  if (open !== '{')
    return open !== undefined && CATEGORY_LETTERS.has(open) ? i + 3 : undefined;
  const close = boundedIndexOf(p, '}', i + 3, 64);
  if (close < 0) return undefined;
  const name = p.slice(i + 3, close).replace(/^\^/, '');
  if (!PROPERTY_NAMES.has(propertyKey(name))) return undefined;
  return close + 1;
}

function hexEscape(p: string, i: number): Next {
  if (p[i + 2] === '{') {
    const close = boundedIndexOf(p, '}', i + 3, 8);
    const digits = close < 0 ? '' : p.slice(i + 3, close);
    return /^[0-9A-Fa-f]{1,6}$/.test(digits) &&
      Number.parseInt(digits, 16) <= 0x10ffff
      ? close + 1
      : undefined;
  }
  return isHex(p[i + 2]) && isHex(p[i + 3]) ? i + 4 : undefined;
}

function letterEscape(p: string, i: number, c: string, inClass: boolean): Next {
  if (!(inClass ? CLASS_ESCAPE_LETTERS : ESCAPE_LETTERS).has(c))
    return undefined;
  if (c === 'x') return hexEscape(p, i);
  if (c === 'p' || c === 'P') return unicodeClass(p, i);
  if (c !== 'Q') return i + 2;
  const end = p.indexOf('\\E', i + 2);
  return end < 0 ? p.length : end + 2;
}

function escape(p: string, i: number, inClass: boolean): Next {
  const c = p[i + 1];
  if (c === undefined) return undefined;
  if (c === '0' || (isOctal(c) && isOctal(p[i + 2]))) {
    let end = i + 2;
    while (end < i + 4 && isOctal(p[end])) end++;
    return end;
  }
  if (isDigit(c)) return undefined;
  if (/^[A-Za-z]$/.test(c)) return letterEscape(p, i, c, inClass);
  return c.charCodeAt(0) < 0x80 ? i + 2 : undefined;
}

const CONTROL_ESCAPES = new Map([
  ['a', 7],
  ['f', 12],
  ['t', 9],
  ['n', 10],
  ['r', 13],
  ['v', 11],
]);

function escapedCode(p: string, j: number, end: number): number | undefined {
  const c = p[j + 1] ?? '';
  if (CLASS_LIKE_ESCAPES.has(c)) return undefined;
  const control = CONTROL_ESCAPES.get(c);
  if (control !== undefined) return control;
  if (c === 'x')
    return Number.parseInt(p.slice(j + 2, end).replace(/[{}]/g, ''), 16);
  if (isOctal(c)) return Number.parseInt(p.slice(j + 1, end), 8);
  return c.charCodeAt(0);
}

function classAtom(
  p: string,
  j: number,
): { end: number; code?: number } | undefined {
  if (p[j] === '[' && p[j + 1] === ':') {
    const close = boundedIndexOf(p, ':]', j + 2, 16);
    const name = close < 0 ? '' : p.slice(j + 2, close).replace(/^\^/, '');
    return POSIX_CLASSES.has(name) ? { end: close + 2 } : undefined;
  }
  if (p[j] === '\\') {
    const end = escape(p, j, true);
    return end === undefined
      ? undefined
      : { end, code: escapedCode(p, j, end) };
  }
  const code = p.codePointAt(j) ?? 0;
  if (isSurrogate(code)) return undefined;
  return { end: j + (code > 0xffff ? 2 : 1), code };
}

function bracketClass(p: string, i: number): Next {
  let j = i + 1;
  if (p[j] === '^') j++;
  let first = true;
  while (j < p.length) {
    if (p[j] === ']' && !first) return j + 1;
    first = false;
    const low = classAtom(p, j);
    if (low === undefined) return undefined;
    j = low.end;
    if (low.code === undefined) continue;
    if (p[j] !== '-' || p[j + 1] === ']' || p[j + 1] === undefined) continue;
    const high = classAtom(p, j + 1);
    if (high?.code === undefined || high.code < low.code) return undefined;
    j = high.end;
  }
  return undefined;
}

const REPEAT = /\{(\d+)(,(\d*))?\}/y;

function repeat(
  p: string,
  i: number,
): { end: number; count: number } | undefined | 'literal' {
  REPEAT.lastIndex = i;
  const match = REPEAT.exec(p);
  if (!match) return 'literal';
  const min = Number(match[1]);
  const max = match[3] ? Number(match[3]) : min;
  if (min > MAX_REPEAT || max > MAX_REPEAT || max < min) return undefined;
  const count = match[2] !== undefined && !match[3] ? min : max;
  return { end: i + match[0].length, count };
}

function groupOpen(
  p: string,
  i: number,
  names: Set<string>,
): { next: number; opens: boolean } | undefined {
  const rest = p.slice(i + 2, i + 2 + 256);
  if (rest.startsWith(':')) return { next: i + 3, opens: true };
  const named = /^P?<([A-Za-z0-9_]+)>/.exec(rest);
  if (named?.[1] !== undefined) {
    if (names.has(named[1])) return undefined;
    names.add(named[1]);
    return { next: i + 2 + named[0].length, opens: true };
  }
  const flags = /^[imsU]*(?:-[imsU]+)?([):])/.exec(rest);
  if (!flags) return undefined;
  return { next: i + 2 + flags[0].length, opens: flags[1] === ':' };
}

interface ScanState {
  depth: number;
  repeatable: boolean;
  readonly names: Set<string>;
  atom: number;
  readonly products: number[];
  largest: number;
}

function noteProduct(state: ScanState, product: number): void {
  state.largest = Math.max(state.largest, product);
  const last = state.products.length - 1;
  state.products[last] = Math.max(state.products[last] ?? 1, product);
}

function quantifier(p: string, i: number, state: ScanState): Next | 'literal' {
  const counted = p[i] === '{' ? repeat(p, i) : { end: i + 1, count: 1 };
  if (counted === 'literal') return 'literal';
  if (counted === undefined || !state.repeatable) return undefined;
  const product = state.atom * counted.count;
  if (product > MAX_REPEAT_PRODUCT) return undefined;
  noteProduct(state, product);
  const end = counted.end;
  state.repeatable = false;
  return p[end] === '?' ? end + 1 : end;
}

function openGroup(state: ScanState, next: number): Next {
  if (state.depth >= MAX_DEPTH) return undefined;
  state.depth++;
  state.products.push(1);
  return next;
}

function groupStep(p: string, i: number, state: ScanState): Next {
  if (p[i + 1] === '*') return undefined;
  state.repeatable = false;
  if (p[i + 1] !== '?') return openGroup(state, i + 1);
  const group = groupOpen(p, i, state.names);
  if (group === undefined) return undefined;
  return group.opens ? openGroup(state, group.next) : group.next;
}

function plainStep(p: string, i: number, state: ScanState): Next {
  const c = p[i];
  state.repeatable = c !== '|' && c !== '^' && c !== '$';
  const code = p.codePointAt(i) ?? 0;
  if (isSurrogate(code)) return undefined;
  return i + (code > 0xffff ? 2 : 1);
}

function emptyQuote(p: string, i: number, end: Next): boolean {
  if (p[i + 1] !== 'Q' || end === undefined) return false;
  return end === i + 2 || (end === i + 4 && p.startsWith('\\E', i + 2));
}

function step(p: string, i: number, state: ScanState): Next {
  const c = p[i];
  if (!QUANTIFIER_START.has(c ?? '') && c !== ')') state.atom = 1;
  if (c === '\\') {
    const end = escape(p, i, false);
    state.repeatable =
      !/^[bBAz]$/.test(p[i + 1] ?? '') && !emptyQuote(p, i, end);
    return end;
  }
  if (c === '[') {
    state.repeatable = true;
    return bracketClass(p, i);
  }
  if (c === '(') return groupStep(p, i, state);
  if (c === ')') {
    if (state.depth === 0) return undefined;
    state.depth--;
    state.atom = state.products.pop() ?? 1;
    noteProduct(state, state.atom);
    state.repeatable = true;
    return i + 1;
  }
  if (QUANTIFIER_START.has(c ?? '')) {
    const end = quantifier(p, i, state);
    if (end !== 'literal') return end;
  }
  return plainStep(p, i, state);
}

export function agyAcceptsPattern(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return false;
  const state: ScanState = {
    depth: 0,
    repeatable: false,
    names: new Set(),
    atom: 1,
    products: [1],
    largest: 1,
  };
  let i = 0;
  while (i < pattern.length) {
    const next = step(pattern, i, state);
    if (next === undefined) return false;
    i = next;
  }
  return (
    state.depth === 0 && pattern.length * state.largest <= MAX_EXPANDED_SIZE
  );
}
