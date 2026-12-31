import { fuzzyMatch } from '@canopy/ui-shared/lib/fuzzy-match';
import {
  SEARCH_PALETTE_RECENT_CAP,
  SEARCH_PALETTE_SECTION_BY_KIND,
  SEARCH_PALETTE_SECTION_CAP,
  SEARCH_PALETTE_SECTION_ORDER,
  type SearchPaletteItem,
  type SearchPaletteItemKind,
} from './search-palette-items';

export interface SearchPaletteRankedItem<T extends SearchPaletteItem> {
  item: T;
  score: number;
  titleIndices: number[];
}

export type SearchPaletteFlatEntry<T extends SearchPaletteItem> =
  | { type: 'item'; id: string; ranked: SearchPaletteRankedItem<T> }
  | {
      type: 'show-more';
      id: string;
      sectionId: string;
      count: number;
      visibleItemCount: number;
    };

export interface SearchPaletteSection<T extends SearchPaletteItem> {
  id: string;
  label: string;
  items: SearchPaletteRankedItem<T>[];
  truncated: number;
}

export interface SearchPaletteRanking<T extends SearchPaletteItem> {
  sections: SearchPaletteSection<T>[];
  flat: SearchPaletteFlatEntry<T>[];
}

const COMMANDS_ONLY_PREFIX = '>';
const SUBTITLE_WEIGHT = 0.5;
const KEYWORD_WEIGHT = 0.4;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

function applyFieldWeight(score: number, weight: number): number {
  return score >= 0 ? score * weight : score / weight;
}

function recencyRank(timestamp: number | undefined, now: number): number {
  if (timestamp === undefined) {
    return 0;
  }
  const age = now - timestamp;
  if (age <= DAY_MS) {
    return 2;
  }
  if (age <= WEEK_MS) {
    return 1;
  }
  return 0;
}

interface FieldScore {
  score: number;
  titleIndices: number[];
}

const WORD_BOUNDARY = /[\s/._\-•:,("'\[]/;

function isStrongCommandTitleMatch(query: string, title: string): boolean {
  const normalizedQuery = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const normalizedTitle = title.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalizedQuery.length === 0) {
    return false;
  }

  let wordStart = normalizedQuery.length;
  while (
    wordStart > 0 &&
    WORD_BOUNDARY.test(normalizedQuery[wordStart - 1] ?? '') === false
  ) {
    wordStart -= 1;
  }
  return (
    normalizedTitle.slice(0, wordStart) ===
      normalizedQuery.slice(0, wordStart) &&
    normalizedTitle
      .slice(wordStart)
      .startsWith(normalizedQuery.slice(wordStart))
  );
}

function isWordStart(target: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  return WORD_BOUNDARY.test(target[index - 1] ?? '');
}

function isCoherentMatch(
  target: string,
  indices: readonly number[],
  queryLength: number,
): boolean {
  if (queryLength <= 1) {
    return true;
  }
  let run = 1;
  let bestRun = 1;
  let wordStartHits = isWordStart(target, indices[0] ?? 0) ? 1 : 0;
  for (let i = 1; i < indices.length; i += 1) {
    run = indices[i] === indices[i - 1] + 1 ? run + 1 : 1;
    bestRun = Math.max(bestRun, run);
    if (isWordStart(target, indices[i] ?? 0)) {
      wordStartHits += 1;
    }
  }
  if (bestRun >= Math.min(queryLength, 4)) {
    return true;
  }
  return wordStartHits >= Math.ceil(queryLength * 0.6);
}

function coherentFieldMatch(
  query: string,
  target: string,
): ReturnType<typeof fuzzyMatch> {
  const match = fuzzyMatch(query, target);
  if (!match || !isCoherentMatch(target, match.indices, match.indices.length)) {
    return null;
  }
  return match;
}

function scoreItem<T extends SearchPaletteItem>(
  item: T,
  query: string,
): FieldScore | null {
  let best = Number.NEGATIVE_INFINITY;
  let titleIndices: number[] = [];

  const titleMatch = coherentFieldMatch(query, item.title);
  if (titleMatch) {
    best = titleMatch.score;
    titleIndices = titleMatch.indices;
  }

  if (item.subtitle) {
    const subtitleMatch = coherentFieldMatch(query, item.subtitle);
    if (subtitleMatch) {
      best = Math.max(
        best,
        applyFieldWeight(subtitleMatch.score, SUBTITLE_WEIGHT),
      );
    }
  }

  for (const keyword of item.keywords ?? []) {
    if (!keyword) {
      continue;
    }
    const keywordMatch = coherentFieldMatch(query, keyword);
    if (keywordMatch) {
      best = Math.max(
        best,
        applyFieldWeight(keywordMatch.score, KEYWORD_WEIGHT),
      );
    }
  }

  if (best === Number.NEGATIVE_INFINITY) {
    return null;
  }
  return { score: best, titleIndices };
}

function compareRanked<T extends SearchPaletteItem>(
  a: SearchPaletteRankedItem<T>,
  b: SearchPaletteRankedItem<T>,
  now: number,
): number {
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  const shortcutDifference =
    Number(Boolean(b.item.shortcut)) - Number(Boolean(a.item.shortcut));
  if (shortcutDifference !== 0) {
    return shortcutDifference;
  }
  const recencyDifference =
    recencyRank(b.item.timestamp, now) - recencyRank(a.item.timestamp, now);
  if (recencyDifference !== 0) {
    return recencyDifference;
  }
  const at = a.item.timestamp ?? 0;
  const bt = b.item.timestamp ?? 0;
  if (bt !== at) {
    return bt - at;
  }
  return a.item.title.localeCompare(b.item.title);
}

function cappedSection<T extends SearchPaletteItem>(
  id: string,
  label: string,
  ranked: SearchPaletteRankedItem<T>[],
  cap: number,
): SearchPaletteSection<T> {
  const items = cap === Infinity ? ranked : ranked.slice(0, cap);
  return {
    id,
    label,
    items,
    truncated: Math.max(0, ranked.length - items.length),
  };
}

function flatten<T extends SearchPaletteItem>(
  sections: SearchPaletteSection<T>[],
): SearchPaletteRanking<T> {
  return {
    sections,
    flat: sections.flatMap((section): SearchPaletteFlatEntry<T>[] => {
      const itemEntries: SearchPaletteFlatEntry<T>[] = section.items.map(
        (ranked) => ({
          type: 'item',
          id: ranked.item.id,
          ranked,
        }),
      );
      if (section.truncated === 0) {
        return itemEntries;
      }
      return [
        ...itemEntries,
        {
          type: 'show-more',
          id: `show-more:${section.id}`,
          sectionId: section.id,
          count: section.truncated,
          visibleItemCount: section.items.length,
        },
      ];
    }),
  };
}

export function parseSearchPaletteQuery(rawQuery: string): {
  commandsOnly: boolean;
  query: string;
} {
  const leftTrimmed = rawQuery.replace(/^\s+/, '');
  const commandsOnly = leftTrimmed.startsWith(COMMANDS_ONLY_PREFIX);
  const query = (commandsOnly ? leftTrimmed.slice(1) : rawQuery)
    .trim()
    .replace(/\s+/g, ' ');
  return { commandsOnly, query };
}

function buildEmptyQueryRanking<T extends SearchPaletteItem>(
  items: readonly T[],
  commandsOnly: boolean,
  expandedSectionIds: ReadonlySet<string>,
): SearchPaletteRanking<T> {
  const toRanked = (item: T): SearchPaletteRankedItem<T> => ({
    item,
    score: item.timestamp ?? 0,
    titleIndices: [],
  });

  const commands = items
    .filter((item) => item.kind === 'command')
    .map(toRanked)
    .sort(
      (a, b) =>
        Number(Boolean(b.item.shortcut)) - Number(Boolean(a.item.shortcut)) ||
        a.item.title.localeCompare(b.item.title),
    );

  if (commandsOnly) {
    return flatten([cappedSection('commands', 'Commands', commands, Infinity)]);
  }

  const recent = items
    .filter((item) => item.kind === 'chat' || item.kind === 'worktree')
    .map(toRanked)
    .sort((a, b) => (b.item.timestamp ?? 0) - (a.item.timestamp ?? 0));

  const sections: SearchPaletteSection<T>[] = [];
  if (recent.length > 0) {
    sections.push(
      cappedSection(
        'recent',
        'Recent',
        recent,
        expandedSectionIds.has('recent') ? Infinity : SEARCH_PALETTE_RECENT_CAP,
      ),
    );
  }
  if (commands.length > 0) {
    sections.push(
      cappedSection(
        'commands',
        'Commands',
        commands,
        expandedSectionIds.has('commands')
          ? Infinity
          : SEARCH_PALETTE_SECTION_CAP,
      ),
    );
  }
  return flatten(sections);
}

export function rankSearchPaletteItems<T extends SearchPaletteItem>(
  items: readonly T[],
  rawQuery: string,
  now: number = Date.now(),
  expandedSectionIds: ReadonlySet<string> = new Set(),
): SearchPaletteRanking<T> {
  const { commandsOnly, query } = parseSearchPaletteQuery(rawQuery);
  const candidates = commandsOnly
    ? items.filter((item) => item.kind === 'command')
    : items.filter((item) => item.kind !== 'chat-content');

  if (query.length === 0) {
    return buildEmptyQueryRanking(candidates, commandsOnly, expandedSectionIds);
  }

  const grouped = new Map<
    SearchPaletteItemKind,
    SearchPaletteRankedItem<T>[]
  >();
  for (const item of candidates) {
    const scored = scoreItem(item, query);
    if (!scored) {
      continue;
    }
    const ranked: SearchPaletteRankedItem<T> = {
      item,
      score: scored.score,
      titleIndices: scored.titleIndices,
    };
    const bucket = grouped.get(item.kind);
    if (bucket) {
      bucket.push(ranked);
    } else {
      grouped.set(item.kind, [ranked]);
    }
  }

  interface SectionCandidate {
    kind: SearchPaletteItemKind;
    section: SearchPaletteSection<T>;
    bestScore: number;
    canonicalIndex: number;
  }

  const candidatesByScore: SectionCandidate[] = [];
  for (const kind of SEARCH_PALETTE_SECTION_ORDER) {
    const bucket = grouped.get(kind);
    if (!bucket || bucket.length === 0) {
      continue;
    }
    bucket.sort((a, b) => compareRanked(a, b, now));
    const meta = SEARCH_PALETTE_SECTION_BY_KIND[kind];
    const cap =
      (commandsOnly && kind === 'command') || expandedSectionIds.has(meta.id)
        ? Infinity
        : SEARCH_PALETTE_SECTION_CAP;
    candidatesByScore.push({
      kind,
      section: cappedSection(meta.id, meta.label, bucket, cap),
      bestScore: bucket[0]?.score ?? Number.NEGATIVE_INFINITY,
      canonicalIndex: SEARCH_PALETTE_SECTION_ORDER.indexOf(kind),
    });
  }

  const topCommand = grouped.get('command')?.[0];
  const commandsStrong =
    topCommand !== undefined &&
    isStrongCommandTitleMatch(query, topCommand.item.title);
  candidatesByScore.sort((a, b) => {
    const aCommand = a.kind === 'command' ? 1 : 0;
    const bCommand = b.kind === 'command' ? 1 : 0;
    if (commandsStrong === false && aCommand !== bCommand) {
      return aCommand - bCommand;
    }
    if (b.bestScore !== a.bestScore) {
      return b.bestScore - a.bestScore;
    }
    return a.canonicalIndex - b.canonicalIndex;
  });

  return flatten(candidatesByScore.map((candidate) => candidate.section));
}

export function withSearchPaletteContentSection<T extends SearchPaletteItem>(
  ranking: SearchPaletteRanking<T>,
  contentItems: readonly T[],
): SearchPaletteRanking<T> {
  if (contentItems.length === 0) {
    return ranking;
  }
  const meta = SEARCH_PALETTE_SECTION_BY_KIND['chat-content'];
  const items: SearchPaletteRankedItem<T>[] = contentItems.map((item) => ({
    item,
    score: 0,
    titleIndices: [],
  }));
  return flatten([
    ...ranking.sections,
    { id: meta.id, label: meta.label, items, truncated: 0 },
  ]);
}

export function rankSearchPaletteScopeWithoutQuery<T extends SearchPaletteItem>(
  items: readonly T[],
  expandedSectionIds: ReadonlySet<string>,
): SearchPaletteRanking<T> {
  const sections: SearchPaletteSection<T>[] = [];
  for (const kind of SEARCH_PALETTE_SECTION_ORDER) {
    const ranked: SearchPaletteRankedItem<T>[] = items
      .filter((item) => item.kind === kind)
      .map((item) => ({ item, score: 0, titleIndices: [] }))
      .sort((a, b) =>
        kind === 'command'
          ? Number(Boolean(b.item.shortcut)) -
              Number(Boolean(a.item.shortcut)) ||
            a.item.title.localeCompare(b.item.title)
          : (b.item.timestamp ?? 0) - (a.item.timestamp ?? 0),
      );
    if (ranked.length === 0) continue;
    const meta = SEARCH_PALETTE_SECTION_BY_KIND[kind];
    sections.push(
      cappedSection(
        meta.id,
        meta.label,
        ranked,
        expandedSectionIds.has(meta.id) ? Infinity : SEARCH_PALETTE_SECTION_CAP,
      ),
    );
  }
  return flatten(sections);
}
