export type DeferredMatchRank = 0 | 1 | 2 | 3;

const MIN_JOINED_QUERY_CHARS = 4;

const PRODUCTS_BY_MAKER: ReadonlyMap<string, readonly string[]> = new Map([
  ['atlassian', ['jira', 'confluence']],
]);

function productsNamedBy(names: readonly string[]): string[] {
  return names
    .flatMap(words)
    .flatMap((word) => PRODUCTS_BY_MAKER.get(word) ?? []);
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function rankAcrossSeparators(
  names: readonly string[],
  text: string,
  query: string,
): DeferredMatchRank | null {
  const queryWords = words(query);
  if (queryWords.length === 0) return null;
  const spaced = queryWords.join(' ');
  const joined = queryWords.join('');
  const nameWords = names.map(words);
  const spacedNames = nameWords.map((parts) => parts.join(' '));
  const joinedNames = nameWords.map((parts) => parts.join(''));
  if (spacedNames.includes(spaced) || joinedNames.includes(joined)) return 0;
  const joinable = joined.length >= MIN_JOINED_QUERY_CHARS;
  if (
    spacedNames.some((name) => name.startsWith(spaced)) ||
    (joinable && joinedNames.some((name) => name.startsWith(joined)))
  )
    return 1;
  if (` ${words(text).join(' ')}`.includes(` ${spaced}`)) return 2;
  if (
    joinable &&
    nameWords.some((parts) =>
      parts.some((_part, start) =>
        parts.slice(start).join('').startsWith(joined),
      ),
    )
  )
    return 3;
  const textWords = new Set(words(text));
  return queryWords.every((word) => textWords.has(word)) ? 3 : null;
}

export function rankDeferredText(
  names: readonly string[],
  fields: readonly (string | undefined)[],
  query: string,
): DeferredMatchRank | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const normalizedNames = names.map((name) => name.toLowerCase());
  if (normalizedNames.some((name) => name === needle)) return 0;
  if (normalizedNames.some((name) => name.startsWith(needle))) return 1;
  const haystack = [...names, ...fields, ...productsNamedBy(names)]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const tokens = haystack.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.some((token) => token === needle || token.startsWith(needle))) {
    return 2;
  }
  if (haystack.includes(needle)) return 3;
  return rankAcrossSeparators(names, haystack, needle);
}
