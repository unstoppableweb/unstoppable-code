import type { LedgerOwner } from '@/lib/billing/ledger-types';
import type { WebLogger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';

const RETRY_BASE_MS = 10 * 60_000;
const RETRY_MAX_MS = 24 * 60 * 60_000;
const CLAIM_MS = 5 * 60_000;
const MAX_ATTEMPTS = 10;
const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60_000;
const ERROR_MAX_LENGTH = 1024;
const DEFAULT_SWEEP_LIMIT = 50;
const COST_SCALE = 8;

export interface MemoryCloudChargeDebit {
  readonly owner: LedgerOwner;
  readonly actorUserId: number | null;
  readonly costUsd: number;
  readonly usageRequestId: string;
}

export type MemoryCloudChargePort = (
  debit: MemoryCloudChargeDebit,
) => Promise<void>;

export interface MemoryCloudChargeInput extends MemoryCloudChargeDebit {
  readonly modelId: string;
  readonly leaseId: string;
  readonly leaseEpoch: number;
}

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
