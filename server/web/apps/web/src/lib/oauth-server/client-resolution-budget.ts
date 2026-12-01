import { randomUUID } from 'node:crypto';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  CLIENT_RESOLUTION_FAILURE_CATEGORIES,
  CLIENT_RESOLUTION_LIMITS as LIMITS,
  digestKey,
  originScope,
  urlScope,
  type BreakerCheck,
  type BudgetAdmission,
  type BudgetLease,
  type ClientResolutionBudget,
  type ClientResolutionContext,
  type ClientResolutionFailureCategory,
  type NegativeCacheCheck,
  type ResolutionOutcome,
} from './client-resolution-contract';
import type { OAuthDb } from './contract';

/**
 * PostgreSQL implementation of the pre-authentication client-resolution
 * budget (threat review T2). Every decision runs in one short transaction that
 * first takes per-scope advisory locks in sorted order (so concurrent pods
 * serialize per scope and never deadlock), then reads and writes with database
 * time. Rolling windows are exact: one event row per admitted unit, counted
 * over the last 60 seconds. Any store error fails closed.
 */

const log = loggerFor('oauth-server');

const FAIL_CLOSED_RETRY_SECONDS = 30;
const TRANSACTION_OPTIONS = { maxWait: 2_000, timeout: 5_000 };

function isClientResolutionFailureCategory(
  value: string | null,
): value is ClientResolutionFailureCategory {
  return (
    value !== null &&
    CLIENT_RESOLUTION_FAILURE_CATEGORIES.some((category) => category === value)
  );
}

const GLOBAL = {
  requests: digestKey('budget', 'requests:global'),
  outbound: digestKey('budget', 'outbound:global'),
  inflight: digestKey('budget', 'inflight:global'),
  breaker: digestKey('budget', 'breaker:global'),
  capacity: digestKey('budget', 'capacity'),
} as const;

function sourceScope(
  kind: 'requests' | 'outbound',
  sourceDigest: string,
): string {
  return digestKey(`budget:${kind}:source`, sourceDigest);
}

function originInflightScope(origin: URL): string {
  return digestKey('budget:inflight:origin', originScope(origin));
}

function originBreakerScope(origin: URL): string {
  return digestKey('budget:breaker:origin', originScope(origin));
}

type EventKind = 'request' | 'outbound' | 'attempt' | 'failure';

async function lockScopes(
  tx: OAuthDb,
  scopes: readonly string[],
): Promise<void> {
  for (const scope of [...new Set(scopes)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`oauth-client-resolution:${scope}`}, 0))`;
  }
}

async function countWindow(
  tx: OAuthDb,
  scope: string,
  kind: EventKind,
): Promise<{ count: number; retryAfterSeconds: number }> {
  const rows = await tx.$queryRaw<
    Array<{ count: number; retry: number | null }>
  >`
    SELECT count(*)::int AS count,
      CEIL(EXTRACT(EPOCH FROM (
        min(created_at) + ${LIMITS.windowSeconds}::int * interval '1 second' - clock_timestamp()
      )))::int AS retry
    FROM oauth_client_resolution_events
    WHERE scope = ${scope} AND kind = ${kind}
      AND created_at > clock_timestamp() - ${LIMITS.windowSeconds}::int * interval '1 second'`;
  const row = rows[0];
  return {
    count: row?.count ?? 0,
    retryAfterSeconds: Math.max(1, row?.retry ?? 1),
  };
}

async function insertEvent(
  tx: OAuthDb,
  scope: string,
  kind: EventKind,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO oauth_client_resolution_events (external_id, scope, kind, created_at, updated_at)
    VALUES (gen_random_uuid(), ${scope}, ${kind}, clock_timestamp(), clock_timestamp())`;
}

async function pruneEvents(
  tx: OAuthDb,
  scopes: readonly string[],
): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM oauth_client_resolution_events
    WHERE scope = ANY(${[...scopes]}::text[])
      AND created_at <= clock_timestamp() - ${LIMITS.windowSeconds}::int * interval '1 second'`;
}

/** Admit one unit into every window, or none: all-or-nothing per call. */
async function admitWindows(
  windows: ReadonlyArray<{ scope: string; cap: number }>,
  kind: EventKind,
): Promise<BudgetAdmission> {
  return prisma.$transaction(async (tx) => {
    const scopes = windows.map((window) => window.scope);
    await lockScopes(tx, scopes);
    await pruneEvents(tx, scopes);
    let retryAfterSeconds = 0;
    for (const window of windows) {
      const state = await countWindow(tx, window.scope, kind);
      if (state.count >= window.cap) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          state.retryAfterSeconds,
        );
      }
    }
    if (retryAfterSeconds > 0) return { admitted: false, retryAfterSeconds };
    for (const scope of scopes) await insertEvent(tx, scope, kind);
    return { admitted: true };
  }, TRANSACTION_OPTIONS);
}

/**
 * Key-cap guard; the caller must hold the capacity lock. Counts lease and
 * failure keys, evicts expired leases, idle state and then the oldest settled
 * negative-cache entries, never an active lease. False means fail closed.
 */
async function ensureCapacity(tx: OAuthDb, newKeys: number): Promise<boolean> {
  const total = async (): Promise<number> => {
    const rows = await tx.$queryRaw<Array<{ total: number }>>`
      SELECT ((SELECT count(*) FROM oauth_client_resolution_leases)
        + (SELECT count(*) FROM oauth_client_resolution_failures))::int AS total`;
    return rows[0]?.total ?? Number.POSITIVE_INFINITY;
  };
  if ((await total()) + newKeys <= LIMITS.keyCap) return true;
  await tx.$executeRaw`
    DELETE FROM oauth_client_resolution_leases WHERE expires_at <= clock_timestamp()`;
  await tx.$executeRaw`
    DELETE FROM oauth_client_resolution_failures
    WHERE last_used_at <= clock_timestamp() - ${LIMITS.idleRetentionSeconds}::int * interval '1 second'
      AND (open_until IS NULL OR open_until <= clock_timestamp())
      AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM oauth_client_resolution_leases l
        WHERE l.scope = oauth_client_resolution_failures.scope
          AND l.kind = 'probe' AND l.expires_at > clock_timestamp()
      )`;
  const excess = (await total()) + newKeys - LIMITS.keyCap;
  if (excess > 0) {
    await tx.$executeRaw`
      DELETE FROM oauth_client_resolution_failures
      WHERE id IN (
        SELECT id FROM oauth_client_resolution_failures
        WHERE kind = 'url' AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())
        ORDER BY last_used_at ASC
        LIMIT ${excess}::int
      )`;
  }
  return (await total()) + newKeys <= LIMITS.keyCap;
}

async function insertLease(
  tx: OAuthDb,
  scope: string,
  kind: 'url' | 'inflight' | 'probe',
  until: Date,
): Promise<BudgetLease | null> {
  const holder = randomUUID();
  // Times cross the driver as epoch milliseconds: a timestamp parameter or
  // result is reinterpreted in a non-UTC session time zone.
  const rows = await tx.$queryRaw<Array<{ expires_ms: number }>>`
    INSERT INTO oauth_client_resolution_leases (external_id, scope, kind, holder, expires_at, created_at, updated_at)
    SELECT gen_random_uuid(), ${scope}, ${kind}, ${holder}::uuid,
      LEAST(
        clock_timestamp() + ${LIMITS.urlLeaseSeconds}::int * interval '1 second',
        to_timestamp(${until.getTime()}::double precision / 1000)
      ),
      clock_timestamp(), clock_timestamp()
    WHERE to_timestamp(${until.getTime()}::double precision / 1000) > clock_timestamp()
    RETURNING (EXTRACT(EPOCH FROM expires_at) * 1000)::float8 AS expires_ms`;
  const row = rows[0];
  return row ? { scope, holder, expiresAt: new Date(row.expires_ms) } : null;
}

async function activeLeaseCount(
  tx: OAuthDb,
  scope: string,
  kind: 'url' | 'inflight' | 'probe',
): Promise<number> {
  await tx.$executeRaw`
    DELETE FROM oauth_client_resolution_leases
    WHERE scope = ${scope} AND expires_at <= clock_timestamp()`;
  const rows = await tx.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM oauth_client_resolution_leases
    WHERE scope = ${scope} AND kind = ${kind}`;
  return rows[0]?.count ?? Number.POSITIVE_INFINITY;
}

type BreakerRow = {
  scope: string;
  openUntil: Date | null;
  backoffSeconds: number;
};

async function breakerRows(
  tx: OAuthDb,
  scopes: readonly string[],
): Promise<Map<string, BreakerRow>> {
  const rows = await tx.$queryRaw<
    Array<{ scope: string; open_ms: number | null; backoff_seconds: number }>
  >`
    SELECT scope, (EXTRACT(EPOCH FROM open_until) * 1000)::float8 AS open_ms, backoff_seconds
    FROM oauth_client_resolution_failures
    WHERE scope = ANY(${[...scopes]}::text[])`;
  return new Map(
    rows.map((row) => [
      row.scope.trim(),
      {
        scope: row.scope.trim(),
        openUntil: row.open_ms === null ? null : new Date(row.open_ms),
        backoffSeconds: row.backoff_seconds,
      },
    ]),
  );
}

async function dbNow(tx: OAuthDb): Promise<Date> {
  const rows = await tx.$queryRaw<Array<{ now_ms: number }>>`
    SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS now_ms`;
  return new Date(rows[0]?.now_ms ?? Date.now());
}

function secondsUntil(target: Date, now: Date): number {
  return Math.max(1, Math.ceil((target.getTime() - now.getTime()) / 1000));
}

/** Open (or reopen) a breaker for `seconds`, creating its row if needed. */
async function openBreaker(
  tx: OAuthDb,
  scope: string,
  kind: 'origin' | 'global',
  seconds: number,
): Promise<void> {
  const existing = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM oauth_client_resolution_failures WHERE scope = ${scope}`;
  if (existing.length === 0 && !(await ensureCapacity(tx, 1))) return;
  await tx.$executeRaw`
    INSERT INTO oauth_client_resolution_failures
      (external_id, scope, kind, backoff_seconds, open_until, last_used_at, created_at, updated_at)
    VALUES (gen_random_uuid(), ${scope}, ${kind}, ${seconds}::int,
      clock_timestamp() + ${seconds}::int * interval '1 second',
      clock_timestamp(), clock_timestamp(), clock_timestamp())
    ON CONFLICT (scope) DO UPDATE SET
      backoff_seconds = EXCLUDED.backoff_seconds,
      open_until = EXCLUDED.open_until,
      last_used_at = clock_timestamp(),
      updated_at = clock_timestamp()`;
}

async function closeBreaker(tx: OAuthDb, scope: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE oauth_client_resolution_failures
    SET open_until = NULL, backoff_seconds = 0, consecutive_failures = 0,
      last_used_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE scope = ${scope}`;
  // A closed breaker starts a fresh window, so old failures cannot reopen it.
  await tx.$executeRaw`
    DELETE FROM oauth_client_resolution_events WHERE scope = ${scope}`;
}

async function recordUrlOutcome(
  tx: OAuthDb,
  scope: string,
  outcome: ResolutionOutcome,
): Promise<void> {
  if (outcome.success) {
    await tx.$executeRaw`
      DELETE FROM oauth_client_resolution_failures WHERE scope = ${scope}`;
    return;
  }
  const existing = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM oauth_client_resolution_failures WHERE scope = ${scope}`;
  // shortcut: at a full key cap a failed URL is not negatively cached; the
  // outbound and in-flight budgets still bound its retries.
  if (existing.length === 0 && !(await ensureCapacity(tx, 1))) return;
  await tx.$executeRaw`
    INSERT INTO oauth_client_resolution_failures
      (external_id, scope, kind, category, consecutive_failures, backoff_seconds,
       next_attempt_at, last_used_at, created_at, updated_at)
    VALUES (gen_random_uuid(), ${scope}, 'url', ${outcome.category}, 1,
      ${LIMITS.negativeInitialSeconds}::int,
      clock_timestamp() + ${LIMITS.negativeInitialSeconds}::int * interval '1 second',
      clock_timestamp(), clock_timestamp(), clock_timestamp())
    ON CONFLICT (scope) DO UPDATE SET
      category = EXCLUDED.category,
      consecutive_failures = oauth_client_resolution_failures.consecutive_failures + 1,
      backoff_seconds = LEAST(
        GREATEST(oauth_client_resolution_failures.backoff_seconds, ${LIMITS.negativeInitialSeconds / 2}::int) * 2,
        ${LIMITS.negativeMaxSeconds}::int),
      next_attempt_at = clock_timestamp() + LEAST(
        GREATEST(oauth_client_resolution_failures.backoff_seconds, ${LIMITS.negativeInitialSeconds / 2}::int) * 2,
        ${LIMITS.negativeMaxSeconds}::int) * interval '1 second',
      last_used_at = clock_timestamp(),
      updated_at = clock_timestamp()`;
}

async function settleProbe(
  tx: OAuthDb,
  probe: BudgetLease,
  kind: 'origin' | 'global',
  success: boolean,
  rows: Map<string, BreakerRow>,
): Promise<void> {
  const held = await tx.$queryRaw<Array<{ id: number }>>`
    DELETE FROM oauth_client_resolution_leases
    WHERE scope = ${probe.scope} AND holder = ${probe.holder}::uuid
      AND kind = 'probe' AND expires_at > clock_timestamp()
    RETURNING id`;
  if (held.length === 0) return;
  if (success) {
    await closeBreaker(tx, probe.scope);
    return;
  }
  const base =
    kind === 'origin'
      ? LIMITS.originBreakerOpenSeconds
      : LIMITS.globalBreakerOpenSeconds;
  const max =
    kind === 'origin'
      ? LIMITS.originBreakerMaxSeconds
      : LIMITS.globalBreakerMaxSeconds;
  const previous = rows.get(probe.scope)?.backoffSeconds ?? base;
  await openBreaker(
    tx,
    probe.scope,
    kind,
    Math.min(Math.max(previous, base) * 2, max),
  );
}

async function failClosed<T>(
  operation: string,
  fallback: T,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    log.warn(`[client-resolution] ${operation} failed closed`, {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return fallback;
  }
}

// Assignable to every admission-shaped result, including `BreakerCheck`.
const UNAVAILABLE: { admitted: false; retryAfterSeconds: number } = {
  admitted: false,
  retryAfterSeconds: FAIL_CLOSED_RETRY_SECONDS,
};

export function createClientResolutionBudget(): ClientResolutionBudget {
  return {
    admitRequest(ctx: ClientResolutionContext): Promise<BudgetAdmission> {
      return failClosed('admitRequest', UNAVAILABLE, () =>
        admitWindows(
          [
            { scope: GLOBAL.requests, cap: LIMITS.requestsGlobal },
            {
              scope: sourceScope('requests', ctx.sourceDigest),
              cap: LIMITS.requestsPerSource,
            },
          ],
          'request',
        ),
      );
    },

    admitOutbound(ctx: ClientResolutionContext): Promise<BudgetAdmission> {
      return failClosed('admitOutbound', UNAVAILABLE, () =>
        admitWindows(
          [
            { scope: GLOBAL.outbound, cap: LIMITS.outboundGlobal },
            {
              scope: sourceScope('outbound', ctx.sourceDigest),
              cap: LIMITS.outboundPerSource,
            },
          ],
          'outbound',
        ),
      );
    },

    checkNegativeCache(
      ctx: ClientResolutionContext,
      url: string,
    ): Promise<NegativeCacheCheck> {
      return failClosed<NegativeCacheCheck>(
        'checkNegativeCache',
        UNAVAILABLE,
        async () => {
          const rows = await prisma.$queryRaw<
            Array<{ retry: number; category: string | null }>
          >`
          SELECT CEIL(EXTRACT(EPOCH FROM (next_attempt_at - clock_timestamp())))::int AS retry,
            category
          FROM oauth_client_resolution_failures
          WHERE scope = ${urlScope(ctx.issuer, url)} AND next_attempt_at > clock_timestamp()`;
          const row = rows[0];
          if (row === undefined) return { admitted: true };
          const category = isClientResolutionFailureCategory(row.category)
            ? row.category
            : undefined;
          return {
            admitted: false,
            retryAfterSeconds: Math.max(1, row.retry),
            ...(category === undefined ? {} : { category }),
          };
        },
      );
    },

    checkBreakers(
      ctx: ClientResolutionContext,
      origin: URL,
    ): Promise<BreakerCheck> {
      return failClosed<BreakerCheck>('checkBreakers', UNAVAILABLE, () =>
        prisma.$transaction(async (tx): Promise<BreakerCheck> => {
          const breakers = [originBreakerScope(origin), GLOBAL.breaker];
          await lockScopes(tx, [GLOBAL.capacity, ...breakers]);
          const now = await dbNow(tx);
          const rows = await breakerRows(tx, breakers);
          const halfOpen: string[] = [];
          let retryAfterSeconds = 0;
          for (const scope of breakers) {
            // An active probe is authoritative even if cleanup removed the
            // breaker row: nothing else passes until that probe settles.
            if ((await activeLeaseCount(tx, scope, 'probe')) > 0) {
              retryAfterSeconds = Math.max(retryAfterSeconds, 1);
              continue;
            }
            const openUntil = rows.get(scope)?.openUntil ?? null;
            if (openUntil === null) continue;
            if (openUntil.getTime() > now.getTime()) {
              retryAfterSeconds = Math.max(
                retryAfterSeconds,
                secondsUntil(openUntil, now),
              );
            } else {
              halfOpen.push(scope);
            }
          }
          if (retryAfterSeconds > 0)
            return { admitted: false, retryAfterSeconds };
          if (
            halfOpen.length > 0 &&
            !(await ensureCapacity(tx, halfOpen.length))
          ) {
            return UNAVAILABLE;
          }
          if (halfOpen.length > 0) {
            // Claiming a probe is activity: idle cleanup must keep the row.
            await tx.$executeRaw`
              UPDATE oauth_client_resolution_failures
              SET last_used_at = clock_timestamp(), updated_at = clock_timestamp()
              WHERE scope = ANY(${halfOpen}::text[])`;
          }
          const probes: BudgetLease[] = [];
          for (const scope of halfOpen) {
            const probe = await insertLease(tx, scope, 'probe', ctx.deadline);
            if (!probe) throw new Error('probe claim past deadline');
            probes.push(probe);
          }
          return { admitted: true, probes };
        }, TRANSACTION_OPTIONS),
      );
    },

    claimUrlLease(
      ctx: ClientResolutionContext,
      url: string,
    ): Promise<BudgetLease | null> {
      return failClosed<BudgetLease | null>('claimUrlLease', null, () =>
        prisma.$transaction(async (tx) => {
          const scope = urlScope(ctx.issuer, url);
          await lockScopes(tx, [GLOBAL.capacity, scope]);
          if ((await activeLeaseCount(tx, scope, 'url')) > 0) return null;
          if (!(await ensureCapacity(tx, 1))) return null;
          return insertLease(tx, scope, 'url', ctx.deadline);
        }, TRANSACTION_OPTIONS),
      );
    },

    acquireInflight(
      ctx: ClientResolutionContext,
      origin: URL,
      until: Date,
    ): Promise<readonly BudgetLease[] | null> {
      return failClosed<readonly BudgetLease[] | null>(
        'acquireInflight',
        null,
        () =>
          prisma.$transaction(async (tx) => {
            const scopes = [GLOBAL.inflight, originInflightScope(origin)];
            await lockScopes(tx, [GLOBAL.capacity, ...scopes]);
            if (
              (await activeLeaseCount(tx, GLOBAL.inflight, 'inflight')) >=
              LIMITS.inflightGlobal
            ) {
              return null;
            }
            if (
              (await activeLeaseCount(
                tx,
                originInflightScope(origin),
                'inflight',
              )) >= LIMITS.inflightPerOrigin
            ) {
              return null;
            }
            if (!(await ensureCapacity(tx, 2))) return null;
            const end =
              until.getTime() < ctx.deadline.getTime() ? until : ctx.deadline;
            const leases: BudgetLease[] = [];
            for (const scope of scopes) {
              const lease = await insertLease(tx, scope, 'inflight', end);
              if (!lease) throw new Error('in-flight slot past deadline');
              leases.push(lease);
            }
            return leases;
          }, TRANSACTION_OPTIONS),
      );
    },

    completeUrlLease(
      lease: BudgetLease,
      origin: URL,
      outcome: ResolutionOutcome,
      probes: readonly BudgetLease[],
      persist?: (tx: OAuthDb) => Promise<void>,
    ): Promise<'completed' | 'lease_lost'> {
      return failClosed<'completed' | 'lease_lost'>(
        'completeUrlLease',
        'lease_lost',
        () =>
          prisma.$transaction(async (tx) => {
            const originBreaker = originBreakerScope(origin);
            await lockScopes(tx, [
              GLOBAL.capacity,
              lease.scope,
              originBreaker,
              GLOBAL.breaker,
            ]);
            const held = await tx.$queryRaw<Array<{ id: number }>>`
            SELECT id FROM oauth_client_resolution_leases
            WHERE scope = ${lease.scope} AND holder = ${lease.holder}::uuid
              AND kind = 'url' AND expires_at > clock_timestamp()`;
            if (held.length === 0) return 'lease_lost';

            if (outcome.success && persist) await persist(tx);
            await pruneEvents(tx, [originBreaker, GLOBAL.breaker]);
            await insertEvent(tx, originBreaker, 'attempt');
            if (!outcome.success) {
              await insertEvent(tx, originBreaker, 'failure');
              await insertEvent(tx, GLOBAL.breaker, 'failure');
            }
            await recordUrlOutcome(tx, lease.scope, outcome);

            const rows = await breakerRows(tx, [originBreaker, GLOBAL.breaker]);
            const probed = new Set<string>();
            for (const probe of probes) {
              const kind = probe.scope === GLOBAL.breaker ? 'global' : 'origin';
              if (
                probe.scope !== GLOBAL.breaker &&
                probe.scope !== originBreaker
              )
                continue;
              await settleProbe(tx, probe, kind, outcome.success, rows);
              probed.add(probe.scope);
            }

            const now = await dbNow(tx);
            const isOpen = (scope: string): boolean => {
              const openUntil = rows.get(scope)?.openUntil ?? null;
              return openUntil !== null && openUntil.getTime() > now.getTime();
            };
            // Successes count as attempts too, so evaluate after every completion.
            if (!probed.has(originBreaker) && !isOpen(originBreaker)) {
              const attempts = await countWindow(tx, originBreaker, 'attempt');
              const failures = await countWindow(tx, originBreaker, 'failure');
              if (
                attempts.count >= LIMITS.originBreakerMinAttempts &&
                failures.count >=
                  attempts.count * LIMITS.originBreakerFailureRatio
              ) {
                await openBreaker(
                  tx,
                  originBreaker,
                  'origin',
                  LIMITS.originBreakerOpenSeconds,
                );
              }
            }
            if (
              !outcome.success &&
              !probed.has(GLOBAL.breaker) &&
              !isOpen(GLOBAL.breaker)
            ) {
              const failures = await countWindow(tx, GLOBAL.breaker, 'failure');
              if (failures.count >= LIMITS.globalBreakerFailures) {
                await openBreaker(
                  tx,
                  GLOBAL.breaker,
                  'global',
                  LIMITS.globalBreakerOpenSeconds,
                );
              }
            }

            await tx.$executeRaw`
            DELETE FROM oauth_client_resolution_leases
            WHERE scope = ${lease.scope} AND holder = ${lease.holder}::uuid`;
            return 'completed';
          }, TRANSACTION_OPTIONS),
      );
    },

    release(leases: readonly BudgetLease[]): Promise<void> {
      if (leases.length === 0) return Promise.resolve();
      return failClosed('release', undefined, async () => {
        await prisma.$executeRaw`
          DELETE FROM oauth_client_resolution_leases
          WHERE holder = ANY(${leases.map((lease) => lease.holder)}::uuid[])`;
      });
    },
  };
}

/** Remove expired leases, old events and idle settled state. */
export async function sweepClientResolutionState(): Promise<{
  events: number;
  leases: number;
  failures: number;
}> {
  const events = await prisma.$executeRaw`
    DELETE FROM oauth_client_resolution_events
    WHERE created_at <= clock_timestamp() - ${LIMITS.windowSeconds * 2}::int * interval '1 second'`;
  const leases = await prisma.$executeRaw`
    DELETE FROM oauth_client_resolution_leases WHERE expires_at <= clock_timestamp()`;
  const failures = await prisma.$executeRaw`
    DELETE FROM oauth_client_resolution_failures
    WHERE last_used_at <= clock_timestamp() - ${LIMITS.idleRetentionSeconds}::int * interval '1 second'
      AND (open_until IS NULL OR open_until <= clock_timestamp())
      AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM oauth_client_resolution_leases l
        WHERE l.scope = oauth_client_resolution_failures.scope
          AND l.kind = 'probe' AND l.expires_at > clock_timestamp()
      )`;
  return { events, leases, failures };
}

// Exported for the PostgreSQL suite only.
export const CLIENT_RESOLUTION_BUDGET_SCOPES_FOR_TESTS = {
  ...GLOBAL,
  originBreakerScope,
  originInflightScope,
  sourceScope,
} as const;
