// Token-level text similarity helpers shared by the ingestion advisory
// near-duplicate flag and the web eval leakage guard
// (apps/web/src/lib/memory/eval.ts re-exports these so there is a single
// implementation).

export function normalizedTokens(text: string): Set<string> {
  return new Set(
    text
      .toLocaleLowerCase('en-US')
      .normalize('NFKC')
      .split(/[^\p{L}\p{N}_-]+/u)
      .map((token) => token.trim())
      .filter(Boolean),
  );
}

export function tokenJaccard(left: string, right: string): number {
  const leftTokens = normalizedTokens(left);
  const rightTokens = normalizedTokens(right);
  const union = new Set([...leftTokens, ...rightTokens]);
  if (union.size === 0) return 0;
  let intersection = 0;
  leftTokens.forEach((token) => {
    if (rightTokens.has(token)) intersection += 1;
  });
  return intersection / union.size;
}
