import {
  Prisma,
  type CoworkSessionPendingDebit,
} from '../../../generated/client';
import { creditsFromUsd } from '@/lib/billing/ledger-service';
import { isGatewayGenerationId } from './cost-extractor';
import {
  GATEWAY_RECOVERY_CREDENTIAL_REF,
  GatewayGenerationNotFoundError,
  GatewayGenerationUnrecoverableError,
  recoverGatewayGenerationCost,
} from './generation-recovery';
import { debitWithOrgFallback } from '@/lib/billing/debit-with-org-fallback';
import {
  adjustDelegationTreeSpend,
  lockSessionSpend,
  readDelegationTreeBudget,
} from './delegation-tree-budget';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('llm-proxy-pending-session-debits');
const DEFAULT_BATCH_SIZE = 100;
const MAX_ERROR_LENGTH = 4_000;
const MAX_ATTEMPTS = 10;
const GENERATION_NOT_FOUND_GRACE_MS = 2 * 60 * 60_000;
const RETRY_BASE_DELAY_MS = 60_000;
const RETRY_MAX_DELAY_MS = 60 * 60_000;
const RETRY_CLAIM_LEASE_MS = 5 * 60_000;
const ADMISSION_RECEIPT_LEASE_MS = 60 * 60_000;
const SWEEP_WORK_BUDGET_MS = 30_000;

export const PENDING_SESSION_DEBIT_DISPOSITION = {
  cancelNotSent: 'CANCEL_NOT_SENT',
  ceilingOnly: 'CEILING_ONLY',
  unpriced: 'UNPRICED',
  priced: 'PRICED',
} as const;

type PendingSessionDebitDisposition =
  (typeof PENDING_SESSION_DEBIT_DISPOSITION)[keyof typeof PENDING_SESSION_DEBIT_DISPOSITION];

export interface SessionDebitReceiptInput {
  usageRequestId: string;
  userId: number;
  apiKeyId: number | null;
  coreSessionId: string | null;
  amountCredits: Prisma.Decimal;
  metadata: Prisma.InputJsonObject;
}

export interface ReserveSessionSpendWithReceiptInput extends Omit<
  SessionDebitReceiptInput,
  'apiKeyId'
> {
  apiKeyId: number;
  ceilingCredits: Prisma.Decimal;
  fundingOrganizationId: number | null;
}

export interface ProxyAdmissionReceiptInput {
  usageRequestId: string;
  userId: number;
  amountCredits: Prisma.Decimal;
  metadata: Prisma.InputJsonObject;
  fundingOrganizationId: number | null;
}

function fundingCapture(fundingOrganizationId: number | null): {
  fundingScope: 'WALLET_ONLY' | 'ORGANIZATION_POOL';
  fundingOrganizationId: number | null;
} {
  return fundingOrganizationId == null
    ? { fundingScope: 'WALLET_ONLY', fundingOrganizationId: null }
    : { fundingScope: 'ORGANIZATION_POOL', fundingOrganizationId };
}

interface SessionSpendAdjustmentInput {
  usageRequestId: string;
  userId: number;
  apiKeyId: number | null;
  coreSessionId: string | null;
  sessionSpendCredits: Prisma.Decimal;
}

export interface CancelSessionAdmissionInput {
  usageRequestId: string;
  userId: number;
  apiKeyId: number | null;
  coreSessionId: string | null;
  reservedCredits: Prisma.Decimal;
}

interface MarkPendingSessionDebitDispositionInput {
  usageRequestId: string;
  disposition: PendingSessionDebitDisposition;
  sessionSpendAdjustmentCredits: Prisma.Decimal | null;
  failure: unknown;
}

export async function reserveSessionSpendWithReceipt(
  input: ReserveSessionSpendWithReceiptInput,
): Promise<boolean> {
  const maximumCurrentSpend = input.ceilingCredits.minus(input.amountCredits);
  if (maximumCurrentSpend.lt(0)) return false;

  return prisma.$transaction(async (tx) => {
    const inserted = await tx.coworkSessionPendingDebit.createMany({
      data: {
        usageRequestId: input.usageRequestId,
        userId: input.userId,
        apiKeyId: input.apiKeyId,
        coreSessionId: input.coreSessionId,
        ...fundingCapture(input.fundingOrganizationId),
        amountCredits: input.amountCredits,
        metadata: {
          ...input.metadata,
          gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
        },
        disposition: PENDING_SESSION_DEBIT_DISPOSITION.unpriced,
        attempts: 0,
        nextAttemptAt: new Date(Date.now() + ADMISSION_RECEIPT_LEASE_MS),
        lastError: null,
      },
      skipDuplicates: true,
    });
    if (inserted.count === 0) return true;

    const tree = await lockSessionSpend(tx, input);
    const treeBudget = tree ? await readDelegationTreeBudget(tx, tree) : null;
    const treeAdmits =
      treeBudget === null ||
      treeBudget.spentCredits
        .plus(input.amountCredits)
        .lte(treeBudget.ceilingCredits);
    const reserved = treeAdmits
      ? await tx.userApiKey.updateMany({
          where: {
            id: input.apiKeyId,
            source: 'COWORK_SESSION',
            expiresAt: { gt: new Date() },
            sessionSpentCredits: { lte: maximumCurrentSpend },
          },
          data: { sessionSpentCredits: { increment: input.amountCredits } },
        })
      : { count: 0 };
    if (reserved.count === 1) {
      if (tree && treeBudget) {
        await adjustDelegationTreeSpend(tx, tree, input.amountCredits);
      }
      return true;
    }

    await tx.coworkSessionPendingDebit.deleteMany({
      where: { usageRequestId: input.usageRequestId },
    });
    return false;
  });
}

export async function recordProxyAdmissionReceipt(
  input: ProxyAdmissionReceiptInput,
): Promise<void> {
  await prisma.coworkSessionPendingDebit.createMany({
    data: {
      usageRequestId: input.usageRequestId,
      userId: input.userId,
      apiKeyId: null,
      coreSessionId: null,
      ...fundingCapture(input.fundingOrganizationId),
      amountCredits: input.amountCredits,
      metadata: {
        ...input.metadata,
        gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
      },
      disposition: PENDING_SESSION_DEBIT_DISPOSITION.unpriced,
      attempts: 0,
      nextAttemptAt: new Date(Date.now() + ADMISSION_RECEIPT_LEASE_MS),
      lastError: null,
    },
    skipDuplicates: true,
  });
}

export async function cancelSessionAdmission(
  input: CancelSessionAdmissionInput,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const deleted = await tx.coworkSessionPendingDebit.deleteMany({
      where: { usageRequestId: input.usageRequestId },
    });
    if (deleted.count === 0) return false;
    if (input.apiKeyId === null) return true;

    const tree = await lockSessionSpend(tx, input);
    const releaseTree = async (): Promise<void> => {
      if (tree) {
        await adjustDelegationTreeSpend(
          tx,
          tree,
          input.reservedCredits.negated(),
        );
      }
    };
    const active = await tx.userApiKey.updateMany({
      where: {
        id: input.apiKeyId,
        source: 'COWORK_SESSION',
        expiresAt: { gt: new Date() },
        sessionSpentCredits: { gte: input.reservedCredits },
      },
      data: {
        sessionSpentCredits: { decrement: input.reservedCredits },
      },
    });
    if (active.count === 1) {
      await releaseTree();
      return true;
    }

    const accumulatorUserId = input.coreSessionId
      ? await sessionAccumulatorOwner(tx, {
          apiKeyId: input.apiKeyId,
          userId: input.userId,
          coreSessionId: input.coreSessionId,
        })
      : input.userId;
    const replacement = input.coreSessionId
      ? await tx.userApiKey.findFirst({
          where: {
            userId: accumulatorUserId,
            source: 'COWORK_SESSION',
            coreSessionId: input.coreSessionId,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true },
        })
      : null;
    if (replacement) {
      const replaced = await tx.userApiKey.updateMany({
        where: {
          id: replacement.id,
          source: 'COWORK_SESSION',
          sessionSpentCredits: { gte: input.reservedCredits },
        },
        data: {
          sessionSpentCredits: { decrement: input.reservedCredits },
        },
      });
      if (replaced.count === 1) {
        await releaseTree();
        return true;
      }
    }

    throw new Error(
      `Unable to cancel session reservation for ${input.usageRequestId}`,
    );
  });
}

async function sessionAccumulatorOwner(
  tx: Prisma.TransactionClient,
  input: { apiKeyId: number; userId: number; coreSessionId?: string | null },
): Promise<number> {
  const original = await tx.userApiKey.findFirst({
    where: {
      id: input.apiKeyId,
      source: 'COWORK_SESSION',
      coreSessionId: input.coreSessionId,
    },
    select: { userId: true },
  });
  return original?.userId ?? input.userId;
}

async function applySessionSpendAdjustment(
  tx: Prisma.TransactionClient,
  input: SessionSpendAdjustmentInput,
): Promise<void> {
  if (input.apiKeyId === null || input.sessionSpendCredits.eq(0)) return;
  const tree = await lockSessionSpend(tx, input);
  await applyTokenSpendAdjustment(tx, { ...input, apiKeyId: input.apiKeyId });
  if (tree) {
    await adjustDelegationTreeSpend(tx, tree, input.sessionSpendCredits);
  }
}

async function applyTokenSpendAdjustment(
  tx: Prisma.TransactionClient,
  input: SessionSpendAdjustmentInput & { apiKeyId: number },
): Promise<void> {
  const active = await tx.userApiKey.updateMany({
    where: {
      id: input.apiKeyId,
      source: 'COWORK_SESSION',
      expiresAt: { gt: new Date() },
    },
    data: {
      sessionSpentCredits: { increment: input.sessionSpendCredits },
    },
  });
  if (active.count > 0 || !input.coreSessionId) return;

  const accumulatorUserId = await sessionAccumulatorOwner(tx, {
    apiKeyId: input.apiKeyId,
    userId: input.userId,
    coreSessionId: input.coreSessionId,
  });
  const replacement = await tx.userApiKey.findFirst({
    where: {
      userId: accumulatorUserId,
      source: 'COWORK_SESSION',
      coreSessionId: input.coreSessionId,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true },
  });
  if (!replacement) return;
  await tx.coworkSessionPendingDebit.updateMany({
    where: { usageRequestId: input.usageRequestId },
    data: { apiKeyId: replacement.id },
  });
  await tx.userApiKey.updateMany({
    where: { id: replacement.id, source: 'COWORK_SESSION' },
    data: {
      sessionSpentCredits: { increment: input.sessionSpendCredits },
    },
  });
}

export async function updatePendingSessionDebitReceipt(
  input: SessionDebitReceiptInput & {
    sessionSpendCredits: Prisma.Decimal;
    unpriced?: boolean;
    failure?: unknown;
  },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const updated = await tx.coworkSessionPendingDebit.updateMany({
      where: {
        usageRequestId: input.usageRequestId,
        disposition: PENDING_SESSION_DEBIT_DISPOSITION.unpriced,
      },
      data: {
        apiKeyId: input.apiKeyId,
        coreSessionId: input.coreSessionId,
        amountCredits: input.amountCredits,
        metadata: input.metadata,
        disposition: input.unpriced
          ? PENDING_SESSION_DEBIT_DISPOSITION.unpriced
          : PENDING_SESSION_DEBIT_DISPOSITION.priced,
        sessionSpendAdjustmentCredits: null,
        nextAttemptAt: new Date(),
        lastError:
          input.failure === undefined ? null : errorMessage(input.failure),
      },
    });
    if (updated.count === 0) {
      throw new Error(
        `Missing pending session debit receipt for ${input.usageRequestId}`,
      );
    }
    await applySessionSpendAdjustment(tx, input);
  });
}

export async function recordPendingSessionGeneration(
  usageRequestId: string,
  metadata: Prisma.InputJsonObject,
): Promise<void> {
  await prisma.coworkSessionPendingDebit.updateMany({
    where: {
      usageRequestId,
      disposition: PENDING_SESSION_DEBIT_DISPOSITION.unpriced,
    },
    data: { metadata },
  });
}

export async function markPendingSessionDebitDisposition(
  input: MarkPendingSessionDebitDispositionInput,
): Promise<void> {
  const updated = await prisma.coworkSessionPendingDebit.updateMany({
    where: { usageRequestId: input.usageRequestId },
    data: {
      disposition: input.disposition,
      sessionSpendAdjustmentCredits: input.sessionSpendAdjustmentCredits,
      nextAttemptAt: new Date(),
      lastError: errorMessage(input.failure),
    },
  });
  if (updated.count === 0) {
    throw new Error(
      `Missing pending session debit receipt for ${input.usageRequestId}`,
    );
  }
}

export async function finalizeSessionSpendWithoutDebit(
  input: SessionSpendAdjustmentInput,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const deleted = await tx.coworkSessionPendingDebit.deleteMany({
      where: { usageRequestId: input.usageRequestId },
    });
    if (deleted.count === 0) {
      throw new Error(
        `Missing pending session debit receipt for ${input.usageRequestId}`,
      );
    }
    await applySessionSpendAdjustment(tx, input);
  });
}

export interface PendingSessionDebitSweepResult {
  scanned: number;
  settled: number;
  failed: number;
  writtenOff: number;
  hasMore: boolean;
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    MAX_ERROR_LENGTH,
  );
}

interface SettlePendingSessionDebitInput {
  id?: number;
  usageRequestId: string;
}

export async function settlePendingSessionDebit(
  input: SettlePendingSessionDebitInput,
): Promise<boolean> {
  const deleted = await prisma.coworkSessionPendingDebit.deleteMany({
    where: {
      ...(input.id !== undefined ? { id: input.id } : {}),
      usageRequestId: input.usageRequestId,
    },
  });
  return deleted.count > 0;
}

function readMetadata(value: Prisma.JsonValue): Prisma.InputJsonObject {
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    return {};
  }
  return { ...value };
}

function hasAuthoritativeGatewayCost(
  metadata: Prisma.InputJsonObject,
): boolean {
  const cost = metadata['gatewayCostUsd'];
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
}

type ReceiptWriteOffCause =
  | { kind: 'missing-generation-id' }
  | {
      kind: 'generation-not-found';
      gatewayGenerationId: string;
      gatewayCredentialRef: unknown;
    };

async function writeOffUnrecoverableReceipt(input: {
  id: number;
  attempts: number;
  claimUntil: Date;
  disposition: string | null;
  cause: ReceiptWriteOffCause;
}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.coworkSessionPendingDebit.updateMany({
      where: {
        id: input.id,
        attempts: input.attempts,
        disposition: input.disposition,
        nextAttemptAt: input.claimUntil,
        deadLetteredAt: null,
      },
      data: { nextAttemptAt: input.claimUntil },
    });
    if (locked.count !== 1) return false;
    const current = await tx.coworkSessionPendingDebit.findUnique({
      where: { id: input.id },
      select: { metadata: true },
    });
    if (!current) return false;
    const metadata = readMetadata(current.metadata);
    if (hasAuthoritativeGatewayCost(metadata)) return false;
    if (input.cause.kind === 'missing-generation-id') {
      if (isGatewayGenerationId(metadata['gatewayGenerationId'])) return false;
    } else if (
      !isGatewayGenerationId(input.cause.gatewayGenerationId) ||
      metadata['gatewayGenerationId'] !== input.cause.gatewayGenerationId ||
      metadata['gatewayCredentialRef'] !== input.cause.gatewayCredentialRef
    ) {
      return false;
    }
    const deleted = await tx.coworkSessionPendingDebit.deleteMany({
      where: { id: input.id },
    });
    return deleted.count === 1;
  });
}

function logReceiptWriteOff(
  row: CoworkSessionPendingDebit,
  metadata: Prisma.InputJsonObject,
  attempts: number,
  cause: ReceiptWriteOffCause,
): void {
  logger.warn('Pending session debit written off without a recoverable cost', {
    writeOffCause: cause.kind,
    ...(cause.kind === 'generation-not-found'
      ? { gatewayGenerationId: cause.gatewayGenerationId }
      : {}),
    usageRequestId: row.usageRequestId,
    userId: row.userId,
    apiKeyId: row.apiKeyId,
    coreSessionId: row.coreSessionId,
    fundingScope: row.fundingScope,
    fundingOrganizationId: row.fundingOrganizationId,
    createdAt: row.createdAt.toISOString(),
    disposition: row.disposition,
    attempts,
    amountCredits: row.amountCredits.toString(),
    estimateBasis: metadata['estimateBasis'],
    inputTokens: metadata['inputTokens'],
    outputTokens: metadata['outputTokens'],
    cacheReadInputTokens: metadata['cacheReadInputTokens'],
    cacheCreationInputTokens: metadata['cacheCreationInputTokens'],
    model: metadata['modelVersion'] ?? metadata['requestedModel'],
    reason: metadata['reason'],
  });
}

function retryDelayMs(attempts: number): number {
  return Math.min(
    RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1),
    RETRY_MAX_DELAY_MS,
  );
}

export function sweptDebitMetadata(
  metadata: Prisma.InputJsonObject,
  coreSessionId: string | null,
): Prisma.InputJsonObject {
  return {
    ...(coreSessionId ? { coreAgentSessionId: coreSessionId } : {}),
    ...metadata,
    replayedFromPendingSessionDebit: true,
  };
}

export async function runPendingSessionDebitSweep(
  batchSize = DEFAULT_BATCH_SIZE,
  onSettled?: (input: {
    userId: number;
    amountCredits: Prisma.Decimal;
    metadata: Prisma.InputJsonObject;
  }) => Promise<void>,
): Promise<PendingSessionDebitSweepResult> {
  const now = new Date();
  const rows = await prisma.coworkSessionPendingDebit.findMany({
    where: {
      deadLetteredAt: null,
      nextAttemptAt: { lte: now },
    },
    orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
    take: batchSize + 1,
  });
  const hasMore = rows.length > batchSize;
  const batch = rows.slice(0, batchSize);
  let settled = 0;
  let failed = 0;
  let writtenOff = 0;
  let scanned = 0;
  const deadline = Date.now() + SWEEP_WORK_BUDGET_MS;

  for (const row of batch) {
    if (scanned > 0 && Date.now() >= deadline) break;
    scanned += 1;
    const attempts = row.attempts + 1;
    const claimUntil = new Date(now.getTime() + RETRY_CLAIM_LEASE_MS);
    const claimed = await prisma.coworkSessionPendingDebit.updateMany({
      where: {
        id: row.id,
        attempts: row.attempts,
        deadLetteredAt: null,
        nextAttemptAt: { lte: now },
      },
      data: {
        attempts: { increment: 1 },
        nextAttemptAt: claimUntil,
      },
    });
    if (claimed.count !== 1) continue;

    try {
      if (row.disposition === PENDING_SESSION_DEBIT_DISPOSITION.cancelNotSent) {
        const reconciled = await cancelSessionAdmission({
          usageRequestId: row.usageRequestId,
          userId: row.userId,
          apiKeyId: row.apiKeyId,
          coreSessionId: row.coreSessionId,
          reservedCredits: row.amountCredits,
        });
        if (reconciled) settled += 1;
        continue;
      }
      if (row.disposition === PENDING_SESSION_DEBIT_DISPOSITION.ceilingOnly) {
        await finalizeSessionSpendWithoutDebit({
          usageRequestId: row.usageRequestId,
          userId: row.userId,
          apiKeyId: row.apiKeyId,
          coreSessionId: row.coreSessionId,
          sessionSpendCredits:
            row.sessionSpendAdjustmentCredits ?? new Prisma.Decimal(0),
        });
        settled += 1;
        continue;
      }

      let amountCredits = row.amountCredits;
      let metadata = readMetadata(row.metadata);
      const hasAuthoritativeCost = hasAuthoritativeGatewayCost(metadata);
      if (
        row.disposition === PENDING_SESSION_DEBIT_DISPOSITION.unpriced ||
        !hasAuthoritativeCost
      ) {
        if (
          !hasAuthoritativeCost &&
          !isGatewayGenerationId(metadata['gatewayGenerationId']) &&
          (row.disposition === PENDING_SESSION_DEBIT_DISPOSITION.unpriced ||
            row.disposition === null)
        ) {
          const removed = await writeOffUnrecoverableReceipt({
            id: row.id,
            attempts,
            claimUntil,
            disposition: row.disposition,
            cause: { kind: 'missing-generation-id' },
          });
          if (removed) {
            writtenOff += 1;
            logReceiptWriteOff(row, metadata, attempts, {
              kind: 'missing-generation-id',
            });
          }
          continue;
        }
        let gatewayCostUsd: number;
        try {
          gatewayCostUsd = await recoverGatewayGenerationCost(
            metadata['gatewayGenerationId'],
            metadata['gatewayCredentialRef'],
          );
        } catch (error) {
          if (
            !(error instanceof GatewayGenerationNotFoundError) ||
            hasAuthoritativeCost ||
            (row.disposition !== PENDING_SESSION_DEBIT_DISPOSITION.unpriced &&
              row.disposition !== null) ||
            !isGatewayGenerationId(metadata['gatewayGenerationId'])
          ) {
            throw error;
          }
          if (
            now.getTime() - row.createdAt.getTime() >=
            GENERATION_NOT_FOUND_GRACE_MS
          ) {
            const cause: ReceiptWriteOffCause = {
              kind: 'generation-not-found',
              gatewayGenerationId: metadata['gatewayGenerationId'],
              gatewayCredentialRef: metadata['gatewayCredentialRef'],
            };
            const removed = await writeOffUnrecoverableReceipt({
              id: row.id,
              attempts,
              claimUntil,
              disposition: row.disposition,
              cause,
            });
            if (removed) {
              writtenOff += 1;
              logReceiptWriteOff(row, metadata, attempts, cause);
            }
            continue;
          }
          if (attempts >= MAX_ATTEMPTS) throw error;
          const nextAttemptAt = new Date(Date.now() + retryDelayMs(attempts));
          const rescheduled = await prisma.coworkSessionPendingDebit.updateMany(
            {
              where: {
                id: row.id,
                attempts,
                disposition: row.disposition,
                nextAttemptAt: claimUntil,
                deadLetteredAt: null,
              },
              data: { nextAttemptAt },
            },
          );
          failed += 1;
          if (rescheduled.count === 1) {
            logger.warn(
              'Pending session debit generation not yet recorded; retrying',
              {
                usageRequestId: row.usageRequestId,
                coreSessionId: row.coreSessionId,
                attempts,
                nextAttemptAt,
                gatewayGenerationId: metadata['gatewayGenerationId'],
              },
            );
          }
          continue;
        }
        amountCredits = new Prisma.Decimal(
          creditsFromUsd(gatewayCostUsd),
        ).toDecimalPlaces(6);
        metadata = {
          ...metadata,
          gatewayCostUsd,
          recoveredFromGatewayGeneration: true,
        };
        const recovered = await prisma.$transaction(async (tx) => {
          const updated = await tx.coworkSessionPendingDebit.updateMany({
            where: {
              id: row.id,
              attempts,
              disposition: row.disposition,
              nextAttemptAt: claimUntil,
            },
            data: {
              amountCredits,
              metadata,
              disposition: PENDING_SESSION_DEBIT_DISPOSITION.priced,
            },
          });
          if (updated.count !== 1) return false;
          await applySessionSpendAdjustment(tx, {
            usageRequestId: row.usageRequestId,
            userId: row.userId,
            apiKeyId: row.apiKeyId,
            coreSessionId: row.coreSessionId,
            sessionSpendCredits: amountCredits.minus(row.amountCredits),
          });
          return true;
        });
        if (!recovered) continue;
      }

      if (row.fundingScope === null) {
        logger.warn('pending_debit_legacy_funding_scope', {
          usageRequestId: row.usageRequestId,
          userId: row.userId,
        });
      }
      const fundingOrganizationId =
        row.fundingScope === 'ORGANIZATION_POOL'
          ? row.fundingOrganizationId
          : null;
      await debitWithOrgFallback({
        owner: { userId: row.userId },
        fundingOrganizationId,
        actorUserId: row.userId,
        amountCredits,
        reason: 'llm_proxy_usage',
        usageRequestId: row.usageRequestId,
        metadata: sweptDebitMetadata(metadata, row.coreSessionId),
        replayable: true,
      });
      await onSettled?.({
        userId: row.userId,
        amountCredits,
        metadata,
      });

      const finalized = await settlePendingSessionDebit({
        id: row.id,
        usageRequestId: row.usageRequestId,
      });
      if (finalized) settled += 1;
    } catch (error) {
      failed += 1;
      const message = errorMessage(error);
      const unrecoverable =
        error instanceof GatewayGenerationUnrecoverableError;
      if (unrecoverable || attempts >= MAX_ATTEMPTS) {
        const deadLetteredAt = new Date();
        await prisma.coworkSessionPendingDebit.updateMany({
          where: { id: row.id, attempts },
          data: {
            deadLetteredAt,
            lastError: message,
          },
        });
        logger.error(
          'Pending cowork session debit dead-lettered after repeated failures',
          {
            usageRequestId: row.usageRequestId,
            coreSessionId: row.coreSessionId,
            attempts,
            error,
            ...(unrecoverable ? { unrecoverable: true } : {}),
          },
        );
        continue;
      }
      const nextAttemptAt = new Date(Date.now() + retryDelayMs(attempts));
      await prisma.coworkSessionPendingDebit.updateMany({
        where: { id: row.id, attempts },
        data: {
          lastError: message,
          nextAttemptAt,
        },
      });
      logger.error('Pending cowork session debit retry failed', {
        usageRequestId: row.usageRequestId,
        coreSessionId: row.coreSessionId,
        attempts,
        nextAttemptAt,
        error,
      });
    }
  }

  return {
    scanned,
    settled,
    failed,
    writtenOff,
    hasMore: hasMore || scanned < batch.length,
  };
}
