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

export function getSessionCeilingCredits(): number {
  return positiveFiniteNumber(
    process.env.AI_CREDITS_SESSION_CEILING_CREDITS,
    DEFAULT_SESSION_CEILING_CREDITS,
  );
}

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

export function getSessionMissingUsageFloorCredits(): number {
  return positiveFiniteNumber(
    process.env.AI_CREDITS_SESSION_MISSING_USAGE_FLOOR_CREDITS,
    DEFAULT_SESSION_MISSING_USAGE_FLOOR_CREDITS,
  );
}

export function getSessionTokenRetentionHours(): number {
  return positiveFiniteNumber(
    process.env.AI_CREDITS_SESSION_TOKEN_RETENTION_HOURS,
    DEFAULT_SESSION_TOKEN_RETENTION_HOURS,
  );
}
