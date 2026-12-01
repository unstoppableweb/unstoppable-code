// ---------------------------------------------------------------------------
// Shared page-size clamping for keyset-paged list endpoints.
//
// A request-supplied limit may be absent, non-finite, non-integer (e.g.
// `?limit=3.14`), or out of range. Prisma's `take` must be a positive integer,
// so callers floor and clamp the value here before computing `take: limit + 1`.
// Mirrors the contract used by the feed service's `clampLimit`.
// ---------------------------------------------------------------------------

export function clampPageLimit(
  limit: number | undefined,
  fallback: number,
  max: number,
): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return fallback;
  }
  const floored = Math.floor(limit);
  if (floored < 1) {
    return 1;
  }
  return Math.min(floored, max);
}
