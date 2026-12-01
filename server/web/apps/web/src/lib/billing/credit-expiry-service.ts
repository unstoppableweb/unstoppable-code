// ---------------------------------------------------------------------------
// Explicit-expiry credit sweeper (CAN-1224, refactored to explicit expiry in
// CAN-1545 / G15).
//
// AI credits carry an explicit `expires_at` timestamp: this sweep retires the
// surviving credits of any owner whose ledger has rows with
// `expires_at IS NOT NULL AND expires_at <= now`. Native PURCHASE / AUTO_TOP_UP
// rows default `expires_at` to `created_at + AI_CREDIT_VALIDITY_DAYS` (30 days,
// preserving the original age-based semantics), while the ECW reconciling
// importer stamps `now + 30d` on the GRANT rows it seeds — so imported purchased
// credits expire the same way. Rows with a null `expires_at` (historical drip,
// monthly allotment, refunds) never age-expire here. Without this sweep,
// expiring credits never leave the ledger and balances diverge from UD's model.
//
// ALLOTMENT CREDITS NEVER EXPIRE. Subscription tiers were removed, and
// outstanding plan-allotment balances (`GRANT` rows whose metadata `kind` is
// `monthly_allotment` or `membership_allotment`) are kept forever, even when a
// historical refund stamped an `expires_at` on them. Both the due predicate and
// the per-owner aged-row read skip those rows (`isAllotmentGrantRow`), so the
// sweep never retires them. There is no separate allotment-expiry phase any more.
//
// Invoked by a daily Kubernetes CronJob through the internal
// `/api/internal/billing/run-credit-expiry` route (`CANOPY_BILLING_CRON_SECRET`
// auth). The API is a bounded, stateless worker returning an explicit
// `hasMore`; the CronJob sidecar shell loops POST → re-POST while `hasMore` to
// fully drain the backlog. One sweep:
//   1. USER wallets, then ORG pools;
//   2. each phase re-runs a paged owner enumeration until a page is short.
//
// Convergence (the crux). A lease-column sweep converges by stamping each
// candidate row so it leaves the due predicate. This ledger is
// append-only and — critically — `expireCredits` writes NO row when the aged
// rows are already fully consumed by USAGE (surviving magnitude 0). So "mark the
// expiry row" never advances for zero-surviving owners → the paging loop never
// reaches `hasMore:false`. Instead we keep a PERSISTED per-owner high-water
// cursor (`ai_credit_expiry_cursor`) advanced UNCONDITIONALLY on every visit —
// including no-op owners — decoupled from whether an EXPIRATION row was written.
// Every enumerated owner therefore leaves the predicate after one visit
// (success/no-op via an advanced `lastSweptOriginId`; errors via a `nextRetryAt`
// backoff lease), so the loop terminates in bounded iterations.
//
// No double-count even if a cursor write lags a committed expiry:
// `survivingCreditsForEntryIds` recomputes the FIFO consumed prefix live, so
// once an EXPIRATION debit lowered the balance those aged rows read as consumed
// → surviving 0 → no row. A crash between expiry-commit and cursor-upsert costs
// only a harmless re-visit that no-ops.
//
// Cursor advances by `id`; aging is by `created_at`. Autoincrement `id` is
// assigned at INSERT execution while `created_at` defaults to CURRENT_TIMESTAMP
// (transaction-start time), so two overlapping insert transactions can in
// principle invert id-order vs created_at-order. The consequence is bounded and
// user-favorable: only an inversion that straddles the exact 30-day cutoff at
// sweep time could advance the cursor past a not-yet-aged purchased row, letting
// that single row escape expiry (an under-expiry — never an over-charge or
// balance corruption). For the sub-second purchase/top-up inserts this ledger
// sees, that window is astronomically small.
//
// Accepted limitation: in the rare case where
// an older surviving NON-purchased row sits in front of an aged PURCHASE, the
// global FIFO debit physically retires that older row while the EXPIRATION row's
// `aiExpiredOriginalTransactionType` metadata still labels it "purchased." That
// field is analytics-only — the live bucket split is derived from the FIFO
// ledger walk, never from this metadata — so balances and splits stay correct.
//
// SERVER-ONLY: Prisma access. Moves no Stripe money (silent ledger expiry).
// ---------------------------------------------------------------------------

import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import { Prisma } from '../../../generated/client';

import { makeSafeEnqueueBillingEmail } from './billing-email-recipients';
import { expireCredits, survivingCreditsForEntryIds } from './ledger-service';
import { isUserOwner, ownerLock, type LedgerOwner } from './ledger-types';

const log = loggerFor('billing/credit-expiry-service');

// Best-effort billing-email enqueue shared across every billing service; a
// notification failure never fails the expiry sweep. See
// `makeSafeEnqueueBillingEmail`.
const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

export interface CreditExpirySweepOptions {
  /** Injectable clock for the cutoff and lease predicates (defaults to `new Date()`). */
  now?: Date;
  /** Wall-clock budget for the sweep loop; default 240 000 ms. */
  budgetMs?: number;
  /** Owner page size per enumeration query; default 25. */
  batchSize?: number;
  /** Report qualifying-owner counts only — expire nothing, write no cursor. */
  dryRun?: boolean;
}

export interface CreditExpirySweepSummary {
  /** Purchased lots inspected by the advance-warning phase. */
  warningLotsProcessed: number;
  /** Purchased lots still awaiting an advance-warning attempt. */
  warningLotsRemaining: number;
  /** Owners visited this sweep (expired + noop + skipped). */
  ownersProcessed: number;
  /** Owners that received an EXPIRATION row (surviving purchased credits > 0). */
  ownersExpired: number;
  /** Total credits expired across all owners this sweep. */
  creditsExpired: number;
  /** Owners visited whose aged rows were fully consumed → cursor advanced, no row. */
  noop: number;
  /** Owners whose visit threw → backoff lease set, cursor not advanced. */
  skipped: number;
  /** Owners still matching the due predicate when the sweep ended (excludes leased). */
  remaining: number;
  /** Whether the CronJob shell must POST again to drain the backlog. */
  hasMore: boolean;
  /** True when the sweep stopped on budget rather than draining the owners. */
  timedOut: boolean;
}

const DEFAULT_BUDGET_MS = 240_000;
const DEFAULT_BATCH_SIZE = 25;
const FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000;
/**
 * Consecutive-failure count at which an owner's stuck-visit is escalated to a
 * distinct, alertable log line. Fixed backoff with no dead-letter means a
 * permanently-failing owner is otherwise retried every daily run forever,
 * emitting only `credit_expiry.row_error`; this surfaces it for paging.
 */
const FAILURE_ALERT_THRESHOLD = 5;
const EXPIRY_WARNING_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const EXPIRY_WARNING_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
const EXPIRY_WARNING_TYPES = ['PURCHASE', 'AUTO_TOP_UP'] as const;

const PURCHASED_EXPIRATION_KIND = 'purchased_expiration';
const PURCHASED_EXPIRATION_REASON = 'purchased_credit_expiration';

/**
 * Metadata `kind` markers on historical plan-allotment `GRANT` rows. Those
 * balances never expire, so the sweep skips them even when an `expires_at` is
 * stored on the row.
 */
const ALLOTMENT_GRANT_KINDS: readonly string[] = [
  'monthly_allotment',
  'membership_allotment',
];

/** Whether a ledger row is a historical plan-allotment grant (never expires). */
function isAllotmentGrantRow(row: {
  transactionType: string;
  metadata: Prisma.JsonValue | null;
}): boolean {
  if (row.transactionType !== 'GRANT') return false;
  const metadata = row.metadata;
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata)
  ) {
    return false;
  }
  const kind = metadata.kind;
  return typeof kind === 'string' && ALLOTMENT_GRANT_KINDS.includes(kind);
}

type OwnerKind = 'user' | 'org';

interface OwnerPhase {
  kind: OwnerKind;
  /** Owner id column on both `ai_credit_ledger_entries` and `ai_credit_expiry_cursor`. */
  column: Prisma.Sql;
}

const PHASES: readonly OwnerPhase[] = [
  { kind: 'user', column: Prisma.raw('user_id') },
  { kind: 'org', column: Prisma.raw('organization_id') },
];

/** `{ userId }` / `{ organizationId }` — the cursor unique key AND ledger owner filter. */
function ownerKey(
  owner: LedgerOwner,
): { userId: number } | { organizationId: number } {
  return isUserOwner(owner)
    ? { userId: owner.userId }
    : { organizationId: owner.organizationId };
}

function ownerIdOf(owner: LedgerOwner): number {
  return isUserOwner(owner) ? owner.userId : owner.organizationId;
}

function ownerFromId(kind: OwnerKind, id: number): LedgerOwner {
  return kind === 'user' ? { userId: id } : { organizationId: id };
}

/**
 * Claim and publish one warning per native purchased lot in the three-day
 * look-ahead window. The timestamp is claimed inside the same transaction that
 * computes the lot's live FIFO-surviving amount. A competing sweep therefore
 * loses the conditional update and cannot publish a duplicate. The claim is
 * retained when the surviving amount is zero or publication is ambiguous: the
 * current worker has no deduplication, so retrying a possibly published event
 * would violate the producer-side send-once guarantee. A definite no-publish
 * outcome releases the claim so a later daily run can retry safely.
 */
interface ExpiryWarningSweepResult {
  processed: number;
  remaining: number;
  timedOut: boolean;
}

function expiryWarningWhere(now: Date): Prisma.AiCreditLedgerEntryWhereInput {
  const warningCutoff = new Date(now.getTime() + EXPIRY_WARNING_WINDOW_MS);
  return {
    transactionType: { in: [...EXPIRY_WARNING_TYPES] },
    expiresAt: { gt: now, lte: warningCutoff },
    expiryWarningEmailQueuedAt: null,
    OR: [
      { expiryWarningEmailRetryAt: null },
      { expiryWarningEmailRetryAt: { lte: now } },
    ],
  };
}

async function countExpiringCreditLots(now: Date): Promise<number> {
  return prisma.aiCreditLedgerEntry.count({ where: expiryWarningWhere(now) });
}

async function warnExpiringCreditLots(
  now: Date,
  take: number,
  overBudget: () => boolean,
): Promise<ExpiryWarningSweepResult> {
  const warningCutoff = new Date(now.getTime() + EXPIRY_WARNING_WINDOW_MS);
  if (overBudget()) {
    return {
      processed: 0,
      remaining: await countExpiringCreditLots(now),
      timedOut: true,
    };
  }
  const lots = await prisma.aiCreditLedgerEntry.findMany({
    where: expiryWarningWhere(now),
    select: {
      id: true,
      externalId: true,
      userId: true,
      organizationId: true,
      expiresAt: true,
    },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    take,
  });

  let processed = 0;
  let timedOut = false;
  for (const lot of lots) {
    if (overBudget()) {
      timedOut = true;
      break;
    }
    processed += 1;
    try {
      let owner: LedgerOwner;
      if (lot.userId !== null) {
        owner = { userId: lot.userId };
      } else if (lot.organizationId !== null) {
        owner = { organizationId: lot.organizationId };
      } else {
        throw new Error('Credit expiry warning lot has no owner');
      }
      const claimed = await prisma.$transaction(async (tx) => {
        // Match every ledger writer's lock order so the FIFO snapshot cannot race
        // a concurrent debit after we have decided what amount to display.
        const lock = ownerLock(owner);
        const ownerRows =
          lock.table === 'users'
            ? await tx.$queryRaw<{ id: number }[]>`
                SELECT id FROM users WHERE id = ${lock.id} FOR UPDATE`
            : await tx.$queryRaw<{ id: number }[]>`
                SELECT id FROM organizations WHERE id = ${lock.id} FOR UPDATE`;
        if (ownerRows.length === 0) {
          throw new Error('Credit expiry warning owner not found');
        }
        const claim = await tx.aiCreditLedgerEntry.updateMany({
          where: {
            id: lot.id,
            transactionType: { in: [...EXPIRY_WARNING_TYPES] },
            expiresAt: { gt: now, lte: warningCutoff },
            expiryWarningEmailQueuedAt: null,
          },
          data: {
            expiryWarningEmailQueuedAt: now,
            expiryWarningEmailRetryAt: null,
          },
        });
        if (claim.count !== 1) {
          return null;
        }
        return survivingCreditsForEntryIds(tx, owner, new Set([lot.id]));
      });

      if (claimed === null || claimed.lte(0) || lot.expiresAt === null) {
        continue;
      }

      const creditsRemaining = claimed.toNumber();
      const outcome = await safeEnqueueBillingEmail(
        owner,
        'credits-expiring-soon',
        {
          creditLotExternalId: lot.externalId,
          creditsRemaining,
          expiresAt: lot.expiresAt.toISOString(),
        },
      );
      if (outcome === 'not-enqueued') {
        await prisma.aiCreditLedgerEntry.updateMany({
          where: { id: lot.id, expiryWarningEmailQueuedAt: now },
          data: {
            expiryWarningEmailQueuedAt: null,
            expiryWarningEmailRetryAt: new Date(
              now.getTime() + EXPIRY_WARNING_RETRY_BACKOFF_MS,
            ),
          },
        });
        log.warn('credit.expiry_warning_not_queued', {
          ownerType: isUserOwner(owner) ? 'user' : 'org',
          ownerId: ownerIdOf(owner),
          creditLotExternalId: lot.externalId,
        });
        continue;
      }
      if (outcome === 'uncertain') {
        log.warn('credit.expiry_warning_delivery_uncertain', {
          ownerType: isUserOwner(owner) ? 'user' : 'org',
          ownerId: ownerIdOf(owner),
          creditLotExternalId: lot.externalId,
        });
        continue;
      }
      log.info('credit.expiry_warning_queued', {
        ownerType: isUserOwner(owner) ? 'user' : 'org',
        ownerId: ownerIdOf(owner),
        creditLotExternalId: lot.externalId,
        creditsRemaining,
        expiresAt: lot.expiresAt.toISOString(),
      });
    } catch (error) {
      log.error('credit.expiry_warning_row_error', {
        creditLotExternalId: lot.externalId,
        error,
      });
      try {
        await prisma.aiCreditLedgerEntry.updateMany({
          where: { id: lot.id, expiryWarningEmailQueuedAt: null },
          data: {
            expiryWarningEmailQueuedAt: null,
            expiryWarningEmailRetryAt: new Date(
              now.getTime() + EXPIRY_WARNING_RETRY_BACKOFF_MS,
            ),
          },
        });
      } catch (backoffError) {
        log.error('credit.expiry_warning_backoff_error', {
          creditLotExternalId: lot.externalId,
          error: backoffError,
        });
      }
    }
  }

  return {
    processed,
    remaining: await countExpiringCreditLots(now),
    timedOut,
  };
}

/**
 * The shared due predicate: rows with an explicit `expires_at` that has lapsed
 * (`<= now`) past the cursor, for an owner whose backoff lease (if any) has
 * lapsed. Used identically by owner enumeration and the remaining-owner count so
 * `hasMore` is exact. A null `expires_at` is excluded by the `<= now` comparison.
 * Plan-allotment grant rows never expire and are excluded (the SQL twin of
 * `isAllotmentGrantRow`; `COALESCE` keeps a row with no `kind` in the set).
 */
function duePredicate(column: Prisma.Sql, now: Date): Prisma.Sql {
  return Prisma.sql`
    FROM ai_credit_ledger_entries e
    LEFT JOIN ai_credit_expiry_cursor c ON c.${column} = e.${column}
    WHERE e.expires_at IS NOT NULL
      AND e.expires_at <= ${now}
      AND NOT (
        e.transaction_type = 'GRANT'
        AND COALESCE(e.metadata->>'kind', '') IN (${Prisma.join([...ALLOTMENT_GRANT_KINDS])})
      )
      AND e.${column} IS NOT NULL
      AND e.id > COALESCE(c.last_swept_origin_id, 0)
      AND (c.next_retry_at IS NULL OR c.next_retry_at <= ${now})
  `;
}

/** One page of owner ids (of `kind`) that still qualify, ordered ascending. */
async function enumerateOwners(
  phase: OwnerPhase,
  now: Date,
  take: number,
): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ ownerId: number }[]>(Prisma.sql`
    SELECT e.${phase.column} AS "ownerId"
    ${duePredicate(phase.column, now)}
    GROUP BY e.${phase.column}
    ORDER BY e.${phase.column} ASC
    LIMIT ${take}
  `);
  return rows.map((row) => row.ownerId);
}

/** Count of owners (of `kind`) still matching the due predicate. */
async function countOwners(phase: OwnerPhase, now: Date): Promise<number> {
  const rows = await prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT e.${phase.column})::bigint AS "count"
    ${duePredicate(phase.column, now)}
  `);
  return Number(rows[0]?.count ?? 0);
}

/** Total remaining qualifying owners across both phases. */
async function countRemaining(now: Date): Promise<number> {
  const counts = await Promise.all(
    PHASES.map((phase) => countOwners(phase, now)),
  );
  return counts.reduce((sum, count) => sum + count, 0);
}

interface SweepOwnerResult {
  outcome: 'expired' | 'noop';
  creditsExpired: number;
}

/**
 * Expire one owner's aged credits (any ledger row carrying an `expires_at` in the
 * past — purchases/auto-top-ups by default, plus any type given an explicit date
 * such as ECW-migrated grants) if any survive, and ALWAYS advance the cursor.
 * Throws on any DB error so the caller records the backoff lease and counts it
 * skipped — the cursor is left un-advanced so the owner is retried after the lease.
 */
async function sweepOwner(
  owner: LedgerOwner,
  kind: OwnerKind,
  now: Date,
): Promise<SweepOwnerResult> {
  const cursor = await prisma.aiCreditExpiryCursor.findUnique({
    where: ownerKey(owner),
    select: { lastSweptOriginId: true },
  });
  const lastSwept = cursor?.lastSweptOriginId ?? 0;

  const candidateRows = await prisma.aiCreditLedgerEntry.findMany({
    where: {
      ...ownerKey(owner),
      expiresAt: { lte: now },
      id: { gt: lastSwept },
    },
    select: { id: true, transactionType: true, metadata: true },
  });
  // Plan-allotment grants never expire. Filtered here, not in the query, so a
  // row with no metadata `kind` can never be dropped by SQL NULL semantics.
  const agedRows = candidateRows.filter((row) => !isAllotmentGrantRow(row));

  if (agedRows.length === 0) {
    // Raced away (cursor advanced concurrently), or only allotment rows aged.
    // Stamp the visit and move the cursor past every inspected row; never
    // regress the high-water cursor.
    const inspectedMax = candidateRows.reduce(
      (max, row) => (row.id > max ? row.id : max),
      lastSwept,
    );
    await advanceCursor(owner, inspectedMax, now);
    return { outcome: 'noop', creditsExpired: 0 };
  }

  const entryIds = new Set(agedRows.map((row) => row.id));
  let maxOriginId = lastSwept;
  // Record the ACTUAL originating type(s) of the aged rows for the EXPIRATION
  // row's analytics metadata: the single type when homogeneous, else 'MIXED'.
  // (Analytics-only — balances/bucket splits derive from the live FIFO walk,
  // never from this field.)
  let originType: string | null = null;
  for (const row of agedRows) {
    if (row.id > maxOriginId) {
      maxOriginId = row.id;
    }
    if (originType === null) {
      originType = row.transactionType;
    } else if (originType !== row.transactionType) {
      originType = 'MIXED';
    }
  }
  const aiExpiredOriginalTransactionType = originType ?? 'PURCHASE';

  const result = await expireCredits({
    owner,
    transactionType: 'EXPIRATION',
    reason: PURCHASED_EXPIRATION_REASON,
    metadata: {
      kind: PURCHASED_EXPIRATION_KIND,
      aiExpiredOriginalTransactionType,
      expiredAsOf: now.toISOString(),
      sweptOriginIdMax: maxOriginId,
    },
    resolveMagnitude: async ({ tx, balance }) =>
      survivingCreditsForEntryIds(tx, owner, entryIds, balance),
  });

  await advanceCursor(owner, maxOriginId, now);

  if (result) {
    const creditsExpired = Math.abs(result.amountCredits);
    log.info('credit.expired', {
      ownerType: kind,
      ownerId: ownerIdOf(owner),
      creditsExpired,
      sweptOriginIdMax: maxOriginId,
    });
    // Per-owner aggregate notice: no per-row amounts/dates are available here, so
    // the payload carries the total expired plus the sweep cutoff only.
    await safeEnqueueBillingEmail(owner, 'credits-expired', {
      creditsExpired,
      expiryCutoff: now.toISOString(),
    });
    return { outcome: 'expired', creditsExpired };
  }

  log.debug('credit_expiry.noop', {
    ownerType: kind,
    ownerId: ownerIdOf(owner),
    sweptOriginIdMax: maxOriginId,
  });
  return { outcome: 'noop', creditsExpired: 0 };
}

/** Advance the owner's high-water cursor and clear any backoff lease. */
async function advanceCursor(
  owner: LedgerOwner,
  lastSweptOriginId: number,
  now: Date,
): Promise<void> {
  await prisma.aiCreditExpiryCursor.upsert({
    where: ownerKey(owner),
    create: {
      ...ownerKey(owner),
      lastSweptOriginId,
      nextRetryAt: null,
      failureCount: 0,
      lastSweptAt: now,
    },
    update: {
      lastSweptOriginId,
      nextRetryAt: null,
      failureCount: 0,
      lastSweptAt: now,
    },
  });
}

/**
 * Record a per-owner failure lease WITHOUT advancing the cursor, so the owner is
 * excluded from the due predicate until `nextRetryAt` lapses and is retried
 * then. Fixed backoff.
 */
async function markOwnerFailed(owner: LedgerOwner, now: Date): Promise<void> {
  const retryAt = new Date(now.getTime() + FAILURE_BACKOFF_MS);
  const cursor = await prisma.aiCreditExpiryCursor.upsert({
    where: ownerKey(owner),
    create: {
      ...ownerKey(owner),
      nextRetryAt: retryAt,
      failureCount: 1,
    },
    update: {
      nextRetryAt: retryAt,
      failureCount: { increment: 1 },
    },
    select: { failureCount: true },
  });
  if (cursor.failureCount >= FAILURE_ALERT_THRESHOLD) {
    // Owner has failed every visit for many consecutive sweeps. Surface it as a
    // distinct, alertable line so ops can investigate a persistently stuck owner
    // instead of letting it accrue `row_error` noise indefinitely.
    log.error('credit_expiry.owner_persistently_failing', {
      ...ownerKey(owner),
      failureCount: cursor.failureCount,
    });
  }
}

/**
 * Run one credit-expiry sweep. See the module header for the convergence model.
 * `hasMore` is the CronJob shell's drain signal: true while owners remain or the
 * sweep timed out mid-drain.
 */
export async function runCreditExpirySweep(
  options?: CreditExpirySweepOptions,
): Promise<CreditExpirySweepSummary> {
  const now = options?.now ?? new Date();
  const budgetMs = options?.budgetMs ?? DEFAULT_BUDGET_MS;
  const batchSize = options?.batchSize ?? DEFAULT_BATCH_SIZE;
  const startMs = Date.now();

  const summary: CreditExpirySweepSummary = {
    warningLotsProcessed: 0,
    warningLotsRemaining: 0,
    ownersProcessed: 0,
    ownersExpired: 0,
    creditsExpired: 0,
    noop: 0,
    skipped: 0,
    remaining: 0,
    hasMore: false,
    timedOut: false,
  };

  log.info('credit expiry sweep started', {
    batchSize,
    budgetMs,
    dryRun: options?.dryRun === true,
    expiredAsOf: now.toISOString(),
  });

  if (options?.dryRun) {
    summary.warningLotsRemaining = await countExpiringCreditLots(now);
    summary.remaining = await countRemaining(now);
    summary.hasMore = summary.warningLotsRemaining > 0 || summary.remaining > 0;
    log.info('credit expiry sweep complete', { ...summary, dryRun: true });
    return summary;
  }

  const overBudget = (): boolean => Date.now() - startMs > budgetMs;
  const warningSweep = await warnExpiringCreditLots(now, batchSize, overBudget);
  summary.warningLotsProcessed = warningSweep.processed;
  summary.warningLotsRemaining = warningSweep.remaining;
  summary.timedOut = warningSweep.timedOut;

  sweep: for (const phase of PHASES) {
    // Per-phase progress guard: normal success/failure both remove an owner
    // from the due predicate, so an owner is never re-enumerated. If a page
    // returns only already-visited owners, cursor writes are failing — break
    // rather than spin.
    const visited = new Set<number>();
    for (;;) {
      if (overBudget()) {
        summary.timedOut = true;
        break sweep;
      }
      const owners = await enumerateOwners(phase, now, batchSize);
      if (owners.length === 0) {
        break;
      }
      if (owners.every((id) => visited.has(id))) {
        log.error('credit_expiry.no_progress', {
          ownerType: phase.kind,
          pageSize: owners.length,
        });
        break;
      }
      for (const id of owners) {
        if (overBudget()) {
          summary.timedOut = true;
          break sweep;
        }
        if (visited.has(id)) {
          continue;
        }
        visited.add(id);
        const owner = ownerFromId(phase.kind, id);
        summary.ownersProcessed += 1;
        try {
          const result = await sweepOwner(owner, phase.kind, now);
          if (result.outcome === 'expired') {
            summary.ownersExpired += 1;
            summary.creditsExpired += result.creditsExpired;
          } else {
            summary.noop += 1;
          }
        } catch (error) {
          summary.skipped += 1;
          log.error('credit_expiry.row_error', {
            ownerType: phase.kind,
            ownerId: id,
            error,
          });
          try {
            await markOwnerFailed(owner, now);
          } catch (leaseError) {
            // Best-effort lease; the per-phase progress guard still guarantees
            // termination if this also fails.
            log.error('credit_expiry.lease_error', {
              ownerType: phase.kind,
              ownerId: id,
              error: leaseError,
            });
          }
        }
      }
      if (owners.length < batchSize) {
        break;
      }
    }
  }

  summary.remaining = await countRemaining(now);

  summary.hasMore =
    summary.warningLotsRemaining > 0 ||
    summary.remaining > 0 ||
    summary.timedOut;
  log.info('credit expiry sweep complete', { ...summary });
  return summary;
}
