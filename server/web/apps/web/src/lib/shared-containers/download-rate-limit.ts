const WINDOW_MS = 60_000;
const MAX_SIGNED_URLS_PER_WINDOW = 400;
const MAX_TRACKED_SCOPES = 10_000;

interface Bucket {
  count: number;
  startedAt: number;
}

const buckets = new Map<string, Bucket>();

export function consumeSharedContainerDownloadRateLimit(
  userId: number,
  containerId: number,
  artifactCount: number,
  now = Date.now(),
): boolean {
  const key = `${userId}:${containerId}`;
  const current = buckets.get(key);
  if (!current || now - current.startedAt >= WINDOW_MS) {
    for (const [scope, bucket] of buckets) {
      if (now - bucket.startedAt >= WINDOW_MS) buckets.delete(scope);
    }
    while (buckets.size >= MAX_TRACKED_SCOPES) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
    buckets.set(key, { count: artifactCount, startedAt: now });
    return true;
  }
  if (current.count + artifactCount > MAX_SIGNED_URLS_PER_WINDOW) return false;
  current.count += artifactCount;
  buckets.delete(key);
  buckets.set(key, current);
  return true;
}
