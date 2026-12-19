/** How long a web that refused `features` is asked without them first. */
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

/**
 * Runs a read that asks for identity (CAN-10562), or the same read without
 * it when the web predates `features`: an earlier web core's strict params
 * refuse the field (`invalid_argument`), and asking again without it gets
 * today's answer, so a newer desktop never fails against an older web. Only
 * a refusal the plain read then answers counts; after one, reads skip the
 * ask for 10 minutes.
 */
export function createLiveShareIdentityFallback(
  now: () => number = Date.now,
): <T>(asking: () => Promise<T>, plain: () => Promise<T>) => Promise<T> {
  // One refusal for every read: it says which version the web is, so it
  // holds for viewer.list and sharedWithMe.list alike.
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
      // A request wrong for another reason fails again here, and identity
      // stays asked for.
      const result = await plain();
      refusedAt = now();
      return result;
    }
  };
}
