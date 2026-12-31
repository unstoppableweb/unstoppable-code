import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import { Prisma } from '../../../generated/client';

import { makeSafeEnqueueBillingEmail } from './billing-email-recipients';
import { expireCredits, survivingCreditsForEntryIds } from './ledger-service';
import { isUserOwner, ownerLock, type LedgerOwner } from './ledger-types';

const log = loggerFor('billing/credit-expiry-service');

const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

export interface CreditExpirySweepOptions {
  now?: Date;
  budgetMs?: number;
  batchSize?: number;
  dryRun?: boolean;
}

export interface CreditExpirySweepSummary {
  warningLotsProcessed: number;
  warningLotsRemaining: number;
  ownersProcessed: number;
  ownersExpired: number;
  creditsExpired: number;
  noop: number;
  skipped: number;
  remaining: number;
  hasMore: boolean;
  timedOut: boolean;
}

const DEFAULT_BUDGET_MS = 240_000;
const DEFAULT_BATCH_SIZE = 25;
const FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000;
const FAILURE_ALERT_THRESHOLD = 5;
const EXPIRY_WARNING_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const EXPIRY_WARNING_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;
const EXPIRY_WARNING_TYPES = ['PURCHASE', 'AUTO_TOP_UP'] as const;

const PURCHASED_EXPIRATION_KIND = 'purchased_expiration';
const PURCHASED_EXPIRATION_REASON = 'purchased_credit_expiration';

const ALLOTMENT_GRANT_KINDS: readonly string[] = [
  'monthly_allotment',
  'membership_allotment',
];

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
  column: Prisma.Sql;
}

const PHASES: readonly OwnerPhase[] = [
  { kind: 'user', column: Prisma.raw('user_id') },
  { kind: 'org', column: Prisma.raw('organization_id') },
];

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

async function countOwners(phase: OwnerPhase, now: Date): Promise<number> {
  const rows = await prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT e.${phase.column})::bigint AS "count"
    ${duePredicate(phase.column, now)}
  `);
  return Number(rows[0]?.count ?? 0);
}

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
  const agedRows = candidateRows.filter((row) => !isAllotmentGrantRow(row));

  if (agedRows.length === 0) {
    const inspectedMax = candidateRows.reduce(
      (max, row) => (row.id > max ? row.id : max),
      lastSwept,
    );
    await advanceCursor(owner, inspectedMax, now);
    return { outcome: 'noop', creditsExpired: 0 };
  }

  const entryIds = new Set(agedRows.map((row) => row.id));
  let maxOriginId = lastSwept;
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
    log.error('credit_expiry.owner_persistently_failing', {
      ...ownerKey(owner),
      failureCount: cursor.failureCount,
    });
  }
}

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
