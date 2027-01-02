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
    const lastChar = normalizedQuery[normalizedQuery.length - 1];
    const span = normalizedTarget.lastIndexOf(lastChar) - first + 1;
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
