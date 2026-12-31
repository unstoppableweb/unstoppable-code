export const STREAM_ACCESS_TTL_MS = 20_000;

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
