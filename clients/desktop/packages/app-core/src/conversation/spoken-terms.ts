const SPOKEN_LETTER_A = 'ae';

const RESPELLINGS: ReadonlyMap<string, string> = new Map([
  ['OAuth', 'oh auth'],
  ['macOS', 'mac O S'],
  ['iOS', 'I O S'],
  ['iPhone', 'I phone'],
  ['Anthropic', 'ann thropic'],
  ['hardlink', 'hard link'],
  ['hardlinks', 'hard links'],
  ['tsconfig', 'T S config'],
  ['JSON', 'jason'],
  ['PostgreSQL', 'postgres Q L'],
  ['npm', 'N P M'],
  ['pnpm', 'P N P M'],
  ['npx', 'N P X'],
  ['gpt', 'G P T'],
  ['EPERM', 'E perm'],
  ['ENOENT', 'E no ent'],
  ['EACCES', 'E access'],
  ['EEXIST', 'E exist'],
]);

const CAPS_WORDS: ReadonlySet<string> = new Set([
  'NOT',
  'AND',
  'THE',
  'ALL',
  'CAN',
  'BUT',
  'FOR',
  'YES',
  'YOU',
  'WHY',
  'NOW',
  'NEW',
  'ANY',
  'ARE',
  'OUT',
  'OFF',
  'ONE',
  'TWO',
  'USE',
  'ADD',
  'END',
  'OK',
  'NO',
  'ON',
  'IN',
  'IT',
  'IS',
  'IF',
  'OR',
  'TO',
  'DO',
  'GO',
  'BE',
  'BY',
  'AS',
  'AT',
  'AN',
  'ME',
  'MY',
  'WE',
  'HE',
  'UP',
  'US',
  'SO',
  'OF',
  'WHO',
  'TRY',
  'SEE',
  'TOO',
  'OUR',
  'SAY',
  'MAY',
  'DAY',
  'WAY',
  'KEY',
  'ITS',
  'OWN',
  'OLD',
  'ASK',
  'ACT',
  'AGO',
  'APP',
  'SHE',
  'YET',
  'PRO',
  'EAT',
  'ICE',
  'OIL',
  'AIR',
  'ID',
  'PR',
  'URL',
  'UI',
  'API',
]);

const SPELLED_ALWAYS: ReadonlySet<string> = new Set([
  'UUID',
  'OIDC',
  'IEEE',
  'FAQ',
  'DIY',
]);

const CODE_ACRONYMS: ReadonlySet<string> = new Set([
  'npm',
  'pnpm',
  'npx',
  'tsc',
  'pr',
  'ci',
  'id',
  'ui',
  'api',
  'url',
  'cli',
  'ipc',
  'gh',
  'db',
  'js',
  'ts',
  'sdk',
  'jwt',
]);

const EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'json',
  'md',
  'yaml',
  'yml',
  'css',
  'html',
  'svg',
  'png',
  'sh',
  'py',
  'toml',
  'txt',
  'wav',
]);

const LEADING = new Set(['(', '[', '{', '"', "'"]);
const TRAILING = new Set([
  ')',
  ']',
  '}',
  '"',
  "'",
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  '…',
]);
const VOWEL = /[AEIOUY]/;
const NON_ASCII_LETTER = /(?![A-Za-z])\p{L}/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{7,}$/i;
const ORDINAL_OR_PLURAL = /^\d+(?:st|nd|rd|th|s)$/i;
const INITIALS = /^(?:[A-Za-z]\.)+[A-Za-z]?$/;
const TICKET = /^([A-Z]{2,10})-(\d+)$/;
const NUMBER_UNIT = /^(\d+(?:\.\d+)?)([A-Za-z]+)$/;
const LINE_SUFFIX = /(?::\d+){1,2}(?:-\d+)?$/;
const CAMEL_PIECE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+(?:\.\d+)*/g;
const CAMEL_HUMP = /[a-z][A-Z]|[A-Z][A-Z][a-z]/;
const BRAND_CASE = /^[A-Z][a-z]+[A-Z][a-z]+$/;
const SENTENCE_END = /[.!?…]["')\]]*$/;
const AMOUNT = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const PERCENT = new RegExp(`^([+-]?)(${AMOUNT})(?:[-–](${AMOUNT}))?%$`);
const MONEY = /^([+-]?)\$(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(k|K|M|B|bn)?$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COMPACT_DATE = /^((?:19|20)\d{2})(\d{2})(\d{2})$/;
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const MAGNITUDES: ReadonlyMap<string, string> = new Map([
  ['k', 'thousand'],
  ['K', 'thousand'],
  ['M', 'million'],
  ['B', 'billion'],
  ['bn', 'billion'],
]);
const MONEY_WORD_MAGNITUDE = new RegExp(
  String.raw`\$(${AMOUNT})\s+(thousand|million|billion)(?![\w-])(?:\s+dollars?\b)?`,
  'gi',
);
const MONEY_WORD_ADJECTIVE = new RegExp(
  String.raw`\$(${AMOUNT})(?=\s+(?:(?:thousand|million|billion)-dollar\b|(?:(?:thousand|million|billion)\s+)?dollar(?:\s+[a-z]|-)))`,
  'gi',
);
const MONEY_WORD_UNIT = new RegExp(
  String.raw`(\$${AMOUNT})\s+dollars?\b(?!-)`,
  'gi',
);
const MAGNITUDE_SUFFIXES: ReadonlyMap<string, string> = new Map([
  ['thousand', 'k'],
  ['million', 'M'],
  ['billion', 'B'],
]);
const RANGE_WORDS: ReadonlySet<string> = new Set([
  'step',
  'steps',
  'phase',
  'part',
  'parts',
  'page',
  'pages',
  'chapter',
  'section',
  'week',
  'weeks',
  'day',
  'days',
  'top',
  'level',
  'round',
  'line',
  'lines',
  'item',
  'items',
  'row',
  'rows',
  'col',
  'column',
  'columns',
]);

function dottedNumber(text: string, minDots: number): boolean {
  const segments = text.split('.');
  return segments.length > minDots && segments.every((s) => /^\d+$/.test(s));
}

function speakNumber(text: string): string {
  if (dottedNumber(text, 2)) return text.split('.').join(' point ');
  const decimal = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d+)\.(\d+)$/.exec(text);
  if (!decimal) return text;
  const whole = (decimal[2] ?? '').replace(/,/g, '');
  const digits = [...(decimal[3] ?? '')].join(' ');
  return signed(decimal[1] ?? '', `${whole} point ${digits}`);
}

function speakDate(match: RegExpExecArray | null): string | null {
  if (!match) return null;
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  const month = MONTHS[monthNumber - 1];
  const day = Number(match[3]);
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  if (month === undefined || day < 1 || day > daysInMonth) return null;
  return `${month} ${day} ${match[1] ?? ''}`;
}

function speakSegment(segment: string, code: boolean): string {
  if (dottedNumber(segment, 1)) return segment.split('.').join(' point ');
  return speakDate(COMPACT_DATE.exec(segment)) ?? speakPart(segment, code);
}

function signed(sign: string, said: string): string {
  if (sign === '-') return `minus ${said}`;
  return sign === '+' ? `plus ${said}` : said;
}

function counted(count: string, unit: string): string {
  return `${count} ${unit}${count === '1' ? '' : 's'}`;
}

function speakAmount(part: string): string | null {
  const percent = PERCENT.exec(part);
  if (percent) {
    const number = (text: string): string =>
      speakNumber(text.replace(/,/g, ''));
    const low = number(percent[2] ?? '');
    const said = percent[3] ? `${low} to ${number(percent[3])}` : low;
    return signed(percent[1] ?? '', `${said} percent`);
  }
  const money = MONEY.exec(part);
  if (!money) return null;
  const whole = (money[2] ?? '').replace(/,/g, '');
  const fraction = money[3];
  const magnitude = MAGNITUDES.get(money[4] ?? '');
  const number = fraction === undefined ? whole : `${whole}.${fraction}`;
  let said: string;
  if (magnitude !== undefined)
    said = `${speakNumber(number)} ${magnitude} dollars`;
  else if (fraction === undefined) said = counted(whole, 'dollar');
  else if (fraction.length !== 2) said = `${speakNumber(number)} dollars`;
  else {
    const cents = String(Number(fraction));
    const parts = [
      Number(whole) > 0 || cents === '0' ? counted(whole, 'dollar') : '',
      cents === '0' ? '' : counted(cents, 'cent'),
    ].filter(Boolean);
    said = parts.join(' and ');
  }
  return signed(money[1] ?? '', said);
}

function spell(word: string): string {
  return [...word].map((c) => (c === 'A' ? SPOKEN_LETTER_A : c)).join(' ');
}

function spelled(word: string): boolean {
  if (CAPS_WORDS.has(word)) return false;
  if (SPELLED_ALWAYS.has(word)) return true;
  if (word.length === 2 || !VOWEL.test(word)) return true;
  if (word.length !== 3) return false;
  const [a = '', b = '', c = ''] = word;
  return VOWEL.test(a) || !VOWEL.test(b) || VOWEL.test(c);
}

function speakWhole(part: string): string | null {
  const respelled = RESPELLINGS.get(part);
  if (respelled !== undefined) return respelled;
  if (NON_ASCII_LETTER.test(part)) return part;
  const said = speakAmount(part) ?? speakDate(ISO_DATE.exec(part));
  if (said !== null) return said;
  if (!/[A-Za-z]/.test(part)) return speakNumber(part);
  if (UUID.test(part)) return part;
  if (HEX.test(part) && /\d/.test(part) && /[a-f]/i.test(part)) return part;
  if (ORDINAL_OR_PLURAL.test(part) || INITIALS.test(part)) return part;
  const version = /^v(\d[\d.]*)$/.exec(part)?.[1];
  if (
    version !== undefined &&
    (dottedNumber(version, 0) || /^\d+$/.test(version))
  )
    return `version ${version.split('.').join(' point ')}`;
  const suffixed = /^([\d.]+)[-+](.+)$/.exec(part);
  if (suffixed && dottedNumber(suffixed[1] ?? '', 2))
    return `${speakNumber(suffixed[1] ?? '')} ${speakPart(suffixed[2] ?? '', true)}`;
  const ticket = TICKET.exec(part);
  if (ticket) {
    const prefix = ticket[1] ?? '';
    const said =
      prefix.length <= 3 || !VOWEL.test(prefix) ? spell(prefix) : prefix;
    return `${said} ${ticket[2] ?? ''}`;
  }
  return null;
}

function speakPath(part: string, code: boolean): string {
  const segments = part.split('/').filter(Boolean);
  const last = segments[segments.length - 1] ?? '';
  const rooted = /^(?:\/|\.\.?\/|~\/)/.test(part);
  if (rooted || hasExtension(last) || (code && segments.length >= 3))
    return speakPart(last, true);
  if (segments.every((s) => /^[A-Za-z]$/.test(s)))
    return spell(segments.join('').toUpperCase());
  return segments.map((s) => speakPart(s, true)).join(' ');
}

function hasExtension(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

function speakDotted(part: string, code: boolean): string | null {
  if (!/\D\.|\.\D|^\.|\.$/.test(part)) return null;
  const segments = part.split('.');
  const [first = '', ...rest] = segments;
  if (rest.length === 0) return null;
  const named = (s: string): boolean => /^[A-Za-z0-9_-]+$/.test(s);
  if ((first !== '' && !named(first)) || !rest.every(named)) return null;
  if (
    !code &&
    (first.length === 1 ||
      !rest.every((s) => s.length >= 2 && /^[a-z0-9]/.test(s)))
  )
    return null;
  const spoken = segments.map((s, i) => {
    if (s === '') return '';
    if (i === segments.length - 1 && EXTENSIONS.has(s.toLowerCase()))
      return speakPart(s.toUpperCase(), true);
    return speakPart(s, true);
  });
  return spoken.join(' dot ').trim();
}

function speakHyphenated(segments: readonly string[], code: boolean): string {
  const out: string[] = [];
  let version: string[] = [];
  const close = (): void => {
    if (version.length > 0) out.push(version.join(' point '));
    version = [];
  };
  segments.forEach((s, i) => {
    const short = /^\d{1,2}$/.test(s);
    const next = segments[i + 1] ?? '';
    const previous = segments[i - 1] ?? '';
    if (
      short &&
      (version.length > 0 ||
        (/[A-Za-z]/.test(previous) &&
          !RANGE_WORDS.has(previous.toLowerCase()) &&
          /^\d{1,2}$/.test(next)))
    ) {
      version.push(s);
      return;
    }
    close();
    out.push(speakSegment(s, code));
  });
  close();
  return out.join(' ');
}

function speakIdentifier(part: string, code: boolean): string | null {
  const bare = part.replace(/^--?(?=[A-Za-z])/, '');
  if (bare !== part) return speakPart(bare, code);
  if (!/^[A-Za-z0-9_:-]+$/.test(part.replace(/(?<=\d)\.(?=\d)/g, '')))
    return null;
  if (/[_:]/.test(part)) {
    const segments = part.split(/::|[_:]/).filter(Boolean);
    const capsCount = segments.filter((s) => /^[A-Z][A-Z0-9]*$/.test(s)).length;
    const lowered =
      part.includes('_') && capsCount >= 2
        ? segments.map((s) =>
            /^[A-Z]+$/.test(s) && !spelled(s) ? s.toLowerCase() : s,
          )
        : segments;
    return lowered.map((s) => speakSegment(s, true)).join(' ');
  }
  if (part.includes('-')) {
    const segments = part.split('-').filter(Boolean);
    return segments.length > 1 ? speakHyphenated(segments, code) : null;
  }
  const pieces = part.match(CAMEL_PIECE) ?? [];
  if (pieces.length < 2 || pieces.join('') !== part) return null;
  const hump = CAMEL_HUMP.test(part);
  if (hump && !code && BRAND_CASE.test(part)) return null;
  return pieces
    .map((p) =>
      speakSegment(/^[A-Z]+$/.test(p) ? p : p.toLowerCase(), code || hump),
    )
    .join(' ');
}

function speakWord(part: string, code: boolean): string {
  const word = code && CODE_ACRONYMS.has(part) ? part.toUpperCase() : part;
  return /^[A-Z]{2,}$/.test(word) && spelled(word) ? spell(word) : word;
}

function speakPart(part: string, code: boolean): string {
  const whole = speakWhole(part);
  if (whole !== null) return whole;
  if (part.includes('/')) return speakPath(part, code);
  const unit = NUMBER_UNIT.exec(part);
  if (unit) {
    const letters = unit[2] ?? '';
    const said =
      /^[a-z]+$/.test(letters) && !/[aeiouy]/.test(letters)
        ? letters.toUpperCase()
        : letters;
    return `${speakNumber(unit[1] ?? '')} ${speakPart(said, code)}`;
  }
  if (part.includes('.')) {
    const dotted = speakDotted(part, code);
    if (dotted !== null) return dotted;
  }
  return speakIdentifier(part, code) ?? speakWord(part, code);
}

function peel(token: string): [string, string, string] {
  let start = 0;
  while (start < token.length && LEADING.has(token.charAt(start))) start += 1;
  let end = token.length;
  while (end > start && TRAILING.has(token.charAt(end - 1))) end -= 1;
  return [token.slice(0, start), token.slice(start, end), token.slice(end)];
}

function speakToken(raw: string, code: boolean): string {
  const [lead, peeled, trail] = peel(raw.replace(/\(\)([.,;:!?…]*)$/, '$1'));
  if (!peeled) return raw;
  let core = peeled;
  const line = LINE_SUFFIX.exec(core);
  if (line && hasExtension(core.slice(0, line.index)))
    core = core.slice(0, line.index);
  let suffix = '';
  if (core.endsWith("'s")) {
    suffix = "'s";
    core = core.slice(0, -2);
  } else if (/[A-Z]{2}s$/.test(core)) {
    suffix = 's';
    core = core.slice(0, -1);
  }
  if (!core) return raw;
  let spoken = speakPart(core, code);
  if (suffix === 's' && /(?:^|\s)[A-Z]$/.test(spoken)) suffix = "'s";
  spoken += suffix;
  return `${lead}${spoken}${trail}`;
}

export function speakTerms(text: string, code: boolean): string {
  const stripped = code
    ? text
        .replace(/#L\d+(?:-L?\d+)?/g, '')
        .replace(/\\/g, '/')
        .replace(/[^\p{L}\p{N}._\-/:~\s]+/gu, ' ')
    : text
        .replace(MONEY_WORD_ADJECTIVE, '$1')
        .replace(MONEY_WORD_UNIT, '$1')
        .replace(
          MONEY_WORD_MAGNITUDE,
          (_match, amount: string, word: string) =>
            `$${amount}${MAGNITUDE_SUFFIXES.get(word.toLowerCase()) ?? ''}`,
        );
  const prepared = /[\p{L}\p{N}]/u.test(stripped) ? stripped : text;
  const out: string[] = [];
  let previous = '';
  for (const token of prepared.split(/\s+/)) {
    if (!token) continue;
    let spoken = speakToken(token, code);
    if (
      SENTENCE_END.test(previous) &&
      /^[^A-Za-z]*[A-Z]/.test(token) &&
      /^[^A-Za-z]*[a-z]/.test(spoken)
    )
      spoken = spoken.replace(/[a-z]/, (c) => c.toUpperCase());
    out.push(spoken);
    previous = token;
  }
  return out.join(' ');
}
