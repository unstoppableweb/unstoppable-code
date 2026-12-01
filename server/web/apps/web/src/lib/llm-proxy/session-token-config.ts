const DEFAULT_SESSION_CEILING_CREDITS = 100;
const DEFAULT_SESSION_CONCURRENCY_LIMIT = 64;
const DEFAULT_SESSION_MISSING_USAGE_FLOOR_CREDITS = 1;
const DEFAULT_SESSION_TOKEN_RETENTION_HOURS = 72;
const DEFAULT_USER_CONCURRENCY_LIMIT = 8;
const MAX_USER_CONCURRENCY_LIMIT = 64;

function positiveFiniteNumber(
  raw: string | undefined,
  fallback: number,
): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Default cumulative credit ceiling stamped onto newly minted sessions. */
export function getSessionCeilingCredits(): number {
  return positiveFiniteNumber(
    process.env.AI_CREDITS_SESSION_CEILING_CREDITS,
    DEFAULT_SESSION_CEILING_CREDITS,
  );
}

/** Per-process, per-token in-flight safety backstop for cowork sessions. */
export function getSessionConcurrencyLimit(): number {
  return Math.max(
    1,
    Math.trunc(
      positiveFiniteNumber(
        process.env.AI_CREDITS_SESSION_CONCURRENCY_LIMIT,
        DEFAULT_SESSION_CONCURRENCY_LIMIT,
      ),
    ),
  );
}

/**
 * Per-process, per-user in-flight limit for signed-in (non-cowork, non-guest)
 * keys. Read on every call; `1` restores the pre-CAN-3088 behavior.
 *
 * Clamped to `MAX_USER_CONCURRENCY_LIMIT`. These keys are admitted on a
 * point-in-time balance check with no hold and usage debits may go negative,
 * so this limit is the only bound on how many unpaid turns one account can
 * have in flight per process. A mistyped value must not switch it off.
 */
export function getUserConcurrencyLimit(): number {
  return Math.min(
    MAX_USER_CONCURRENCY_LIMIT,
    Math.max(
      1,
      Math.trunc(
        positiveFiniteNumber(
          process.env.AI_CREDITS_USER_CONCURRENCY_LIMIT,
          DEFAULT_USER_CONCURRENCY_LIMIT,
        ),
      ),
    ),
  );
}

/** Nonzero ceiling-only fallback when a completed turn reports no usage. */
export function getSessionMissingUsageFloorCredits(): number {
  return positiveFiniteNumber(
    process.env.AI_CREDITS_SESSION_MISSING_USAGE_FLOOR_CREDITS,
    DEFAULT_SESSION_MISSING_USAGE_FLOOR_CREDITS,
  );
}

/** Keep expired credential tombstones long enough to preserve session spend. */
export function getSessionTokenRetentionHours(): number {
  return positiveFiniteNumber(
    process.env.AI_CREDITS_SESSION_TOKEN_RETENTION_HOURS,
    DEFAULT_SESSION_TOKEN_RETENTION_HOURS,
  );
}
