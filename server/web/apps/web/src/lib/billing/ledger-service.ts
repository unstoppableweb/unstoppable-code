import { requireNonPersonalOrganization } from '@/lib/teams/personal-organization';

import { prisma } from '@/lib/prisma';
import {
  isUniqueConstraintError,
  SERIALIZABLE,
  withSerializationRetry,
} from '@/lib/prisma-serializable';
import { Prisma } from '../../../generated/client';
import type { AiCreditTransactionType } from '../../../generated/client';
import { AI_CREDIT_USD_PER_CREDIT, AI_CREDIT_VALIDITY_DAYS } from './catalog';
import { LedgerServiceError } from './ledger-errors';
import {
  computeConsumptionSplit,
  isUserOwner,
  ownerLock,
  ownerWhere,
  totalPositiveCredits,
  type ConsumptionResult,
  type ConsumptionSplit,
  type FifoLedgerRow,
  type FrontierPosition,
  type LedgerBalance,
  type LedgerEntryResult,
  type LedgerOwner,
} from './ledger-types';
import { LEDGER_CREDIT_SCALE } from './credit-sale-math';

const LEDGER_METADATA_SCHEMA_VERSION = 1;

const DAY_MS = 24 * 60 * 60 * 1000;

const ZERO = new Prisma.Decimal(0);

function parseCreditAmount(
  amountCredits: Prisma.Decimal | number | string,
): Prisma.Decimal {
  let parsed: Prisma.Decimal;
  try {
    parsed = new Prisma.Decimal(amountCredits);
  } catch {
    throw new LedgerServiceError(400, 'amountCredits must be a numeric value');
  }
  if (!parsed.isFinite()) {
    throw new LedgerServiceError(400, 'amountCredits must be a finite number');
  }
  return parsed.toDecimalPlaces(LEDGER_CREDIT_SCALE);
}

const LEDGER_RESULT_SELECT = {
  externalId: true,
  transactionType: true,
  amountCredits: true,
  balanceAfterCredits: true,
  reason: true,
  createdAt: true,
} satisfies Prisma.AiCreditLedgerEntrySelect;

const LEDGER_CREATE_SELECT = {
  ...LEDGER_RESULT_SELECT,
  id: true,
} satisfies Prisma.AiCreditLedgerEntrySelect;

const LEDGER_IDEMPOTENCY_SELECT = {
  ...LEDGER_RESULT_SELECT,
  userId: true,
  organizationId: true,
} satisfies Prisma.AiCreditLedgerEntrySelect;

interface LedgerRow {
  externalId: string;
  transactionType: AiCreditTransactionType;
  amountCredits: Prisma.Decimal;
  balanceAfterCredits: Prisma.Decimal;
  reason: string;
  createdAt: Date;
}

interface SumRow {
  sum: Prisma.Decimal | string | null;
}

type IdempotencyColumn =
  | 'stripePaymentIntentId'
  | 'usageRequestId'
  | 'idempotencyKey';

interface IdempotencyKey {
  column: IdempotencyColumn;
  value: string;
}

interface IdempotencyMatch {
  row: LedgerRow;
  userId: number | null;
  organizationId: number | null;
}

function toPrismaJsonValue(value: unknown): Prisma.InputJsonValue {
  const parsed: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return parsed;
}

function toEntryResult(row: LedgerRow, idempotent: boolean): LedgerEntryResult {
  return {
    externalId: row.externalId,
    transactionType: row.transactionType,
    amountCredits: row.amountCredits.toNumber(),
    balanceAfterCredits: row.balanceAfterCredits.toNumber(),
    reason: row.reason,
    createdAt: row.createdAt,
    idempotent,
  };
}

async function sumBalance(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
): Promise<Prisma.Decimal> {
  const rows = isUserOwner(owner)
    ? await client.$queryRaw<SumRow[]>`
        SELECT SUM(amount_credits) AS sum
        FROM ai_credit_ledger_entries
        WHERE user_id = ${owner.userId}`
    : await client.$queryRaw<SumRow[]>`
        SELECT SUM(amount_credits) AS sum
        FROM ai_credit_ledger_entries
        WHERE organization_id = ${owner.organizationId}`;
  return new Prisma.Decimal(rows[0]?.sum ?? 0);
}

async function loadPositiveRows(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
  fromEntryId?: number,
): Promise<FifoLedgerRow[]> {
  const rows = await client.aiCreditLedgerEntry.findMany({
    where: {
      ...ownerWhere(owner),
      amountCredits: { gt: 0 },
      ...(fromEntryId !== undefined ? { id: { gte: fromEntryId } } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, amountCredits: true, transactionType: true },
  });
  if (!isUserOwner(owner) || !rows.length) return rows;
  const reclaimed = await client.$queryRaw<
    Array<{ entryId: number; reclaimed: Prisma.Decimal }>
  >`
    SELECT (allocation->>'entryId')::integer AS "entryId",
      SUM((allocation->>'credits')::numeric) AS reclaimed
    FROM ai_credit_ledger_entries,
      LATERAL jsonb_array_elements(metadata->'dripReclaims') AS allocation
    WHERE user_id = ${owner.userId} AND transaction_type = 'GRANT'
      AND amount_credits < 0 AND idempotency_key LIKE 'abuse:%'
    GROUP BY (allocation->>'entryId')::integer`;
  const allocations = new Map(
    reclaimed.map((row) => [row.entryId, row.reclaimed]),
  );
  return rows.map((row) => {
    const amount = row.amountCredits.minus(allocations.get(row.id) ?? ZERO);
    if (
      amount.lt(0) ||
      (allocations.has(row.id) && row.transactionType !== 'DAILY_DRIP')
    ) {
      throw new LedgerServiceError(500, 'Invalid drip reclamation allocation');
    }
    return { ...row, amountCredits: amount };
  });
}

async function readFrontier(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
): Promise<FrontierPosition | null> {
  const latest = await client.aiCreditLedgerEntry.findFirst({
    where: ownerWhere(owner),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { frontierEntryId: true, frontierConsumedCredits: true },
  });
  if (!latest) {
    return null;
  }
  return {
    entryId: latest.frontierEntryId,
    consumed: latest.frontierConsumedCredits ?? ZERO,
  };
}

interface FifoWindow {
  windowRows: FifoLedgerRow[];
  startConsumed: Prisma.Decimal;
}

async function resolveFifoWindow(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
  balance: Prisma.Decimal,
  frontier: FrontierPosition | null,
): Promise<FifoWindow> {
  if (frontier?.entryId != null) {
    const windowRows = await loadPositiveRows(client, owner, frontier.entryId);
    const tailUnspent = totalPositiveCredits(windowRows).minus(
      frontier.consumed,
    );
    if (tailUnspent.equals(balance)) {
      return { windowRows, startConsumed: frontier.consumed };
    }
  } else if (frontier != null && !balance.gt(0)) {
    return { windowRows: [], startConsumed: ZERO };
  }
  const windowRows = await loadPositiveRows(client, owner);
  const consumedPrefix = totalPositiveCredits(windowRows).minus(balance);
  return {
    windowRows,
    startConsumed: consumedPrefix.gt(0) ? consumedPrefix : ZERO,
  };
}

function toIdempotencyMatch(
  row:
    | (LedgerRow & { userId: number | null; organizationId: number | null })
    | null,
): IdempotencyMatch | null {
  if (!row) {
    return null;
  }
  const { userId, organizationId, ...result } = row;
  return { row: result, userId, organizationId };
}

async function findByIdempotencyKey(
  client: Prisma.TransactionClient,
  key: IdempotencyKey,
): Promise<IdempotencyMatch | null> {
  if (key.column === 'stripePaymentIntentId') {
    return toIdempotencyMatch(
      await client.aiCreditLedgerEntry.findUnique({
        where: { stripePaymentIntentId: key.value },
        select: LEDGER_IDEMPOTENCY_SELECT,
      }),
    );
  }
  if (key.column === 'idempotencyKey') {
    return toIdempotencyMatch(
      await client.aiCreditLedgerEntry.findUnique({
        where: { idempotencyKey: key.value },
        select: LEDGER_IDEMPOTENCY_SELECT,
      }),
    );
  }
  return toIdempotencyMatch(
    await client.aiCreditLedgerEntry.findUnique({
      where: { usageRequestId: key.value },
      select: LEDGER_IDEMPOTENCY_SELECT,
    }),
  );
}

function resolveIdempotentRow(
  owner: LedgerOwner,
  key: IdempotencyKey,
  match: IdempotencyMatch,
): LedgerRow {
  if (key.column === 'idempotencyKey') {
    const ownerMatches = isUserOwner(owner)
      ? match.userId === owner.userId
      : match.organizationId === owner.organizationId;
    if (!ownerMatches) {
      throw new LedgerServiceError(
        409,
        'Idempotency-Key already used for a different account',
      );
    }
  }
  return match.row;
}

interface WriteComputation {
  frontierEntryId: number | null;
  frontierConsumed: Prisma.Decimal;
  frontierSelf: boolean;
  serviceMetadata: Record<string, unknown>;
}

interface WriteComputeContext {
  tx: Prisma.TransactionClient;
  owner: LedgerOwner;
  balance: Prisma.Decimal;
  newBalance: Prisma.Decimal;
  frontier: FrontierPosition | null;
}

interface ResolveMagnitudeContext {
  tx: Prisma.TransactionClient;
  owner: LedgerOwner;
  balance: Prisma.Decimal;
  frontier: FrontierPosition | null;
}

interface ExecuteWriteOptions {
  owner: LedgerOwner;
  actorUserId?: number;
  magnitude?: Prisma.Decimal;
  resolveMagnitude?: (ctx: ResolveMagnitudeContext) => Promise<Prisma.Decimal>;
  sign: 1 | -1;
  transactionType: AiCreditTransactionType;
  reason: string;
  callerMetadata?: Record<string, unknown>;
  idempotency?: IdempotencyKey;
  expiresAt?: Date;
  compute: (ctx: WriteComputeContext) => Promise<WriteComputation>;
}

function withLedgerWriteRetry<T>(operation: () => Promise<T>): Promise<T> {
  return withSerializationRetry(operation);
}

async function executeWrite(
  options: ExecuteWriteOptions,
): Promise<LedgerEntryResult | null> {
  const {
    owner,
    actorUserId,
    magnitude,
    resolveMagnitude,
    sign,
    transactionType,
    reason,
    callerMetadata,
    idempotency,
    expiresAt,
    compute,
  } = options;

  if (!isUserOwner(owner))
    await requireNonPersonalOrganization(owner.organizationId);
  if (magnitude !== undefined && magnitude.lte(0)) {
    throw new LedgerServiceError(
      400,
      'amountCredits must be a positive magnitude',
    );
  }

  const where = ownerWhere(owner);

  try {
    return await withLedgerWriteRetry(() =>
      prisma.$transaction(
        async (tx) => {
          if (idempotency) {
            const existing = await findByIdempotencyKey(tx, idempotency);
            if (existing) {
              return toEntryResult(
                resolveIdempotentRow(owner, idempotency, existing),
                true,
              );
            }
          }

          const lock = ownerLock(owner);
          const lockRows =
            lock.table === 'users'
              ? await tx.$queryRaw<{ id: number }[]>`
            SELECT id FROM users WHERE id = ${lock.id} FOR UPDATE`
              : await tx.$queryRaw<{ id: number }[]>`
            SELECT id FROM organizations WHERE id = ${lock.id} FOR UPDATE`;
          if (lockRows.length === 0) {
            throw new LedgerServiceError(404, 'Owner not found');
          }

          const balance = await sumBalance(tx, owner);
          const frontier = await readFrontier(tx, owner);

          let effectiveMagnitude: Prisma.Decimal;
          if (resolveMagnitude) {
            effectiveMagnitude = await resolveMagnitude({
              tx,
              owner,
              balance,
              frontier,
            });
            if (effectiveMagnitude.lte(0)) {
              return null;
            }
          } else if (magnitude !== undefined) {
            effectiveMagnitude = magnitude;
          } else {
            throw new LedgerServiceError(
              400,
              'executeWrite requires a magnitude or resolveMagnitude',
            );
          }

          const signed =
            sign === 1 ? effectiveMagnitude : effectiveMagnitude.negated();
          const newBalance = balance.plus(signed);

          const computed = await compute({
            tx,
            owner,
            balance,
            newBalance,
            frontier,
          });

          const mergedMetadata: Record<string, unknown> = {
            ...(callerMetadata ?? {}),
            ...computed.serviceMetadata,
          };

          delete mergedMetadata.dripReclaims;

          const created = await tx.aiCreditLedgerEntry.create({
            data: {
              userId: where.userId,
              organizationId: where.organizationId,
              actorUserId,
              amountCredits: signed,
              balanceAfterCredits: newBalance,
              transactionType,
              reason,
              stripePaymentIntentId:
                idempotency?.column === 'stripePaymentIntentId'
                  ? idempotency.value
                  : undefined,
              usageRequestId:
                idempotency?.column === 'usageRequestId'
                  ? idempotency.value
                  : undefined,
              idempotencyKey:
                idempotency?.column === 'idempotencyKey'
                  ? idempotency.value
                  : undefined,
              metadata: toPrismaJsonValue(mergedMetadata),
              expiresAt,
              frontierEntryId: computed.frontierSelf
                ? null
                : computed.frontierEntryId,
              frontierConsumedCredits: computed.frontierConsumed,
            },
            select: LEDGER_CREATE_SELECT,
          });

          if (computed.frontierSelf) {
            await tx.aiCreditLedgerEntry.update({
              where: { id: created.id },
              data: { frontierEntryId: created.id },
            });
          }
          return toEntryResult(created, false);
        },
        {
          ...SERIALIZABLE,
          timeout: 5_000,
        },
      ),
    );
  } catch (error) {
    if (idempotency && isUniqueConstraintError(error)) {
      const existing = await findByIdempotencyKey(prisma, idempotency);
      if (existing) {
        return toEntryResult(
          resolveIdempotentRow(owner, idempotency, existing),
          true,
        );
      }
    }
    throw error;
  }
}

export interface CreditOptions {
  owner: LedgerOwner;
  amountCredits: Prisma.Decimal | number | string;
  transactionType: 'GRANT' | 'PURCHASE' | 'AUTO_TOP_UP' | 'REFUND';
  reason: string;
  stripePaymentIntentId?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  expiresAt?: Date | null;
  usdAmount?: Prisma.Decimal | number | string;
}

export interface DebitOptions {
  owner: LedgerOwner;
  actorUserId?: number;
  amountCredits: Prisma.Decimal | number | string;
  reason: string;
  usageRequestId: string;
  metadata?: Record<string, unknown>;
}

function buildConversionMetadata(
  options: CreditOptions,
  magnitude: Prisma.Decimal,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
    usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
  };
  if (
    options.transactionType === 'PURCHASE' ||
    options.transactionType === 'AUTO_TOP_UP'
  ) {
    metadata.usdAmount =
      options.usdAmount !== undefined
        ? new Prisma.Decimal(options.usdAmount).toString()
        : usdFromCredits(magnitude).toString();
  }
  return metadata;
}

function buildUsageMetadata(walk: ConsumptionResult): Record<string, unknown> {
  return {
    schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
    consumption: {
      dripCredits: walk.consumed.dripCredits,
      allotmentCredits: walk.consumed.allotmentCredits,
      purchasedCredits: walk.consumed.purchasedCredits,
    },
    overdraftCredits: walk.overdraftCredits,
    usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
  };
}

function computeCreditFrontier(
  balanceBefore: Prisma.Decimal,
  magnitude: Prisma.Decimal,
  frontier: FrontierPosition | null,
): { entryId: number | null; consumed: Prisma.Decimal; self: boolean } {
  if (balanceBefore.gt(0)) {
    return {
      entryId: frontier?.entryId ?? null,
      consumed: frontier?.consumed ?? ZERO,
      self: false,
    };
  }
  const overdraft = balanceBefore.lt(0) ? balanceBefore.negated() : ZERO;
  if (magnitude.gt(overdraft)) {
    return { entryId: null, consumed: overdraft, self: true };
  }
  return { entryId: null, consumed: ZERO, self: false };
}

function resolveCreditExpiresAt(
  transactionType: CreditOptions['transactionType'],
  explicit: Date | null | undefined,
): Date | undefined {
  if (explicit !== undefined) {
    return explicit ?? undefined;
  }
  if (transactionType === 'PURCHASE' || transactionType === 'AUTO_TOP_UP') {
    return new Date(Date.now() + AI_CREDIT_VALIDITY_DAYS * DAY_MS);
  }
  return undefined;
}

export async function credit(
  options: CreditOptions,
): Promise<LedgerEntryResult> {
  const isPaid =
    options.transactionType === 'PURCHASE' ||
    options.transactionType === 'AUTO_TOP_UP';
  if (isPaid && !options.stripePaymentIntentId) {
    throw new LedgerServiceError(
      400,
      'stripePaymentIntentId is required for PURCHASE and AUTO_TOP_UP credits',
    );
  }
  const magnitude = parseCreditAmount(options.amountCredits);
  const normalizedKey = options.idempotencyKey?.trim();
  if (normalizedKey !== undefined && normalizedKey.length > 64) {
    throw new LedgerServiceError(
      400,
      'idempotencyKey must be at most 64 characters',
    );
  }
  const idempotency: IdempotencyKey | undefined = options.stripePaymentIntentId
    ? { column: 'stripePaymentIntentId', value: options.stripePaymentIntentId }
    : normalizedKey
      ? { column: 'idempotencyKey', value: normalizedKey }
      : undefined;
  const expiresAt = resolveCreditExpiresAt(
    options.transactionType,
    options.expiresAt,
  );
  const result = await executeWrite({
    owner: options.owner,
    magnitude,
    sign: 1,
    transactionType: options.transactionType,
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    expiresAt,
    compute: async ({ balance, newBalance, frontier }) => {
      if (!isPaid && newBalance.lt(0)) {
        throw new LedgerServiceError(409, 'insufficient balance');
      }
      const next = computeCreditFrontier(balance, magnitude, frontier);
      return {
        frontierEntryId: next.entryId,
        frontierConsumed: next.consumed,
        frontierSelf: next.self,
        serviceMetadata: buildConversionMetadata(options, magnitude),
      };
    },
  });
  if (result === null) {
    throw new LedgerServiceError(500, 'credit produced no ledger row');
  }
  return result;
}

export async function debit(options: DebitOptions): Promise<LedgerEntryResult> {
  if (options.actorUserId !== undefined && 'userId' in options.owner) {
    throw new LedgerServiceError(
      400,
      'actorUserId is only valid for organization-owned debits',
    );
  }
  const magnitude = parseCreditAmount(options.amountCredits);
  const idempotency: IdempotencyKey = {
    column: 'usageRequestId',
    value: options.usageRequestId,
  };
  const result = await executeWrite({
    owner: options.owner,
    actorUserId: options.actorUserId,
    magnitude,
    sign: -1,
    transactionType: 'USAGE',
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    compute: async ({ tx, owner, balance, frontier }) => {
      const { windowRows, startConsumed } = await resolveFifoWindow(
        tx,
        owner,
        balance,
        frontier,
      );
      const walk = computeConsumptionSplit(
        windowRows,
        magnitude,
        startConsumed,
      );
      return {
        frontierEntryId: walk.frontier.entryId,
        frontierConsumed: walk.frontier.consumed,
        frontierSelf: false,
        serviceMetadata: buildUsageMetadata(walk),
      };
    },
  });
  if (result === null) {
    throw new LedgerServiceError(500, 'debit produced no ledger row');
  }
  return result;
}

export interface AdminAdjustOptions {
  owner: LedgerOwner;
  amountCredits: Prisma.Decimal | number | string;
  reason: string;
  grantedByAdminId: number;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
}

interface DripReclaimAllocation {
  entryId: number;
  credits: string;
}

async function computeLockedDecrease(
  context: WriteComputeContext,
  magnitude: Prisma.Decimal,
  baseMetadata: Record<string, unknown>,
  dripOnly: boolean,
): Promise<WriteComputation> {
  const { tx, owner, balance, newBalance, frontier } = context;
  if (newBalance.lt(0))
    throw new LedgerServiceError(409, 'insufficient balance for adjustment');
  const { windowRows, startConsumed } = await resolveFifoWindow(
    tx,
    owner,
    balance,
    frontier,
  );
  if (!dripOnly) {
    const walk = computeConsumptionSplit(windowRows, magnitude, startConsumed);
    return {
      frontierEntryId: walk.frontier.entryId,
      frontierConsumed: walk.frontier.consumed,
      frontierSelf: false,
      serviceMetadata: { ...baseMetadata, consumption: walk.consumed },
    };
  }
  let prefix = startConsumed;
  let remaining = magnitude;
  const allocations: DripReclaimAllocation[] = [];
  const adjusted = windowRows.map((row) => {
    const consumed = Prisma.Decimal.min(prefix, row.amountCredits);
    prefix = prefix.minus(consumed);
    if (row.transactionType !== 'DAILY_DRIP' || remaining.lte(0)) return row;
    const take = Prisma.Decimal.min(
      row.amountCredits.minus(consumed),
      remaining,
    );
    if (take.gt(0))
      allocations.push({ entryId: row.id, credits: take.toString() });
    remaining = remaining.minus(take);
    return { ...row, amountCredits: row.amountCredits.minus(take) };
  });
  if (remaining.gt(0))
    throw new LedgerServiceError(
      409,
      'insufficient drip balance for adjustment',
    );
  const walk = computeConsumptionSplit(adjusted, ZERO, startConsumed);
  return {
    frontierEntryId: walk.frontier.entryId,
    frontierConsumed: walk.frontier.consumed,
    frontierSelf: false,
    serviceMetadata: {
      ...baseMetadata,
      dripReclaims: allocations,
      consumption: {
        dripCredits: magnitude.toString(),
        allotmentCredits: '0',
        purchasedCredits: '0',
      },
    },
  };
}

export interface LockedDecreaseResult {
  credits: string;
  ledgerId: string | null;
}
export interface LockedDecreaseDecision {
  magnitude: Prisma.Decimal;
  reason: string;
  grantedByAdminId: number;
  idempotencyKey: string;
  metadata: Record<string, unknown>;
}
export async function decreaseDripUnderLock(options: {
  userId: number;
  resolve: (
    context: ResolveMagnitudeContext,
  ) => Promise<LockedDecreaseDecision | null>;
  persist: (
    tx: Prisma.TransactionClient,
    result: LockedDecreaseResult,
  ) => Promise<void>;
}): Promise<void> {
  await withLedgerWriteRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const owner = { userId: options.userId };
        const locks = await tx.$queryRaw<
          Array<{ id: number }>
        >`SELECT id FROM users WHERE id = ${options.userId} FOR UPDATE`;
        if (!locks.length) throw new LedgerServiceError(404, 'Owner not found');
        const balance = await sumBalance(tx, owner);
        const frontier = await readFrontier(tx, owner);
        const decision = await options.resolve({
          tx,
          owner,
          balance,
          frontier,
        });
        if (!decision) return;
        const magnitude = parseCreditAmount(decision.magnitude);
        if (magnitude.lt(0))
          throw new LedgerServiceError(400, 'Invalid decrease magnitude');
        if (
          !decision.idempotencyKey.startsWith('abuse:') ||
          decision.idempotencyKey.length > 64
        )
          throw new LedgerServiceError(400, 'Invalid decrease idempotency key');
        if (magnitude.isZero()) {
          await options.persist(tx, { credits: '0', ledgerId: null });
          return;
        }
        const newBalance = balance.minus(magnitude);
        const computed = await computeLockedDecrease(
          { tx, owner, balance, newBalance, frontier },
          magnitude,
          {
            ...decision.metadata,
            schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
            grantedByAdminId: decision.grantedByAdminId,
            adjustmentDirection: 'decrease',
            usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
          },
          true,
        );
        const row = await tx.aiCreditLedgerEntry.create({
          data: {
            userId: options.userId,
            amountCredits: magnitude.negated(),
            balanceAfterCredits: newBalance,
            transactionType: 'GRANT',
            reason: decision.reason,
            idempotencyKey: decision.idempotencyKey,
            metadata: toPrismaJsonValue(computed.serviceMetadata),
            frontierEntryId: computed.frontierEntryId,
            frontierConsumedCredits: computed.frontierConsumed,
          },
          select: { externalId: true },
        });
        await options.persist(tx, {
          credits: magnitude.toString(),
          ledgerId: row.externalId,
        });
      },
      { ...SERIALIZABLE, timeout: 15_000, maxWait: 5_000 },
    ),
  );
}

export async function adminAdjust(
  options: AdminAdjustOptions,
): Promise<LedgerEntryResult> {
  const parsed = parseCreditAmount(options.amountCredits);
  if (parsed.isZero()) {
    throw new LedgerServiceError(
      400,
      'amountCredits must be a non-zero magnitude',
    );
  }
  const sign: 1 | -1 = parsed.gt(0) ? 1 : -1;
  const magnitude = parsed.abs();
  const direction: 'increase' | 'decrease' =
    sign === 1 ? 'increase' : 'decrease';
  const normalizedKey = options.idempotencyKey?.trim();
  if (normalizedKey !== undefined && normalizedKey.length > 64) {
    throw new LedgerServiceError(
      400,
      'idempotencyKey must be at most 64 characters',
    );
  }
  const idempotency: IdempotencyKey | undefined = normalizedKey
    ? { column: 'idempotencyKey', value: normalizedKey }
    : undefined;

  const result = await executeWrite({
    owner: options.owner,
    magnitude,
    sign,
    transactionType: 'GRANT',
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    compute: async ({ tx, owner, balance, newBalance, frontier }) => {
      const baseMetadata: Record<string, unknown> = {
        schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
        grantedByAdminId: options.grantedByAdminId,
        adjustmentDirection: direction,
        usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
      };

      if (sign === 1) {
        const next = computeCreditFrontier(balance, magnitude, frontier);
        return {
          frontierEntryId: next.entryId,
          frontierConsumed: next.consumed,
          frontierSelf: next.self,
          serviceMetadata: baseMetadata,
        };
      }

      return computeLockedDecrease(
        { tx, owner, balance, newBalance, frontier },
        magnitude,
        baseMetadata,
        false,
      );
    },
  });
  if (result === null) {
    throw new LedgerServiceError(500, 'adminAdjust produced no ledger row');
  }
  return result;
}

export interface ExpireCreditsOptions {
  owner: LedgerOwner;
  reason: string;
  metadata?: Record<string, unknown>;
  transactionType?: 'GRANT_EXPIRATION' | 'EXPIRATION' | 'REFUND_CLAWBACK';
  idempotencyKey?: string;
  resolveMagnitude: (ctx: ResolveMagnitudeContext) => Promise<Prisma.Decimal>;
}

export async function expireCredits(
  options: ExpireCreditsOptions,
): Promise<LedgerEntryResult | null> {
  const normalizedKey = options.idempotencyKey?.trim();
  if (normalizedKey !== undefined && normalizedKey.length > 64) {
    throw new LedgerServiceError(
      400,
      'idempotencyKey must be at most 64 characters',
    );
  }
  const idempotency: IdempotencyKey | undefined = normalizedKey
    ? { column: 'idempotencyKey', value: normalizedKey }
    : undefined;

  return executeWrite({
    owner: options.owner,
    resolveMagnitude: options.resolveMagnitude,
    sign: -1,
    transactionType: options.transactionType ?? 'GRANT_EXPIRATION',
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    compute: async ({ tx, owner, balance, newBalance, frontier }) => {
      if (newBalance.lt(0)) {
        throw new LedgerServiceError(
          409,
          'insufficient balance for expiration',
        );
      }
      const magnitude = balance.minus(newBalance);
      const { windowRows, startConsumed } = await resolveFifoWindow(
        tx,
        owner,
        balance,
        frontier,
      );
      const walk = computeConsumptionSplit(
        windowRows,
        magnitude,
        startConsumed,
      );
      return {
        frontierEntryId: walk.frontier.entryId,
        frontierConsumed: walk.frontier.consumed,
        frontierSelf: false,
        serviceMetadata: {
          schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
          usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
        },
      };
    },
  });
}

export async function survivingCreditsForEntryIds(
  tx: Prisma.TransactionClient,
  owner: LedgerOwner,
  entryIds: ReadonlySet<number>,
  balance?: Prisma.Decimal,
): Promise<Prisma.Decimal> {
  if (entryIds.size === 0) {
    return ZERO;
  }
  const resolvedBalance = balance ?? (await sumBalance(tx, owner));
  const positives = await loadPositiveRows(tx, owner);
  const total = totalPositiveCredits(positives);
  let remainingConsumed = total.minus(resolvedBalance);
  if (remainingConsumed.lt(0)) {
    remainingConsumed = ZERO;
  }
  let surviving = ZERO;
  for (const row of positives) {
    const amount = row.amountCredits;
    let consumedPortion = ZERO;
    if (remainingConsumed.gt(0)) {
      consumedPortion = remainingConsumed.gte(amount)
        ? amount
        : remainingConsumed;
      remainingConsumed = remainingConsumed.minus(consumedPortion);
    }
    if (entryIds.has(row.id)) {
      surviving = surviving.plus(amount.minus(consumedPortion));
    }
  }
  return surviving;
}

export async function bucketBalancesWithin(
  tx: Prisma.TransactionClient,
  owner: LedgerOwner,
  prefetched?: { balance: Prisma.Decimal; frontier: FrontierPosition | null },
): Promise<ConsumptionSplit> {
  const balance = prefetched?.balance ?? (await sumBalance(tx, owner));
  const frontier =
    prefetched !== undefined
      ? prefetched.frontier
      : await readFrontier(tx, owner);
  const { windowRows, startConsumed } = await resolveFifoWindow(
    tx,
    owner,
    balance,
    frontier,
  );
  return computeConsumptionSplit(windowRows, ZERO, startConsumed).remaining;
}

export async function getBalance(owner: LedgerOwner): Promise<LedgerBalance> {
  const { balance, split } = await prisma.$transaction(
    async (tx) => {
      const balance = await sumBalance(tx, owner);
      const frontier = await readFrontier(tx, owner);
      const { windowRows, startConsumed } = await resolveFifoWindow(
        tx,
        owner,
        balance,
        frontier,
      );
      const split = computeConsumptionSplit(
        windowRows,
        ZERO,
        startConsumed,
      ).remaining;
      return { balance, split };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return {
    balanceCredits: balance.toNumber(),
    balanceUsd: usdFromCredits(balance).toNumber(),
    split,
    nextAllotmentAt: null,
  };
}

export async function getSpendableBalance(owner: LedgerOwner): Promise<number> {
  return getRawBalance(owner);
}

export async function getRawBalance(owner: LedgerOwner): Promise<number> {
  const balance = await prisma.$transaction((tx) => sumBalance(tx, owner), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
  return balance.toNumber();
}

export function creditsFromUsd(
  usd: Prisma.Decimal | number | string,
): Prisma.Decimal {
  return new Prisma.Decimal(usd).div(String(AI_CREDIT_USD_PER_CREDIT));
}

export function usdFromCredits(
  credits: Prisma.Decimal | number | string,
): Prisma.Decimal {
  return new Prisma.Decimal(credits).mul(String(AI_CREDIT_USD_PER_CREDIT));
}

export { creditsFromUsdAtPrice } from './credit-sale-math';
