import { normalizeIpLiteral, resolveTrustedClientIp } from '@/lib/client-ip';
import { loggerFor } from '@/lib/logger';

// In-memory per-IP limiter for the public usage analytics opt-out ping. It is
// a coarse backstop against a single source inflating the counter, not a
// guarantee: it is per instance and resets on restart (the endpoint is open by
// design; see docs/web-development.md). Nothing durable is kept: buckets live
// only in this process, the address is used only as the Map key, and it is
// never logged or written to the counter.
//
// A real install pings once a day, so the limit is generous enough for many
// installs behind one office or NAT egress address.
const OPT_OUT_PING_RATE_LIMIT_MAX = 20;
const OPT_OUT_PING_RATE_LIMIT_WINDOW_MS = 60 * 1000;
// Hard cap on tracked keys so a flood of distinct addresses cannot grow the
// map without bound between sweeps. At the cap, expired buckets are reclaimed
// first; a new key is refused only while the map is full of live buckets.
const OPT_OUT_PING_MAX_BUCKETS = 50_000;
// Callers whose address cannot be resolved from the trusted proxy chain share
// one bucket: over-limiting an unidentifiable caller is the safe direction.
const UNRESOLVED_CLIENT_KEY = 'unresolved';

const log = loggerFor('usage-analytics-opt-out');

interface Bucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, Bucket>();
let lastSweepAt = 0;

// Refusing a known address is ordinary throttling. Refusing the shared
// unresolved bucket or a new key at the cap drops real pings for reasons an
// operator must see (a proxy-chain misconfiguration or an address flood), so
// each logs one fixed, request-data-free warning per window.
type Refusal = 'unresolved_bucket_full' | 'bucket_cap_reached';
const lastWarnedAt: Record<Refusal, number> = {
  unresolved_bucket_full: Number.NEGATIVE_INFINITY,
  bucket_cap_reached: Number.NEGATIVE_INFINITY,
};

function warnRefusal(refusal: Refusal, now: number): void {
  if (now - lastWarnedAt[refusal] < OPT_OUT_PING_RATE_LIMIT_WINDOW_MS) return;
  lastWarnedAt[refusal] = now;
  log.warn('Usage analytics opt-out pings dropped by the rate limiter', {
    refusal,
  });
}

// One client is one IPv4 address or one IPv6 /64: a host with a routed IPv6
// prefix can rotate through every address in it, so a per-address key would
// give it a fresh bucket each time. The resolver returns IPv6 expanded to
// eight 4-digit groups (IPv4-mapped addresses come back as plain IPv4), so the
// /64 is the first four groups. Re-normalizing keeps this correct for any
// literal; one that is not an IP literal falls back to the shared bucket.
function bucketKeyFor(ip: string | null): string {
  if (ip === null) return UNRESOLVED_CLIENT_KEY;
  const normalized = normalizeIpLiteral(ip);
  if (normalized === null) return UNRESOLVED_CLIENT_KEY;
  if (!normalized.includes(':')) return normalized;
  return `${normalized.split(':').slice(0, 4).join(':')}::/64`;
}

function isExpired(bucket: Bucket, now: number): boolean {
  return now - bucket.windowStartedAt >= OPT_OUT_PING_RATE_LIMIT_WINDOW_MS;
}

// Buckets are kept in window-start order (a reopened window is re-inserted at
// the end), so the oldest are first and reclaiming stops at the first live one.
// That keeps the at-capacity check cheap even under an address flood, where
// every scan would otherwise walk a map full of live buckets.
function reclaimOldestExpiredBuckets(now: number): void {
  for (const [key, bucket] of buckets) {
    if (!isExpired(bucket, now)) return;
    buckets.delete(key);
  }
}

function sweepExpiredBuckets(now: number): void {
  if (now - lastSweepAt < OPT_OUT_PING_RATE_LIMIT_WINDOW_MS) return;
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (isExpired(bucket, now)) buckets.delete(key);
  }
}

/** Consume one unit for the request's client. True means reject it. */
export function consumeOptOutPingRateLimit(request: Request): boolean {
  const now = Date.now();
  sweepExpiredBuckets(now);
  const ip = resolveTrustedClientIp(request);
  const key = bucketKeyFor(ip);
  const existing = buckets.get(key);
  if (!existing || isExpired(existing, now)) {
    if (!existing && buckets.size >= OPT_OUT_PING_MAX_BUCKETS) {
      // The raw size still counts buckets that expired since the last sweep.
      reclaimOldestExpiredBuckets(now);
      if (buckets.size >= OPT_OUT_PING_MAX_BUCKETS) {
        warnRefusal('bucket_cap_reached', now);
        return true;
      }
    }
    // Delete first so a reopened window moves to the end of the map's order.
    buckets.delete(key);
    buckets.set(key, { count: 1, windowStartedAt: now });
    return false;
  }
  if (existing.count >= OPT_OUT_PING_RATE_LIMIT_MAX) {
    if (key === UNRESOLVED_CLIENT_KEY)
      warnRefusal('unresolved_bucket_full', now);
    return true;
  }
  existing.count += 1;
  return false;
}

/** Test seam: drop every bucket. */
export function resetOptOutPingRateLimitForTests(): void {
  buckets.clear();
  lastSweepAt = 0;
  lastWarnedAt.unresolved_bucket_full = Number.NEGATIVE_INFINITY;
  lastWarnedAt.bucket_cap_reached = Number.NEGATIVE_INFINITY;
}
