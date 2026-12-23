export const CHECKPOINT_MAX_BYTES = 1024 * 1024;
export const CHECKPOINT_MAX_SCOPES = 4096;
/** Pick a stable prefix of audited scopes that fits both writer limits. */
export function boundStartupStreamRepairCheckpointScopes(
  covered: [string, number][],
): Readonly<Record<string, number>> {
  covered.sort(([left], [right]): number => {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
  // Budget for the longest valid cutoff so the selected scopes fit either
  // when keeping the old cutoff or advancing it.
  let bytesLeft =
    CHECKPOINT_MAX_BYTES -
    JSON.stringify({ version: 2, cutoff: Number.MAX_SAFE_INTEGER, scopes: {} })
      .length;
  const scopes: Record<string, number> = {};
  for (const [key, count] of covered.slice(0, CHECKPOINT_MAX_SCOPES)) {
    // Valid scope keys contain only unescaped ASCII. Include both quotes,
    // the colon, and a comma (even for the first entry).
    bytesLeft -= key.length + String(count).length + 4;
    if (bytesLeft < 0) break;
    scopes[key] = count;
  }
  return scopes;
}
