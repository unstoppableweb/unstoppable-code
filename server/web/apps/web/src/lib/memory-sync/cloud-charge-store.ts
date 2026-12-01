import type { LedgerOwner } from '@/lib/billing/ledger-types';
import type { WebLogger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';

/*
 * Cloud consolidation charges (CAN-5187, contract section 18.1). A run's
 * model cost is a durable obligation before it is a ledger debit: the run
 * records it in its commit transaction, or before it releases its lease when
 * nothing commits, then debits the ledger with the obligation's usage request
 * ID, on which the ledger's debit is idempotent, and marks it settled only
 * once that debit lands. A rejected debit waits and is retried by the
 * consolidation pass, 10 minutes doubling up to a day, and is dead-lettered
 * after ten attempts. Each attempt is claimed by comparing and setting the
 * attempt count, so concurrent workers never both take one, and a debit that
 * landed but was never marked settled (its worker died) replays to the same
 * ledger row: the retry charges nothing more. Settled charges are kept 30
 * days, then removed by the pass. A run mints its usage request ID once, so
 * no two runs share one; recording a charge again under an ID already held
 * must name the same lease grant and cost (the same run's commit and its
 * record before release), and anything else is refused as a conflict rather
 * than dropped.
 */

const RETRY_BASE_MS = 10 * 60_000;
const RETRY_MAX_MS = 24 * 60 * 60_000;
/** How long a claimed attempt holds its charge before another may retry it. */
const CLAIM_MS = 5 * 60_000;
const MAX_ATTEMPTS = 10;
const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60_000;
const ERROR_MAX_LENGTH = 1024;
const DEFAULT_SWEEP_LIMIT = 50;
/** `cost_usd` is DECIMAL(18, 8). */
const COST_SCALE = 8;

/** One ledger debit for a Cloud consolidation run's model cost. */
export interface MemoryCloudChargeDebit {
  readonly owner: LedgerOwner;
  /** The person an organization's debit is attributed to. */
  readonly actorUserId: number | null;
  readonly costUsd: number;
  /** The ledger's idempotency key: `memory-sync:<run UUID>`. */
  readonly usageRequestId: string;
}

export type MemoryCloudChargePort = (
  debit: MemoryCloudChargeDebit,
) => Promise<void>;

export interface MemoryCloudChargeInput extends MemoryCloudChargeDebit {
  readonly modelId: string;
  /** The lease grant the run held. */
  readonly leaseId: string;
  readonly leaseEpoch: number;
}

/**
 * A charge recorded under a usage request ID that holds another run's
 * charge: a different lease grant, cost, payer or model.
 */
export class MemoryCloudChargeConflictError extends Error {
  constructor(readonly usageRequestId: string) {
    super(
      'Another Cloud consolidation run already recorded a charge under this usage request ID',
    );
    this.name = 'MemoryCloudChargeConflictError';
  }
}

type ChargeLogger = Pick<WebLogger, 'info' | 'warn'>;

export type MemoryCloudChargeOutcome =
  | 'settled'
  | 'retrying'
  | 'dead_lettered'
  | 'skipped';

const CHARGE_SELECT = {
  id: true,
  usageRequestId: true,
  ownerUserId: true,
  ownerOrganizationId: true,
  actorUserId: true,
  costUsd: true,
  attempts: true,
} satisfies Prisma.MemoryCloudChargeSelect;

type ChargeRow = Prisma.MemoryCloudChargeGetPayload<{
  select: typeof CHARGE_SELECT;
}>;

function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    ERROR_MAX_LENGTH,
  );
}

/** The columns that identify a run's charge. */
function chargeIdentity(charge: MemoryCloudChargeInput): {
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly ownerUserId: number | null;
  readonly ownerOrganizationId: number | null;
  readonly actorUserId: number | null;
  readonly costUsd: Prisma.Decimal;
  readonly modelId: string;
} {
  const organizationOwned = 'organizationId' in charge.owner;
  return {
    leaseId: charge.leaseId.toLowerCase(),
    leaseEpoch: charge.leaseEpoch,
    ownerUserId: 'userId' in charge.owner ? charge.owner.userId : null,
    ownerOrganizationId:
      'organizationId' in charge.owner ? charge.owner.organizationId : null,
    actorUserId: organizationOwned ? charge.actorUserId : null,
    costUsd: new Prisma.Decimal(charge.costUsd).toDecimalPlaces(
      COST_SCALE,
      Prisma.Decimal.ROUND_HALF_UP,
    ),
    modelId: charge.modelId,
  };
}

/**
 * Records what a run owes, once. The same run recording it again (its
 * commit, then its record before release) changes nothing; a charge already
 * held under the usage request ID that names another lease grant, cost,
 * payer or model is another run's, and throws
 * `MemoryCloudChargeConflictError` instead of being dropped.
 */
export async function recordMemoryCloudCharge(
  client: Prisma.TransactionClient,
  memoryScopeId: number | null,
  charge: MemoryCloudChargeInput,
  now: Date,
): Promise<void> {
  const identity = chargeIdentity(charge);
  const inserted = await client.memoryCloudCharge.createMany({
    data: [
      {
        usageRequestId: charge.usageRequestId,
        memoryScopeId,
        ...identity,
        nextAttemptAt: now,
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count === 1) return;
  const stored = await client.memoryCloudCharge.findUnique({
    where: { usageRequestId: charge.usageRequestId },
    select: {
      leaseId: true,
      leaseEpoch: true,
      ownerUserId: true,
      ownerOrganizationId: true,
      actorUserId: true,
      costUsd: true,
      modelId: true,
    },
  });
  if (
    stored === null ||
    stored.leaseId.toLowerCase() !== identity.leaseId ||
    stored.leaseEpoch !== identity.leaseEpoch ||
    stored.ownerUserId !== identity.ownerUserId ||
    stored.ownerOrganizationId !== identity.ownerOrganizationId ||
    stored.actorUserId !== identity.actorUserId ||
    !stored.costUsd.equals(identity.costUsd) ||
    stored.modelId !== identity.modelId
  ) {
    throw new MemoryCloudChargeConflictError(charge.usageRequestId);
  }
}

function debitOf(row: ChargeRow): MemoryCloudChargeDebit | null {
  const owner: LedgerOwner | null =
    row.ownerUserId !== null
      ? { userId: row.ownerUserId }
      : row.ownerOrganizationId !== null
        ? { organizationId: row.ownerOrganizationId }
        : null;
  if (owner === null) return null;
  return {
    owner,
    actorUserId: row.actorUserId,
    costUsd: row.costUsd.toNumber(),
    usageRequestId: row.usageRequestId,
  };
}

/**
 * Takes one attempt at a charge: claims it, debits the ledger and marks it
 * settled, or schedules the next attempt, or dead-letters it after the last.
 * `due` claims only a charge whose retry wait has ended; the run that just
 * recorded its charge attempts it at once.
 */
async function attemptCharge(
  row: ChargeRow,
  charge: MemoryCloudChargePort,
  now: Date,
  due: boolean,
  log: ChargeLogger,
): Promise<MemoryCloudChargeOutcome> {
  const attempts = row.attempts + 1;
  const claimed = await prisma.memoryCloudCharge.updateMany({
    where: {
      id: row.id,
      attempts: row.attempts,
      settledAt: null,
      deadLetteredAt: null,
      ...(due ? { nextAttemptAt: { lte: now } } : {}),
    },
    data: { attempts, nextAttemptAt: new Date(now.getTime() + CLAIM_MS) },
  });
  if (claimed.count !== 1) return 'skipped';
  const debit = debitOf(row);
  try {
    if (debit === null) throw new Error('The charge names no payer');
    await charge(debit);
  } catch (error) {
    const lastError = errorMessage(error);
    if (attempts >= MAX_ATTEMPTS) {
      await prisma.memoryCloudCharge.updateMany({
        where: { id: row.id, attempts, settledAt: null },
        data: { deadLetteredAt: now, lastError },
      });
      log.warn('memory_sync.consolidation.charge_dead_lettered', {
        attempts,
        costUsd: debit?.costUsd ?? null,
        error: lastError,
      });
      return 'dead_lettered';
    }
    await prisma.memoryCloudCharge.updateMany({
      where: { id: row.id, attempts, settledAt: null },
      data: {
        nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempts)),
        lastError,
      },
    });
    log.warn('memory_sync.consolidation.charge_failed', {
      attempts,
      error: lastError,
    });
    return 'retrying';
  }
  await prisma.memoryCloudCharge.updateMany({
    where: { id: row.id, settledAt: null },
    data: { settledAt: now, lastError: null },
  });
  return 'settled';
}

/** Attempts the charge a run just recorded, whatever its retry wait. */
export async function settleMemoryCloudCharge(
  usageRequestId: string,
  charge: MemoryCloudChargePort,
  now: Date,
  log: ChargeLogger,
): Promise<MemoryCloudChargeOutcome> {
  const row = await prisma.memoryCloudCharge.findFirst({
    where: { usageRequestId, settledAt: null, deadLetteredAt: null },
    select: CHARGE_SELECT,
  });
  if (row === null) return 'skipped';
  return attemptCharge(row, charge, now, false, log);
}

export interface MemoryCloudChargeSweep {
  readonly settled: number;
  readonly retrying: number;
  readonly deadLettered: number;
}

/**
 * Retries up to `limit` unsettled charges whose wait has ended, oldest due
 * first, and removes charges settled more than 30 days ago.
 */
export async function settleDueMemoryCloudCharges(input: {
  readonly charge: MemoryCloudChargePort;
  readonly now: Date;
  readonly log: ChargeLogger;
  readonly signal?: AbortSignal;
  readonly limit?: number;
}): Promise<MemoryCloudChargeSweep> {
  const rows = await prisma.memoryCloudCharge.findMany({
    where: {
      settledAt: null,
      deadLetteredAt: null,
      nextAttemptAt: { lte: input.now },
    },
    orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    take: input.limit ?? DEFAULT_SWEEP_LIMIT,
    select: CHARGE_SELECT,
  });
  const counts = { settled: 0, retrying: 0, deadLettered: 0 };
  for (const row of rows) {
    if (input.signal?.aborted) break;
    const outcome = await attemptCharge(
      row,
      input.charge,
      input.now,
      true,
      input.log,
    );
    if (outcome === 'settled') counts.settled += 1;
    else if (outcome === 'retrying') counts.retrying += 1;
    else if (outcome === 'dead_lettered') counts.deadLettered += 1;
  }
  await prisma.memoryCloudCharge.deleteMany({
    where: {
      settledAt: { lt: new Date(input.now.getTime() - SETTLED_RETENTION_MS) },
    },
  });
  return counts;
}
