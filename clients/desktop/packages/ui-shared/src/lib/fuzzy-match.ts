/**
 * Fuzzy subsequence matching for search fields: every query character must
 * appear in order. Consecutive runs, segment starts (after `/`, `.`, `-` and
 * `_`), prefixes and exact matches score higher; longer targets score lower.
 * Used by both hosts' search palette. The desktop file search scores with a
 * copy over pre-lowercased names (`scoreMatch` in the desktop renderer's
 * `lib/fuzzySearch.ts`); change the two together.
 */

export interface FuzzyMatch {
  score: number;
  indices: number[];
}

function isSegmentStart(target: string, index: number): boolean {
  if (index === 0) return true;
  const prev = target[index - 1];
  return prev === '/' || prev === '.' || prev === '-' || prev === '_';
}

export function fuzzyMatch(query: string, target: string): FuzzyMatch | null {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return { score: 0, indices: [] };
  }
  const normalizedTarget = target.toLowerCase();
  const first = normalizedTarget.indexOf(normalizedQuery[0]);
  if (first === -1) return null;

  // A contiguous run beats the leftmost scattered letters: "dodo" in
  // "dev-dodo" is the word, not the "d" of "dev" plus "odo" (CAN-6405).
  let start = normalizedTarget.indexOf(normalizedQuery);
  let score = 0;
  if (start === 0) {
    score = normalizedTarget === normalizedQuery ? 1000 : 400;
  } else if (start > 0) {
    // Lowercasing can shift offsets. Choose indices using the original target
    // boundaries and award the whole-segment bonus using normalized boundaries.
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
    const lastChar = normalizedQuery[normalizedQuery.length - 1];
    const span = normalizedTarget.lastIndexOf(lastChar) - first + 1;
    // A lone low surrogate can overlap the second code unit of a matched pair.
    if (
      span <= 0 ||
      (span < normalizedQuery.length &&
        !/[\ud800-\udfff]/.test(normalizedQuery))
    ) {
      return null;
    }
  }

  const indices: number[] = [];
  let searchFrom = start === -1 ? first : start;
  const contiguous = start !== -1;
  for (const char of normalizedQuery) {
    const index = contiguous
      ? searchFrom
      : normalizedTarget.indexOf(char, searchFrom);
    if (index === -1) return null;
    indices.push(index);
    searchFrom = index + (contiguous ? char.length : 1);
  }

  let previous = -2;
  let consecutiveRun = 0;
  let bestRun = 0;
  for (const index of indices) {
    const consecutive = index === previous + 1;
    previous = index;
    consecutiveRun = consecutive ? consecutiveRun + 1 : 1;
    bestRun = Math.max(bestRun, consecutiveRun);

    score += 10;
    if (consecutive) score += 18;
    if (isSegmentStart(target, index)) score += 14;
  }

  score += bestRun * 20;
  score -= target.length;

  return { score, indices };
}
