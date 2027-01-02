export interface FileLinkLineLocation {
  readonly line: number;
  readonly lineEnd?: number;
}

export interface ParsedFileLinkHref {
  readonly href: string;
  readonly location: FileLinkLineLocation | null;
}

export interface LeadingLineSuffixMatch {
  readonly length: number;
  readonly location: FileLinkLineLocation;
}

const SUFFIX_SOURCE =
  ':(\\d+)(?:-(\\d+)|:(\\d+)(?:-(\\d+):(\\d+))?)?|#L(\\d+)(?:-L?(\\d+)|C(\\d+))?';
const WHOLE_SUFFIX = new RegExp(`^(?:${SUFFIX_SOURCE})$`);
const LEADING_SUFFIX = new RegExp(`^(?:${SUFFIX_SOURCE})`);

const SUFFIX_CHARACTER = /[0-9:#LC-]/;
const PROSE_SPACE = /\s/;
const CLOSING_DELIMITERS = new Set([
  ')',
  ']',
  '}',
  '>',
  '"',
  "'",
  '`',
  '’',
  '”',
]);
const SENTENCE_PUNCTUATION = new Set(['.', ',', ';', '!', '?']);

function positiveSafeInteger(digits: string | undefined): number | null {
  if (digits === undefined) return null;
  const value = Number(digits);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function locationFromMatch(
  match: RegExpExecArray,
): FileLinkLineLocation | null {
  const hash = match[6] !== undefined;
  const lineDigits = hash ? match[6] : match[1];
  const endDigits = hash ? match[7] : (match[2] ?? match[4]);
  const columnDigits = hash ? [match[8]] : [match[3], match[5]];

  const line = positiveSafeInteger(lineDigits);
  if (line === null) return null;
  for (const digits of columnDigits) {
    if (digits !== undefined && positiveSafeInteger(digits) === null)
      return null;
  }
  if (endDigits === undefined) return { line };
  const lineEnd = positiveSafeInteger(endDigits);
  if (lineEnd === null) return null;
  return lineEnd > line ? { line, lineEnd } : { line };
}

export function parseFileLinkLineSuffix(href: string): ParsedFileLinkHref {
  const unchanged: ParsedFileLinkHref = { href, location: null };
  let runStart = href.length;
  while (runStart > 0 && SUFFIX_CHARACTER.test(href.charAt(runStart - 1)))
    runStart -= 1;
  let suffixStart = -1;
  for (let index = runStart; index < href.length; index += 1) {
    const character = href.charAt(index);
    if (character === ':' || character === '#') {
      suffixStart = index;
      break;
    }
  }
  if (suffixStart <= 0) return unchanged;

  const match = WHOLE_SUFFIX.exec(href.slice(suffixStart));
  if (match === null) return unchanged;
  const location = locationFromMatch(match);
  if (location === null) return unchanged;
  return { href: href.slice(0, suffixStart), location };
}

function isClosingOrSpace(character: string): boolean {
  return (
    character === '' ||
    PROSE_SPACE.test(character) ||
    CLOSING_DELIMITERS.has(character)
  );
}

export function matchLeadingLineSuffix(
  text: string,
): LeadingLineSuffixMatch | null {
  const match = LEADING_SUFFIX.exec(text);
  if (match === null) return null;
  const length = match[0].length;
  const next = text.charAt(length);
  const boundary =
    isClosingOrSpace(next) ||
    (SENTENCE_PUNCTUATION.has(next) &&
      isClosingOrSpace(text.charAt(length + 1)));
  if (!boundary) return null;
  const location = locationFromMatch(match);
  return location === null ? null : { length, location };
}
