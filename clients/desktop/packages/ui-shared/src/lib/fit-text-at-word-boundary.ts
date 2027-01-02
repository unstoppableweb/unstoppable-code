const BREAKABLE_SPACES = new Set([
  ' ',
  '\t',
  '\n',
  '\r',
  '\u1680',
  '\u2000',
  '\u2001',
  '\u2002',
  '\u2003',
  '\u2004',
  '\u2005',
  '\u2006',
  '\u2008',
  '\u2009',
  '\u200A',
  '\u205F',
  '\u3000',
]);

function isBreakableSpace(char: string): boolean {
  return BREAKABLE_SPACES.has(char);
}

export function fitTextAtWordBoundary(
  text: string,
  budget: number,
  measure: (end: number) => number,
): number | null {
  if (!Number.isFinite(budget) || budget <= 0) return null;
  const ends: number[] = [];
  for (let index = 1; index < text.length; index += 1) {
    if (
      isBreakableSpace(text.charAt(index)) &&
      !isBreakableSpace(text.charAt(index - 1))
    ) {
      ends.push(index);
    }
  }
  let fitted: number | null = null;
  let low = 0;
  let high = ends.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const end = ends[middle];
    if (end === undefined) break;
    if (measure(end) <= budget) {
      fitted = end;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return fitted;
}

export function wordLimitEnd(text: string, maxWords: number): number | null {
  if (!Number.isSafeInteger(maxWords) || maxWords < 1) return null;
  let words = 0;
  let limit: number | null = null;
  for (let index = 1; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (limit !== null) {
      if (!isBreakableSpace(char)) return limit;
    } else if (
      isBreakableSpace(char) &&
      !isBreakableSpace(text.charAt(index - 1))
    ) {
      words += 1;
      if (words === maxWords) limit = index;
    }
  }
  return null;
}
