interface SearchableContent {
  readonly title: string;
  readonly description: string;
  readonly keywords?: readonly string[];
  readonly body: string;
}

export interface HighlightSegment {
  readonly text: string;
  readonly match: boolean;
}

interface ContentSearchHit<T extends SearchableContent> {
  readonly item: T;
  readonly score: number;
  readonly title: readonly HighlightSegment[];
  readonly snippet: readonly HighlightSegment[];
}

const CONTENT_SEARCH_QUERY_MAX_LENGTH = 200;

const MAX_TERMS = 8;

const FIELD_WEIGHTS = { title: 8, keywords: 4, description: 2, body: 1 };

const PHRASE_WEIGHTS = { title: 10, description: 4 };

const SNIPPET_LENGTH = 180;
const SNIPPET_LEAD = 60;

const NOT_WORD = /[^\p{L}\p{N}]+/u;

const WHOLE_WORD_MAX_LENGTH = 2;

export function normalizeContentSearchQuery(
  value: string | readonly string[] | undefined,
): string {
  const raw = typeof value === 'string' ? value : (value?.[0] ?? '');
  return raw.trim().slice(0, CONTENT_SEARCH_QUERY_MAX_LENGTH).trim();
}

function queryWords(query: string): string[] {
  return query.toLowerCase().split(NOT_WORD).filter(Boolean);
}

function contentSearchTerms(query: string): string[] {
  return [...new Set(queryWords(query))].slice(0, MAX_TERMS);
}

function phrasePattern(query: string): RegExp | undefined {
  const words = queryWords(query).slice(0, MAX_TERMS);
  if (words.length < 2) return undefined;
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${words.map(escapeRegExp).join('[^\\p{L}\\p{N}]+')}`,
    'iu',
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termSource(term: string): string {
  const end = term.length <= WHOLE_WORD_MAX_LENGTH ? '(?![\\p{L}\\p{N}])' : '';
  return `${escapeRegExp(term)}${end}`;
}

function wordStartPattern(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${termSource(term)}`, 'iu');
}

function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[a-z][^>\n]*>/gi, ' ')
    .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*\|?\s*$/gm, ' ')
    .replace(/[#*_>`|~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface IndexedContent {
  readonly keywords: string;
  readonly plainBody: string;
  readonly proseBody: string;
}

const TABLE_ROW = /^\s*\|.*$/gm;

const INDEX = new WeakMap<SearchableContent, IndexedContent>();

function indexed(item: SearchableContent): IndexedContent {
  const cached = INDEX.get(item);
  if (cached !== undefined) return cached;
  const entry: IndexedContent = {
    keywords: (item.keywords ?? []).join('\n'),
    plainBody: markdownToPlainText(item.body),
    proseBody: markdownToPlainText(item.body.replace(TABLE_ROW, ' ')),
  };
  INDEX.set(item, entry);
  return entry;
}

export function highlightTerms(
  text: string,
  terms: readonly string[],
): HighlightSegment[] {
  if (terms.length === 0 || text === '') return [{ text, match: false }];
  const alternatives = [...terms]
    .sort((left, right) => right.length - left.length)
    .map(termSource)
    .join('|');
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${alternatives})[\\p{L}\\p{N}]*`,
    'giu',
  );
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const found of text.matchAll(pattern)) {
    const start = found.index;
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), match: false });
    }
    segments.push({ text: found[0], match: true });
    cursor = start + found[0].length;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments;
}

function excerptAround(text: string, index: number): string {
  let start = Math.max(0, index - SNIPPET_LEAD);
  if (start > 0) {
    const space = text.indexOf(' ', start);
    start = space === -1 || space > index ? start : space + 1;
  }
  let end = Math.min(text.length, start + SNIPPET_LENGTH);
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    end = space > index ? space : end;
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

function snippetText(
  item: SearchableContent,
  proseBody: string,
  patterns: readonly RegExp[],
): string {
  if (patterns.every((pattern) => pattern.test(item.description))) {
    return item.description;
  }
  const positions = patterns
    .map((pattern) => proseBody.search(pattern))
    .filter((position) => position >= 0);
  if (positions.length === 0) return item.description;
  return excerptAround(proseBody, Math.min(...positions));
}

export function searchContent<T extends SearchableContent>(
  query: string,
  items: readonly T[],
  tieBreak: (left: T, right: T) => number,
): ContentSearchHit<T>[] {
  const terms = contentSearchTerms(query);
  if (terms.length === 0) return [];
  const patterns = terms.map((term) => wordStartPattern(term));
  const phrase = phrasePattern(query);

  const hits: ContentSearchHit<T>[] = [];
  for (const item of items) {
    const { keywords, plainBody, proseBody } = indexed(item);
    let score = 0;
    let matchesAll = true;
    for (const pattern of patterns) {
      const termScore =
        (pattern.test(item.title) ? FIELD_WEIGHTS.title : 0) +
        (pattern.test(keywords) ? FIELD_WEIGHTS.keywords : 0) +
        (pattern.test(item.description) ? FIELD_WEIGHTS.description : 0) +
        (pattern.test(plainBody) ? FIELD_WEIGHTS.body : 0);
      if (termScore === 0) {
        matchesAll = false;
        break;
      }
      score += termScore;
    }
    if (!matchesAll) continue;
    if (phrase !== undefined) {
      if (phrase.test(item.title)) score += PHRASE_WEIGHTS.title;
      if (phrase.test(item.description)) score += PHRASE_WEIGHTS.description;
    }
    hits.push({
      item,
      score,
      snippet: highlightTerms(snippetText(item, proseBody, patterns), terms),
      title: highlightTerms(item.title, terms),
    });
  }
  return hits.sort(
    (left, right) =>
      right.score - left.score || tieBreak(left.item, right.item),
  );
}
