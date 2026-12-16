/**
 * How long a stream reuses a yes from its access check: just under the 25 s
 * keepalive tick, so the steady state is one check per tick per connection,
 * and a lost access is never missed for more than one interval.
 */
export const STREAM_ACCESS_TTL_MS = 20_000;

/**
 * Wraps a stream's access check for `streamRealtime`'s `revalidate`, reusing
 * a yes for {@link STREAM_ACCESS_TTL_MS}. Only a yes is cached, so a refusal
 * ends the stream on the check that sees it. Create one per connection, never
 * module-level: a shared memo would let one subscriber's answer serve another.
 */
export function memoizeStreamAccess(
  check: () => Promise<boolean>,
  nowMs: () => number = () => Date.now(),
): () => Promise<boolean> {
  let authorizedUntil = 0;
  return async (): Promise<boolean> => {
    if (nowMs() < authorizedUntil) return true;
    const ok = await check();
    if (ok) authorizedUntil = nowMs() + STREAM_ACCESS_TTL_MS;
    return ok;
  };
}
