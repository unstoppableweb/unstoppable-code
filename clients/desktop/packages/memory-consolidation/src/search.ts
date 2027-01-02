import { normalizeMemoryText } from './text';

export const MEMORY_SEARCH_SNIPPET_MAX_CHARS = 400;
export const MEMORY_SEARCH_MAX_HITS = 50;
export const MEMORY_SEARCH_MAX_ARCHIVED_HITS = 10;
export const MEMORY_SEARCH_MAX_HITS_WITH_PARTIAL = 10;
export const MEMORY_SEARCH_MIN_SHARE = 0.5;
export const MEMORY_READ_MAX_BYTES = 24 * 1024;
const MEMORY_READ_TRUNCATION_NOTICE =
  '\n\n[Memory content truncated at 24 KiB.]';

export interface MemorySearchWord {
  readonly word: string;
  readonly stem: string;
  readonly pattern: RegExp;
}

export interface MemorySearchTerms {
  readonly normalizedQuery: string;
  readonly tokens: readonly string[];
  readonly words: readonly MemorySearchWord[];
}

const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  'a about all an and any are as at be been but by can did do does for from had has have how i if in into is it its me my no not of on or our should so than that the their them then there these they this to us was we were what when where which who why will with would you your'.split(
    ' ',
  ),
);
const SHORT_STEM_MAX_CHARS = 3;

export interface MemorySearchFileHit {
  readonly fileKey: string;
  readonly heading?: string;
  readonly snippet: string;
}

export function memorySearchTerms(query: string): MemorySearchTerms | null {
  const normalizedQuery = normalizeMemoryText(query).toLowerCase();
  if (!normalizedQuery) return null;
  const tokens = Array.from(
    new Set(normalizedQuery.match(/[a-z0-9_-]+/g) ?? []),
  ).filter((token) => token.length > 1);
  const meaningful = tokens.filter(
    (token) => !FUNCTION_WORDS.has(token) && /[a-z0-9]/.test(token),
  );
  return {
    normalizedQuery,
    tokens,
    words: (meaningful.length > 0 ? meaningful : tokens).map(memorySearchWord),
  };
}

function memorySearchWord(word: string): MemorySearchWord {
  const stem =
    word.length > 2 && /[^s]s$/.test(word) ? word.slice(0, -1) : word;
  const ending = stem.length <= SHORT_STEM_MAX_CHARS ? 's?(?![a-z0-9])' : '';
  return {
    word,
    stem,
    pattern: new RegExp(`(?<![a-z0-9])${stem}${ending}`),
  };
}

export function memorySearchText(fileKey: string, content: string): string {
  return `${fileKey}\n${memoryContentLines(content).join('\n')}`.toLowerCase();
}

export function memorySearchMatchesAll(
  searchText: string,
  terms: MemorySearchTerms,
): boolean {
  return (
    searchText.includes(terms.normalizedQuery) ||
    (terms.tokens.length > 0 &&
      terms.tokens.every((token) => searchText.includes(token)))
  );
}

export function memorySearchWordWeights(
  fileCounts: readonly number[],
  totalFiles: number,
): number[] {
  return fileCounts.map((count) =>
    Math.log(1 + Math.max(1, totalFiles) / Math.max(1, count)),
  );
}

export function memorySearchShare(
  matched: readonly boolean[],
  weights: readonly number[],
): number {
  if (matched.filter(Boolean).length < Math.min(2, weights.length)) return 0;
  let total = 0;
  let found = 0;
  weights.forEach((weight, index) => {
    total += weight;
    if (matched[index] === true) found += weight;
  });
  return total === 0 ? 0 : found / total;
}

export function memoryContentLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines[0] !== '---') return lines;
  const end = lines.indexOf('---', 1);
  return end >= 0 ? lines.slice(end + 1) : lines;
}

function bestMatchIndex(text: string, terms: MemorySearchTerms): number {
  const normalizedText = text.toLowerCase();
  const phraseIndex = normalizedText.indexOf(terms.normalizedQuery);
  if (phraseIndex >= 0) return phraseIndex;

  let bestToken = '';
  let bestIndex = -1;
  for (const token of terms.tokens) {
    const tokenIndex = normalizedText.indexOf(token);
    if (
      tokenIndex >= 0 &&
      (token.length > bestToken.length ||
        (token.length === bestToken.length &&
          (bestIndex < 0 || tokenIndex < bestIndex)))
    ) {
      bestToken = token;
      bestIndex = tokenIndex;
    }
  }
  return bestIndex;
}

function sliceWholeCodePoints(
  text: string,
  requestedStart: number,
  requestedEnd: number,
): string {
  let start = requestedStart;
  let end = requestedEnd;
  if (
    start > 0 &&
    start < text.length &&
    /[\uDC00-\uDFFF]/.test(text[start] ?? '') &&
    /[\uD800-\uDBFF]/.test(text[start - 1] ?? '')
  ) {
    start += 1;
  }
  if (
    end > 0 &&
    end < text.length &&
    /[\uD800-\uDBFF]/.test(text[end - 1] ?? '') &&
    /[\uDC00-\uDFFF]/.test(text[end] ?? '')
  ) {
    end -= 1;
  }
  return text.slice(start, end);
}

function searchSnippetWindow(text: string, terms: MemorySearchTerms): string {
  if (text.length <= MEMORY_SEARCH_SNIPPET_MAX_CHARS) return text;
  const matchIndex = bestMatchIndex(text, terms);
  if (matchIndex < 0) {
    return sliceWholeCodePoints(text, 0, MEMORY_SEARCH_SNIPPET_MAX_CHARS);
  }
  const halfWindow = Math.floor(MEMORY_SEARCH_SNIPPET_MAX_CHARS / 2);
  let start = Math.max(0, matchIndex - halfWindow);
  const end = Math.min(text.length, start + MEMORY_SEARCH_SNIPPET_MAX_CHARS);
  if (end === text.length) {
    start = Math.max(0, end - MEMORY_SEARCH_SNIPPET_MAX_CHARS);
  }
  return sliceWholeCodePoints(text, start, end);
}

function memorySearchLineScore(
  line: string,
  terms: MemorySearchTerms,
  weights: readonly number[] | undefined,
): number {
  if (line.includes(terms.normalizedQuery)) return Number.POSITIVE_INFINITY;
  if (weights === undefined)
    return terms.tokens.some((token) => line.includes(token)) ? 1 : 0;
  return terms.words.reduce(
    (score, { pattern }, index) =>
      pattern.test(line) ? score + (weights[index] ?? 0) : score,
    terms.tokens.some((token) => line.includes(token)) ? Number.MIN_VALUE : 0,
  );
}

function memorySearchExcerpt(
  input: { readonly fileKey: string; readonly content: string },
  terms: MemorySearchTerms,
  weights?: readonly number[],
): MemorySearchFileHit {
  let heading: string | undefined;
  let matchedHeading: string | undefined;
  let snippet = '';
  let snippetScore = 0;
  let fallbackSnippet = '';
  let fallbackHeading: string | undefined;
  for (const line of memoryContentLines(input.content)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) {
      heading = trimmed.replace(/^#{1,6}\s+/, '').trim();
    }
    if (!fallbackSnippet) {
      fallbackSnippet = trimmed;
      fallbackHeading = heading;
    }
    if (snippet && weights === undefined) break;
    const score = memorySearchLineScore(trimmed.toLowerCase(), terms, weights);
    if (score > snippetScore) {
      snippet = trimmed;
      snippetScore = score;
      matchedHeading = heading;
    }
  }
  if (!snippet) {
    snippet = fallbackSnippet;
    matchedHeading = fallbackHeading;
  }
  const hit = {
    fileKey: input.fileKey,
    snippet: searchSnippetWindow(snippet, terms),
  };
  return matchedHeading ? { ...hit, heading: matchedHeading } : hit;
}

export function memorySearchHit(input: {
  readonly fileKey: string;
  readonly content: string;
  readonly terms: MemorySearchTerms;
}): MemorySearchFileHit | undefined {
  const searchText = memorySearchText(input.fileKey, input.content);
  return memorySearchMatchesAll(searchText, input.terms)
    ? memorySearchExcerpt(input, input.terms)
    : undefined;
}

export interface MemorySearchRankedHit {
  readonly hit: MemorySearchFileHit;
  readonly rank: number;
}

export function memorySearchRankedHit(input: {
  readonly fileKey: string;
  readonly content: string;
  readonly terms: MemorySearchTerms;
  readonly weights: readonly number[];
}): MemorySearchRankedHit | undefined {
  const { terms, weights } = input;
  const searchText = memorySearchText(input.fileKey, input.content);
  const rank = searchText.includes(terms.normalizedQuery)
    ? 3
    : memorySearchMatchesAll(searchText, terms)
      ? 2
      : memorySearchShare(
          terms.words.map(({ pattern }) => pattern.test(searchText)),
          weights,
        );
  return rank < MEMORY_SEARCH_MIN_SHARE
    ? undefined
    : { hit: memorySearchExcerpt(input, terms, weights), rank };
}

export function archivedMemorySnippet(
  snippet: string,
  savedAt: string | undefined,
): string {
  return `[Archived; saved ${savedAt ?? 'date unknown'}] ${snippet}`;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function clipUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const encoded = encoder.encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return decoder.decode(encoded.subarray(0, end));
}

export function clipMemoryReadContent(content: string): string {
  if (encoder.encode(content).byteLength <= MEMORY_READ_MAX_BYTES) {
    return content;
  }
  const contentBudget =
    MEMORY_READ_MAX_BYTES -
    encoder.encode(MEMORY_READ_TRUNCATION_NOTICE).byteLength;
  return `${clipUtf8(content, contentBudget)}${MEMORY_READ_TRUNCATION_NOTICE}`;
}
