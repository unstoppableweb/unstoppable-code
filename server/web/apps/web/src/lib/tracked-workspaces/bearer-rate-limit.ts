// Per-process token buckets: each user/action refills 60 mutations per minute,
// with a burst of 60. Budgets reset on restart and are independent per replica.
const REFILL_PER_MINUTE = 60;
const BURST = 60;
const MINUTE_MS = 60_000;
const MAX_TRACKED_SCOPES = 10_000;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export interface OrgProjectBearerRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

const buckets = new Map<string, Bucket>();

export function consumeOrgProjectBearerRateLimit(
  userId: number,
  action:
    | 'personal-organization-upgrade'
    | 'organization-invite'
    | 'member-project-share'
    | 'claim'
    | 'complete'
    | 'detach'
    | 'preference'
    | 'personal-registration'
    | 'shared-multi-repo-create'
    | 'member-project-create'
    | 'member-project-update'
    | 'activity-transfer'
    | 'repository-refresh'
    | 'project-identity-write'
    | 'project-identity-read',
): OrgProjectBearerRateLimitResult {
  const now = Date.now();
  const key = `${userId}:${action}`;
  const existing = buckets.get(key);
  const tokens = existing
    ? Math.min(
        BURST,
        existing.tokens +
          (Math.max(0, now - existing.updatedAt) * REFILL_PER_MINUTE) /
            MINUTE_MS,
      )
    : BURST;
  // Bound memory using the same oldest-scope eviction as sibling limiters.
  buckets.delete(key);
  while (buckets.size >= MAX_TRACKED_SCOPES) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
  const limited = tokens < 1;
  buckets.set(key, { tokens: limited ? tokens : tokens - 1, updatedAt: now });
  return {
    limited,
    retryAfterSeconds: limited
      ? Math.max(
          1,
          Math.ceil(((1 - tokens) * MINUTE_MS) / REFILL_PER_MINUTE / 1000),
        )
      : 0,
  };
}
