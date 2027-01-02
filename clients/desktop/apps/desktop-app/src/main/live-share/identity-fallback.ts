const FEATURES_REFUSED_MS = 10 * 60_000;

function isInvalidArgument(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return false;
  const payload: unknown = error.payload;
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'kind' in payload &&
    payload.kind === 'invalid_argument'
  );
}

export function createLiveShareIdentityFallback(
  now: () => number = Date.now,
): <T>(asking: () => Promise<T>, plain: () => Promise<T>) => Promise<T> {
  let refusedAt: number | null = null;
  return async <T>(
    asking: () => Promise<T>,
    plain: () => Promise<T>,
  ): Promise<T> => {
    if (refusedAt !== null && now() - refusedAt < FEATURES_REFUSED_MS)
      return plain();
    try {
      const result = await asking();
      refusedAt = null;
      return result;
    } catch (error) {
      if (!isInvalidArgument(error)) throw error;
      const result = await plain();
      refusedAt = now();
      return result;
    }
  };
}
