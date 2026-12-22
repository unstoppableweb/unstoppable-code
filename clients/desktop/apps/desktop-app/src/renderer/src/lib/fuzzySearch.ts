import type {
  FileIndexEntry,
  RepoFileIndex,
} from '@canopy/desktop-shared/types';

export interface FileSearchResult {
  relativePath: string;
  filename: string;
  absolutePath: string;
  repoId: string;
  repoName: string;
  rootKind: RepoFileIndex['rootKind'];
  /**
   * Whether the entry is git-ignored. Carried through so the renderer can
   * dim ignored matches; callers must not filter on this field.
   */
  isIgnored: boolean;
  score: number;
  matchedIndices: number[];
}

// Search runs on every keystroke over file indexes of up to ~170k entries, so
// work that doesn't depend on the query is done once per `repo.files` array
// and cached: lowercased names, an ASCII character-presence mask per name and
// the files in the relative-path order the empty query lists. Indexes are
// replaced rather than edited, so a new array is a new index; the length check
// guards against an in-place edit.

// One bit per printable ASCII character (32-127): three 32-bit words a name.
const MASK_WORDS = 3;
const MASK_FIRST_CODE = 32;
const MASK_END_CODE = 128;

// The most one fuzzy match can add per query character: a match (10), a
// consecutive match (18), a segment start (14) and the best-run bonus (20).
const MAX_SCORE_PER_CHAR = 62;
const FILENAME_BONUS = 250;
const DIRECT_PATH_MATCH_SCORE = 1_000_000;

// Larger limits (quick open passes Infinity) collect every match and sort once.
const MAX_BOUNDED_LIMIT = 1000;

// `a.localeCompare(b)` without locales or options compares as a default
// `Intl.Collator` does (ECMA-402), so this orders exactly as it; reusing one
// collator is faster.
const collator = new Intl.Collator();
const compareText = collator.compare;

// The ranking compares distinct filenames by collation alone and identical
// ones by path. When two distinct filenames collate equal (Unicode
// equivalents, ignorable characters, or punctuation under a collation that
// ignores it), that order is inconsistent, and only the original full sort
// reproduces its result. Distinct printable-ASCII strings collate apart
// unless the collation ignores punctuation or case, so a bounded search keeps
// its shortcut only while every competing filename is printable ASCII.
const collatesPrintableAsciiApart = ((): boolean => {
  const options = collator.resolvedOptions();
  return (
    options.sensitivity === 'variant' &&
    !options.ignorePunctuation &&
    compareText('a', 'A') !== 0 &&
    compareText('a-b', 'a_b') !== 0 &&
    compareText('a b', 'ab') !== 0
  );
})();

function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

interface LoweredFiles {
  filenames: string[];
  paths: string[];
  /** MASK_WORDS words per file for the filename, then MASK_WORDS for the path. */
  masks: Int32Array;
  /** 1 where the filename can't collate equal to a different filename. */
  distinctFilenames: Uint8Array;
}

interface PreparedFiles {
  length: number;
  lowered: LoweredFiles | null;
  /** The files sorted by relative path: the same array when already sorted. */
  byPath: FileIndexEntry[] | null;
}

const preparedFiles = new WeakMap<FileIndexEntry[], PreparedFiles>();

function getPrepared(files: FileIndexEntry[]): PreparedFiles {
  const cached = preparedFiles.get(files);
  if (cached && cached.length === files.length) return cached;
  const prepared: PreparedFiles = {
    length: files.length,
    lowered: null,
    byPath: null,
  };
  preparedFiles.set(files, prepared);
  return prepared;
}

function writeMask(text: string, masks: Int32Array, offset: number): void {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < MASK_FIRST_CODE || code >= MASK_END_CODE) continue;
    const bit = code - MASK_FIRST_CODE;
    masks[offset + (bit >>> 5)] |= 1 << (bit & 31);
  }
}

function getLowered(files: FileIndexEntry[]): LoweredFiles {
  const prepared = getPrepared(files);
  if (prepared.lowered) return prepared.lowered;
  const filenames = new Array<string>(files.length);
  const paths = new Array<string>(files.length);
  const masks = new Int32Array(files.length * MASK_WORDS * 2);
  const distinctFilenames = new Uint8Array(files.length);
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    filenames[i] = file.filename.toLowerCase();
    paths[i] = file.relativePath.toLowerCase();
    writeMask(filenames[i], masks, i * MASK_WORDS * 2);
    writeMask(paths[i], masks, i * MASK_WORDS * 2 + MASK_WORDS);
    if (collatesPrintableAsciiApart && isPrintableAscii(file.filename)) {
      distinctFilenames[i] = 1;
    }
  }
  prepared.lowered = { filenames, paths, masks, distinctFilenames };
  return prepared.lowered;
}

function comparePaths(a: FileIndexEntry, b: FileIndexEntry): number {
  return compareText(a.relativePath, b.relativePath);
}

function getFilesByPath(files: FileIndexEntry[]): FileIndexEntry[] {
  const prepared = getPrepared(files);
  if (prepared.byPath) return prepared.byPath;
  let sorted = true;
  for (let i = 1; i < files.length; i += 1) {
    if (comparePaths(files[i - 1], files[i]) > 0) {
      sorted = false;
      break;
    }
  }
  // Array sorting is stable, so equal paths keep their index order.
  prepared.byPath = sorted ? files : files.slice().sort(comparePaths);
  return prepared.byPath;
}

/** The number of items `items.slice(0, limit)` keeps from `total` items. */
function sliceCount(limit: number, total: number): number {
  const end = Math.trunc(limit) || 0;
  return end < 0 ? Math.max(total + end, 0) : Math.min(end, total);
}

function toResult(
  repo: RepoFileIndex,
  file: FileIndexEntry,
  score: number,
  matchedIndices: number[],
): FileSearchResult {
  return {
    relativePath: file.relativePath,
    filename: file.filename,
    absolutePath: file.absolutePath,
    repoId: repo.repoId,
    repoName: repo.repoName,
    rootKind: repo.rootKind,
    isIgnored: file.isIgnored,
    score,
    matchedIndices,
  };
}

/**
 * Every file sorted by relative path, cut to `limit`: each repo's files in
 * their cached path order, merged across repos with ties going to the earlier
 * repo, which is what a stable sort of the concatenated files returns.
 */
function searchEmptyQuery(
  repos: RepoFileIndex[],
  limit: number,
): FileSearchResult[] {
  let total = 0;
  for (const repo of repos) total += repo.files.length;
  const count = sliceCount(limit, total);
  if (count === 0) return [];

  const sortedFiles = repos.map((repo) => getFilesByPath(repo.files));
  const fileAt = (repoIndex: number, position: number): FileIndexEntry =>
    sortedFiles[repoIndex][position];
  const cursors = repos.map(() => 0);
  const results: FileSearchResult[] = [];
  while (results.length < count) {
    // The repo whose next file lists first, and the one whose next file
    // lists after it; ties go to the earlier repo.
    let best = -1;
    let second = -1;
    for (let r = 0; r < repos.length; r += 1) {
      if (cursors[r] >= repos[r].files.length) continue;
      const file = fileAt(r, cursors[r]);
      if (best === -1 || comparePaths(file, fileAt(best, cursors[best])) < 0) {
        second = best;
        best = r;
      } else if (
        second === -1 ||
        comparePaths(file, fileAt(second, cursors[second])) < 0
      ) {
        second = r;
      }
    }
    if (best === -1) break;

    // Take the run of `best`'s files that list before `second`'s next file,
    // found by galloping and then a binary search.
    const end = repos[best].files.length;
    let runEnd = end;
    if (second !== -1) {
      const next = fileAt(second, cursors[second]);
      const listsBefore = (position: number): boolean => {
        const order = comparePaths(fileAt(best, position), next);
        return order < 0 || (order === 0 && best < second);
      };
      let low = cursors[best] + 1;
      let high = low;
      let step = 1;
      while (high < end && listsBefore(high)) {
        low = high + 1;
        high = low + step;
        step *= 2;
      }
      high = Math.min(high, end);
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (listsBefore(middle)) low = middle + 1;
        else high = middle;
      }
      runEnd = low;
    }
    const repo = repos[best];
    let position = cursors[best];
    for (; position < runEnd && results.length < count; position += 1) {
      const file = fileAt(best, position);
      results.push(toResult(repo, file, -file.relativePath.length, []));
    }
    cursors[best] = position;
  }
  return results;
}

interface PreparedQuery {
  normalized: string;
  firstUnit: string;
  lastUnit: string;
  codePoints: string[];
  hasSurrogate: boolean;
  mask: Int32Array;
  /** The highest score a match can earn on top of its base score. */
  maxCharScore: number;
}

function prepareQuery(trimmed: string): PreparedQuery {
  const normalized = trimmed.toLowerCase();
  const codePoints = Array.from(normalized);
  const mask = new Int32Array(MASK_WORDS);
  writeMask(normalized, mask, 0);
  return {
    normalized,
    firstUnit: normalized[0],
    lastUnit: normalized[normalized.length - 1],
    codePoints,
    hasSurrogate: /[\ud800-\udfff]/.test(normalized),
    mask,
    maxCharScore: codePoints.length * MAX_SCORE_PER_CHAR,
  };
}

function containsQueryChars(
  query: PreparedQuery,
  masks: Int32Array,
  offset: number,
): boolean {
  const mask = query.mask;
  return (
    (masks[offset] & mask[0]) === mask[0] &&
    (masks[offset + 1] & mask[1]) === mask[1] &&
    (masks[offset + 2] & mask[2]) === mask[2]
  );
}

/** An upper bound on {@link scoreMatch} for this target. */
function maxMatchScore(
  query: PreparedQuery,
  target: string,
  normalizedTarget: string,
): number {
  // Only an exact match scores 1000; any other match scores at most 400.
  const baseScore =
    normalizedTarget.length === query.normalized.length ? 1000 : 400;
  return baseScore + query.maxCharScore - target.length;
}

function isSegmentStart(text: string, index: number): boolean {
  if (index === 0) return true;
  const previous = text.charCodeAt(index - 1);
  // '/', '.', '-', '_'
  return (
    previous === 47 || previous === 46 || previous === 45 || previous === 95
  );
}

/**
 * `fuzzyMatch` from `@canopy/ui-shared/lib/fuzzy-match` over a pre-lowercased
 * target. It returns only the score, and collects the matched positions only
 * when given `indices`. It must score exactly as `fuzzyMatch` does; keep the
 * two in step. It also returns null, without walking the query, once the
 * match can't reach `floor`.
 */
function scoreMatch(
  query: PreparedQuery,
  target: string,
  normalizedTarget: string,
  indices: number[] | null,
  floor = Number.NEGATIVE_INFINITY,
): number | null {
  const normalizedQuery = query.normalized;
  const first = normalizedTarget.indexOf(query.firstUnit);
  if (first === -1) return null;

  let start = normalizedTarget.indexOf(normalizedQuery);
  let score = 0;
  if (start === 0) {
    score = normalizedTarget === normalizedQuery ? 1000 : 400;
  } else if (start > 0) {
    let foundSegmentStart = false;
    for (
      let next = start;
      next !== -1;
      next = normalizedTarget.indexOf(normalizedQuery, next + 1)
    ) {
      if (!foundSegmentStart && isSegmentStart(target, next)) {
        start = next;
        foundSegmentStart = true;
      }
      if (score === 0 && isSegmentStart(normalizedTarget, next)) score = 180;
      if (foundSegmentStart && score !== 0) break;
    }
  } else {
    const span = normalizedTarget.lastIndexOf(query.lastUnit) - first + 1;
    if (span <= 0 || (span < normalizedQuery.length && !query.hasSurrogate)) {
      return null;
    }
  }
  if (score + query.maxCharScore - target.length < floor) return null;

  const codePoints = query.codePoints;
  const contiguous = start !== -1;
  let searchFrom = contiguous ? start : first;
  let previous = -2;
  let consecutiveRun = 0;
  let bestRun = 0;
  for (let i = 0; i < codePoints.length; i += 1) {
    const char = codePoints[i];
    const index = contiguous
      ? searchFrom
      : normalizedTarget.indexOf(char, searchFrom);
    if (index === -1) return null;
    searchFrom = index + (contiguous ? char.length : 1);
    if (indices) indices.push(index);

    const consecutive = index === previous + 1;
    previous = index;
    consecutiveRun = consecutive ? consecutiveRun + 1 : 1;
    if (consecutiveRun > bestRun) bestRun = consecutiveRun;

    score += 10;
    if (consecutive) score += 18;
    if (isSegmentStart(target, index)) score += 14;
  }

  return score + bestRun * 20 - target.length;
}

/** Which match a file ranks by, as `searchFiles` has always chosen it. */
function filenameMatchWins(
  filenameScore: number | null,
  pathScore: number | null,
): boolean {
  return (
    (filenameScore ?? Number.NEGATIVE_INFINITY) + FILENAME_BONUS >=
    (pathScore ?? Number.NEGATIVE_INFINITY)
  );
}

/** What `searchFiles` ranks by: score, then filename, then relative path. */
interface Ranked {
  score: number;
  filename: string;
  relativePath: string;
}

function compareRanked(a: Ranked, b: Ranked): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.filename !== b.filename) return compareText(a.filename, b.filename);
  return compareText(a.relativePath, b.relativePath);
}

interface Candidate extends Ranked {
  repo: RepoFileIndex;
  file: FileIndexEntry;
  normalizedFilename: string;
  normalizedPath: string;
  /**
   * Whether the filename match rather than the path match supplies the
   * highlighted positions; null until resolved for a direct path match,
   * whose score doesn't depend on it.
   */
  filenameWins: boolean | null;
}

/**
 * Keeps the first `limit` candidates in ranked order. A candidate that ties
 * goes after those already kept, so the result equals a stable sort of every
 * candidate cut to `limit`.
 */
function insertBounded(
  top: Candidate[],
  candidate: Candidate,
  limit: number,
): void {
  let low = 0;
  let high = top.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareRanked(candidate, top[middle]) < 0) high = middle;
    else low = middle + 1;
  }
  if (low >= limit) return;
  top.splice(low, 0, candidate);
  if (top.length > limit) top.pop();
}

function filenameIndicesInPath(
  file: FileIndexEntry,
  indices: number[],
): number[] {
  const filenameOffset = Math.max(
    0,
    file.relativePath.length - file.filename.length,
  );
  for (let i = 0; i < indices.length; i += 1) indices[i] += filenameOffset;
  return indices;
}

function candidateResult(
  query: PreparedQuery,
  candidate: Candidate,
): FileSearchResult {
  const { file } = candidate;
  const filenameWins =
    candidate.filenameWins ??
    filenameMatchWins(
      scoreMatch(query, file.filename, candidate.normalizedFilename, null),
      scoreMatch(query, file.relativePath, candidate.normalizedPath, null),
    );
  const matchedIndices: number[] = [];
  if (filenameWins) {
    scoreMatch(
      query,
      file.filename,
      candidate.normalizedFilename,
      matchedIndices,
    );
    filenameIndicesInPath(file, matchedIndices);
  } else {
    scoreMatch(
      query,
      file.relativePath,
      candidate.normalizedPath,
      matchedIndices,
    );
  }
  return toResult(candidate.repo, file, candidate.score, matchedIndices);
}

function directPathMatchScore(query: string, file: FileIndexEntry): number {
  return DIRECT_PATH_MATCH_SCORE + query.length / file.relativePath.length;
}

/**
 * The best `limit` matches. Candidates below the current `limit`-th score are
 * rejected from an upper bound on their score, usually without scoring them,
 * and only the kept files get their highlighted positions. Returns null when a
 * candidate's filename might collate equal to a different one, which only the
 * full sort ranks as `searchFiles` always has.
 */
function searchBounded(
  trimmed: string,
  query: PreparedQuery,
  repos: RepoFileIndex[],
  limit: number,
  ranking: SearchRanking,
): FileSearchResult[] | null {
  const top: Candidate[] = [];
  let scoreFloor = Number.NEGATIVE_INFINITY;
  for (const repo of repos) {
    const files = repo.files;
    const { filenames, paths, masks, distinctFilenames } = getLowered(files);
    for (let i = 0; i < files.length; i += 1) {
      const maskOffset = i * MASK_WORDS * 2;
      // A name missing any ASCII character of the query can't match it.
      const filenameHasChars = containsQueryChars(query, masks, maskOffset);
      const pathHasChars = containsQueryChars(
        query,
        masks,
        maskOffset + MASK_WORDS,
      );
      if (!filenameHasChars && !pathHasChars) continue;

      const file = files[i];
      let score: number;
      let filenameWins: boolean | null = null;
      if (
        ranking === 'path-coverage' &&
        pathHasChars &&
        paths[i].includes(query.normalized)
      ) {
        score = directPathMatchScore(trimmed, file);
      } else {
        // A side that can't reach the floor counts as no match: when it
        // would win, the file scores below the floor and isn't kept either.
        const filenameFloor = scoreFloor - FILENAME_BONUS;
        const filenameScore =
          filenameHasChars &&
          maxMatchScore(query, file.filename, filenames[i]) >= filenameFloor
            ? scoreMatch(
                query,
                file.filename,
                filenames[i],
                null,
                filenameFloor,
              )
            : null;
        const pathScore =
          pathHasChars &&
          maxMatchScore(query, file.relativePath, paths[i]) >= scoreFloor
            ? scoreMatch(query, file.relativePath, paths[i], null, scoreFloor)
            : null;
        if (filenameScore === null && pathScore === null) continue;
        filenameWins = filenameMatchWins(filenameScore, pathScore);
        score = filenameWins
          ? (filenameScore ?? 0) + FILENAME_BONUS
          : (pathScore ?? 0);
      }
      if (score < scoreFloor) continue;
      // Every file that can still place passes here, so any pair that ties
      // inconsistently is caught.
      if (!distinctFilenames[i]) return null;

      insertBounded(
        top,
        {
          score,
          filename: file.filename,
          relativePath: file.relativePath,
          repo,
          file,
          normalizedFilename: filenames[i],
          normalizedPath: paths[i],
          filenameWins,
        },
        limit,
      );
      if (top.length === limit) scoreFloor = top[limit - 1].score;
    }
  }
  return top.map((candidate) => candidateResult(query, candidate));
}

/** Every match, ranked, cut to `limit`. */
function searchAll(
  trimmed: string,
  query: PreparedQuery,
  repos: RepoFileIndex[],
  limit: number,
  ranking: SearchRanking,
): FileSearchResult[] {
  const results: FileSearchResult[] = [];
  // Positions are collected while scoring; only the winning side's are kept.
  const filenameIndices: number[] = [];
  const pathIndices: number[] = [];
  for (const repo of repos) {
    const files = repo.files;
    const { filenames, paths, masks } = getLowered(files);
    for (let i = 0; i < files.length; i += 1) {
      const maskOffset = i * MASK_WORDS * 2;
      const filenameHasChars = containsQueryChars(query, masks, maskOffset);
      const pathHasChars = containsQueryChars(
        query,
        masks,
        maskOffset + MASK_WORDS,
      );
      if (!filenameHasChars && !pathHasChars) continue;

      const file = files[i];
      filenameIndices.length = 0;
      pathIndices.length = 0;
      const filenameScore = filenameHasChars
        ? scoreMatch(query, file.filename, filenames[i], filenameIndices)
        : null;
      const pathScore = pathHasChars
        ? scoreMatch(query, file.relativePath, paths[i], pathIndices)
        : null;
      if (filenameScore === null && pathScore === null) continue;

      const filenameWins = filenameMatchWins(filenameScore, pathScore);
      const bestScore = filenameWins
        ? (filenameScore ?? 0) + FILENAME_BONUS
        : (pathScore ?? 0);
      results.push(
        toResult(
          repo,
          file,
          ranking === 'path-coverage' && paths[i].includes(query.normalized)
            ? directPathMatchScore(trimmed, file)
            : bestScore,
          filenameWins
            ? filenameIndicesInPath(file, filenameIndices.slice())
            : pathIndices.slice(),
        ),
      );
    }
  }
  return results.sort(compareRanked).slice(0, limit);
}

type SearchRanking = 'fuzzy' | 'path-coverage';

export function searchFiles(
  query: string,
  repos: RepoFileIndex[],
  limit = 50,
  ranking: SearchRanking = 'fuzzy',
): FileSearchResult[] {
  const trimmed = query.trim();
  if (!trimmed) return searchEmptyQuery(repos, limit);
  // Quick-open prioritizes direct path matches, then their relative-path
  // coverage. Non-substring queries retain fuzzy match quality so acronym
  // searches do not collapse to shortest-path ordering. Other search surfaces
  // retain their existing fuzzy ranking.
  const prepared = prepareQuery(trimmed);
  if (Number.isFinite(limit) && limit > 0 && limit <= MAX_BOUNDED_LIMIT) {
    const boundedLimit = Math.trunc(limit);
    if (boundedLimit === 0) return [];
    const top = searchBounded(trimmed, prepared, repos, boundedLimit, ranking);
    if (top) return top;
  }
  return searchAll(trimmed, prepared, repos, limit, ranking);
}
