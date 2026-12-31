/**
 * Search globs with a known worst-case cost (CAN-8946). `include` and
 * `exclude` on `worker.filesystem.search` match synchronously against every
 * walked path, so a pattern that backtracks freezes the host. This grammar
 * compiles to no regex: one pattern on one path fills at most
 * (|pattern| + 1) * (|path| + 1) table cells, whatever the input. A cell is
 * one comparison, or one per item of a class, and a class item takes at
 * least one character of the pattern.
 *
 * Accepted: literal characters, `*` (any run of characters in a segment), `?`
 * (one character), `**` as a whole segment (any number of segments), `/`,
 * one leading `!` that negates the pattern, and classes with a range, `^` or
 * another regex-special character, such as `[a-z]`, `[^0-9]` or `[._]`.
 * Everything else (braces, groups, `|`, `\`, `"`, `+`, a doubled `$` or `^`,
 * a POSIX class, `[!`, a class picomatch also reads as literal text such as
 * `[id]`, a class range across `/`, `**` inside a segment, an empty, `.` or
 * `..` segment, and the whole
 * pattern `*.*` alone or after a leading globstar, which picomatch compiles
 * through a fast path) is not a search glob.
 * Matching follows picomatch with `dot: true`, which serves the same patterns
 * to local callers, including its quirks: a path equal to the pattern always
 * matches, and a last `**` right after a `*` needs one more segment.
 */

export const SEARCH_GLOB_MAX_PATTERNS = 16;
export const SEARCH_GLOB_MAX_LENGTH = 256;
/** Across `include` and `exclude`: it bounds the cost of matching one file. */
export const SEARCH_GLOB_MAX_TOTAL_LENGTH = 1024;

type Token =
  | { kind: 'literal'; char: string }
  | { kind: 'one' }
  | { kind: 'any' }
  | {
      kind: 'class';
      negated: boolean;
      ranges: ReadonlyArray<readonly [number, number]>;
    };
type Segment =
  | { kind: 'globstar'; atLeastOne: boolean }
  | { kind: 'tokens'; tokens: Token[] };

export interface SearchGlob {
  /** The pattern as given: picomatch matches a path equal to it. */
  readonly source: string;
  readonly negated: boolean;
  readonly segments: readonly Segment[];
}

// picomatch strips `"` and reads the text between as literal, and it turns a
// `+` after another `+` or a class into a regex quantifier.
const REFUSED = /[{}()|\\"+]/;
// shortcut: picomatch compiles these whole patterns through fast paths that
// need a character after the dot, and `!*.*` adds its own negation quirk, so
// emulating them is inexact; they keep picomatch locally and are refused to
// a browser. Emulate the non-negated form if browser users need `**/*.*`.
const PICOMATCH_FAST_PATHS = new Set(['*.*', '**/*.*', '!*.*', '!**/*.*']);
// picomatch's REGEX_SPECIAL_CHARS: a class body with none of them also
// matches its own bracketed text there.
const CLASS_SPECIAL = /[-*+?.^${}(|)[\]]/;

function parseClass(
  segment: string,
  start: number,
): { token: Token; end: number } | null {
  let at = start + 1;
  // picomatch 4 reads `[!a]` as `[a]`, so only `^` negates a class.
  if (segment[at] === '!') return null;
  const negated = segment[at] === '^';
  if (negated) at += 1;
  // No item cap: each item takes a pattern character, so the bound counts it.
  const ranges: Array<readonly [number, number]> = [];
  while (at < segment.length && segment[at] !== ']') {
    const char = segment[at];
    if (char === '[') return null;
    const to = segment[at + 2];
    if (segment[at + 1] === '-' && to !== undefined && to !== ']') {
      // A range across `/` matches the separator in picomatch.
      if (to === '[' || char > to || (char < '/' && to > '/')) return null;
      ranges.push([char.charCodeAt(0), to.charCodeAt(0)]);
      at += 3;
    } else {
      ranges.push([char.charCodeAt(0), char.charCodeAt(0)]);
      at += 1;
    }
  }
  if (at >= segment.length || ranges.length === 0) return null;
  if (!CLASS_SPECIAL.test(segment.slice(start + 1, at))) return null;
  return { token: { kind: 'class', negated, ranges }, end: at + 1 };
}

function parseTokens(segment: string): Token[] | null {
  if (segment === '' || segment === '.' || segment === '..') return null;
  const tokens: Token[] = [];
  for (let at = 0; at < segment.length; ) {
    const char = segment[at];
    if (char === '*') {
      if (segment[at + 1] === '*') return null;
      tokens.push({ kind: 'any' });
      at += 1;
    } else if (char === '?') {
      tokens.push({ kind: 'one' });
      at += 1;
    } else if (char === '[') {
      const parsed = parseClass(segment, at);
      if (!parsed) return null;
      tokens.push(parsed.token);
      at = parsed.end;
    } else if (
      char === ']' ||
      char === '!' ||
      // picomatch escapes only the first of a doubled `$` or `^`.
      ((char === '$' || char === '^') && segment[at + 1] === char)
    ) {
      return null;
    } else {
      tokens.push({ kind: 'literal', char });
      at += 1;
    }
  }
  return tokens;
}

/** The pattern as a search glob, or null when it is outside the grammar. */
export function parseSearchGlob(pattern: string): SearchGlob | null {
  if (pattern.length === 0 || pattern.length > SEARCH_GLOB_MAX_LENGTH)
    return null;
  if (REFUSED.test(pattern) || PICOMATCH_FAST_PATHS.has(pattern)) return null;
  const negated = pattern.startsWith('!');
  const parts = (negated ? pattern.slice(1) : pattern).split('/');
  const segments: Segment[] = [];
  for (const part of parts) {
    if (part === '**') {
      // `**/**` matches what `**` matches, and picomatch reads it that way.
      if (segments[segments.length - 1]?.kind !== 'globstar')
        segments.push({ kind: 'globstar', atLeastOne: false });
      continue;
    }
    const tokens = parseTokens(part);
    if (!tokens) return null;
    segments.push({ kind: 'tokens', tokens });
  }
  // picomatch: a last `**` right after a `*` matches one or more segments.
  const last: Segment | undefined = segments[segments.length - 1];
  const before: Segment | undefined = segments[segments.length - 2];
  if (
    last?.kind === 'globstar' &&
    before?.kind === 'tokens' &&
    before.tokens[before.tokens.length - 1]?.kind === 'any'
  )
    segments[segments.length - 1] = { kind: 'globstar', atLeastOne: true };
  return { source: pattern, negated, segments };
}

/** Whether a remote caller's `include` and `exclude` stay within the bounds. */
export function searchGlobsWithinBounds(
  include: readonly string[] = [],
  exclude: readonly string[] = [],
): boolean {
  if (
    include.length > SEARCH_GLOB_MAX_PATTERNS ||
    exclude.length > SEARCH_GLOB_MAX_PATTERNS
  )
    return false;
  let total = 0;
  for (const pattern of [...include, ...exclude]) {
    total += pattern.length;
    if (total > SEARCH_GLOB_MAX_TOTAL_LENGTH) return false;
    if (!parseSearchGlob(pattern)) return false;
  }
  return true;
}

/** ECMAScript's case canonicalization for a non-Unicode `i` regex. */
function canonical(char: string): string {
  const upper = char.toUpperCase();
  if (upper.length !== 1) return char;
  if (char.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) return char;
  return upper;
}

function inRanges(
  ranges: ReadonlyArray<readonly [number, number]>,
  char: string,
): boolean {
  const code = char.charCodeAt(0);
  return ranges.some(([from, to]) => code >= from && code <= to);
}

function matchesOne(token: Token, char: string, nocase: boolean): boolean {
  switch (token.kind) {
    case 'any':
    case 'one':
      return true;
    case 'literal':
      return nocase
        ? canonical(token.char) === canonical(char)
        : token.char === char;
    case 'class': {
      // shortcut: a case-insensitive class tests the character, its canonical
      // (upper) form and a one-unit lowercase form with the same canonical
      // form, exact for ASCII; expand ranges through full case folding if a
      // non-ASCII class ever needs it.
      const lower = char.toLowerCase();
      const hit =
        inRanges(token.ranges, char) ||
        (nocase &&
          (inRanges(token.ranges, canonical(char)) ||
            (lower.length === 1 &&
              canonical(lower) === canonical(char) &&
              inRanges(token.ranges, lower))));
      return hit !== token.negated;
    }
  }
}

/** One segment's tokens against one path segment: (|tokens|+1)(|name|+1) cells. */
function matchSegment(tokens: Token[], name: string, nocase: boolean): boolean {
  // reach[k]: the first k tokens match the characters read so far.
  let reach = new Uint8Array(tokens.length + 1);
  let next = new Uint8Array(tokens.length + 1);
  reach[0] = 1;
  for (let k = 1; k <= tokens.length; k += 1)
    reach[k] = tokens[k - 1].kind === 'any' ? reach[k - 1] : 0;
  for (let at = 0; at < name.length; at += 1) {
    const char = name[at];
    next[0] = 0;
    let any = 0;
    for (let k = 1; k <= tokens.length; k += 1) {
      const token = tokens[k - 1];
      next[k] =
        token.kind === 'any'
          ? next[k - 1] | reach[k]
          : reach[k - 1] && matchesOne(token, char, nocase)
            ? 1
            : 0;
      any |= next[k];
    }
    if (!any) return false;
    [reach, next] = [next, reach];
  }
  return reach[tokens.length] === 1;
}

/**
 * Matches a root-relative, `/`-separated path. Each pattern segment meets
 * each path segment at most once, so the cost is at most
 * (|pattern| + 1) * (|path| + 1) cells; no step backtracks.
 */
export function matchSearchGlob(
  glob: SearchGlob,
  path: string,
  caseSensitive: boolean,
): boolean {
  if (path === glob.source) return true;
  const names = path.split('/');
  // reach[j]: the pattern segments so far match the first j path segments.
  let reach = new Uint8Array(names.length + 1);
  reach[0] = 1;
  for (const segment of glob.segments) {
    const next = new Uint8Array(names.length + 1);
    let any = 0;
    if (segment.kind === 'globstar') {
      let seen = 0;
      for (let j = 0; j <= names.length; j += 1) {
        if (!segment.atLeastOne) seen |= reach[j];
        next[j] = seen;
        any |= seen;
        seen |= reach[j];
      }
    } else {
      for (let j = 0; j < names.length; j += 1) {
        if (
          reach[j] &&
          matchSegment(segment.tokens, names[j], !caseSensitive)
        ) {
          next[j + 1] = 1;
          any = 1;
        }
      }
    }
    if (!any) return glob.negated;
    reach = next;
  }
  return (reach[names.length] === 1) !== glob.negated;
}
