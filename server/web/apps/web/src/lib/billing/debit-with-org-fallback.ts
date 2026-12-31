import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

import { debitAndMaybeAutoTopUp } from './debit-with-auto-top-up';
import { getBalance, type DebitOptions } from './ledger-service';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('debit-with-org-fallback');

export interface DebitWithOrgFallbackOptions extends Omit<
  DebitOptions,
  'owner'
> {
  owner: { userId: number };
  fundingOrganizationId: number | null;
  replayable?: boolean;
}

export interface DebitWithOrgFallbackResult {
  idempotent: boolean;
  newlyChargedCredits: Prisma.Decimal;
}

export class DebitWithOrgFallbackError extends Error {
  readonly code:
    | 'missing-fallback-organization'
    | 'usage-request-id-too-long'
    | 'funding-plan-mismatch';

  constructor(
    code:
      | 'missing-fallback-organization'
      | 'usage-request-id-too-long'
      | 'funding-plan-mismatch',
    message: string,
  ) {
    super(message);
    this.name = 'DebitWithOrgFallbackError';
    this.code = code;
  }
}

export class DebitWithOrgFallbackPartialError extends Error {
  readonly creditsAlreadyCharged: Prisma.Decimal;
  readonly failedUsageRequestId: string;
  readonly cause: unknown;

  constructor(
    creditsAlreadyCharged: Prisma.Decimal,
    failedUsageRequestId: string,
    cause: unknown,
  ) {
    super(
      `Split debit failed on ${failedUsageRequestId} after committing ${creditsAlreadyCharged.toString()} credits: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = 'DebitWithOrgFallbackPartialError';
    this.creditsAlreadyCharged = creditsAlreadyCharged;
    this.failedUsageRequestId = failedUsageRequestId;
    this.cause = cause;
  }
}

interface PlannedDebit {
  owner: { userId: number } | { organizationId: number };
  actorUserId?: number;
  amountCredits: Prisma.Decimal | number | string;
  usageRequestId: string;
  metadata: Record<string, unknown> | undefined;
}

interface FundingPlan {
  userCredits: Prisma.Decimal;
  orgCredits: Prisma.Decimal;
  organizationId: number | null;
}

const MAX_USAGE_REQUEST_ID_LENGTH = 64;

const LEDGER_CREDIT_SCALE = 6;

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function assertUsageRequestKeyFits(key: string): string {
  if (key.length > MAX_USAGE_REQUEST_ID_LENGTH) {
    throw new DebitWithOrgFallbackError(
      'usage-request-id-too-long',
      `usageRequestId ${key} is ${key.length} characters; the ledger column holds at most ${MAX_USAGE_REQUEST_ID_LENGTH}`,
    );
  }
  return key;
}

function assertPlanKeysFit(usageRequestId: string, plan: FundingPlan): void {
  if (plan.orgCredits.lte(0) || plan.organizationId === null) {
    return;
  }
  if (plan.userCredits.gt(0)) {
    assertUsageRequestKeyFits(`${usageRequestId}:user`);
  }
  assertUsageRequestKeyFits(`${usageRequestId}:org:${plan.organizationId}`);
}

function splitAgainstBalance(
  totalCredits: Prisma.Decimal,
  userBalance: Prisma.Decimal,
  organizationId: number | undefined,
): FundingPlan {
  if (organizationId === undefined) {
    return {
      userCredits: totalCredits,
      orgCredits: new Prisma.Decimal(0),
      organizationId: null,
    };
  }
  const userCredits = userBalance.gt(0)
    ? Prisma.Decimal.min(totalCredits, userBalance)
    : new Prisma.Decimal(0);
  const orgCredits = totalCredits.minus(userCredits);
  return {
    userCredits,
    orgCredits,
    organizationId: orgCredits.gt(0) ? organizationId : null,
  };
}

async function resolveFundingPlan(
  options: DebitWithOrgFallbackOptions,
  totalCredits: Prisma.Decimal,
): Promise<FundingPlan> {
  const { owner, fundingOrganizationId, usageRequestId } = options;

  const existing = await prisma.aiCreditSplitFundingPlan.findUnique({
    where: { usageRequestId },
    select: { userCredits: true, orgCredits: true, organizationId: true },
  });
  if (existing) {
    if (
      existing.organizationId !== null &&
      existing.organizationId !== fundingOrganizationId
    ) {
      logger.warn('funding_plan_scope_mismatch', {
        usageRequestId,
        capturedFundingOrganizationId: fundingOrganizationId,
        plannedFundingOrganizationId: existing.organizationId,
      });
    }
    return existing;
  }

  const legacyBareDebit = await prisma.aiCreditLedgerEntry.findUnique({
    where: { usageRequestId },
    select: { id: true },
  });
  if (legacyBareDebit) {
    return {
      userCredits: totalCredits,
      orgCredits: new Prisma.Decimal(0),
      organizationId: null,
    };
  }

  const organizationId = fundingOrganizationId ?? undefined;
  const userBalance =
    organizationId === undefined
      ? new Prisma.Decimal(0)
      : new Prisma.Decimal((await getBalance(owner)).balanceCredits);
  const planned = splitAgainstBalance(
    totalCredits,
    userBalance,
    organizationId,
  );

  assertPlanKeysFit(usageRequestId, planned);

  try {
    await prisma.aiCreditSplitFundingPlan.create({
      data: {
        usageRequestId,
        userCredits: planned.userCredits,
        orgCredits: planned.orgCredits,
        organizationId: planned.organizationId,
      },
    });
    return planned;
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }
    const winner = await prisma.aiCreditSplitFundingPlan.findUnique({
      where: { usageRequestId },
      select: { userCredits: true, orgCredits: true, organizationId: true },
    });
    if (!winner) {
      throw error;
    }
    return winner;
  }
}

function debitsForPlan(
  options: DebitWithOrgFallbackOptions,
  plan: FundingPlan,
  totalCredits: Prisma.Decimal,
): PlannedDebit[] {
  const { owner, usageRequestId, metadata } = options;

  const planTotal = plan.userCredits.plus(plan.orgCredits);
  if (!planTotal.equals(totalCredits)) {
    throw new DebitWithOrgFallbackError(
      'funding-plan-mismatch',
      `Funding plan for ${usageRequestId} sums to ${planTotal.toString()} but the usage is ${totalCredits.toString()}`,
    );
  }

  if (plan.orgCredits.lte(0)) {
    return [
      {
        owner,
        amountCredits: options.amountCredits,
        usageRequestId,
        metadata,
      },
    ];
  }

  assertPlanKeysFit(usageRequestId, plan);

  if (plan.organizationId === null) {
    throw new DebitWithOrgFallbackError(
      'missing-fallback-organization',
      `Cannot settle split debit ${usageRequestId}: plan spills ${plan.orgCredits.toString()} credits but names no organization`,
    );
  }
  const organizationId = plan.organizationId;

  const splitMetadata = (split: 'user' | 'org'): Record<string, unknown> => ({
    ...metadata,
    split,
    fallbackOrganizationId: organizationId,
  });

  const debits: PlannedDebit[] = [];
  if (plan.userCredits.gt(0)) {
    debits.push({
      owner,
      amountCredits: plan.userCredits,
      usageRequestId: `${usageRequestId}:user`,
      metadata: splitMetadata('user'),
    });
  }
  debits.push({
    owner: { organizationId },
    actorUserId: options.actorUserId ?? owner.userId,
    amountCredits: plan.orgCredits,
    usageRequestId: `${usageRequestId}:org:${organizationId}`,
    metadata: splitMetadata('org'),
  });
  return debits;
}

export async function debitWithOrgFallback(
  options: DebitWithOrgFallbackOptions,
): Promise<DebitWithOrgFallbackResult> {
  const totalCredits = new Prisma.Decimal(
    options.amountCredits,
  ).toDecimalPlaces(LEDGER_CREDIT_SCALE);

  if (totalCredits.lte(0)) {
    return { idempotent: true, newlyChargedCredits: new Prisma.Decimal(0) };
  }

  assertUsageRequestKeyFits(options.usageRequestId);
  const primaryPool = options.fundingOrganizationId ?? undefined;

  const plan = options.replayable
    ? await resolveFundingPlan(options, totalCredits)
    : splitAgainstBalance(
        totalCredits,
        primaryPool === undefined
          ? new Prisma.Decimal(0)
          : new Prisma.Decimal(
              (await getBalance(options.owner)).balanceCredits,
            ),
        primaryPool,
      );

  const results: Array<{ idempotent: boolean }> = [];
  let newlyChargedCredits = new Prisma.Decimal(0);
  for (const debit of debitsForPlan(options, plan, totalCredits)) {
    let result: { idempotent: boolean };
    try {
      result = await debitAndMaybeAutoTopUp({
        owner: debit.owner,
        actorUserId: debit.actorUserId,
        amountCredits: debit.amountCredits,
        reason: options.reason,
        usageRequestId: debit.usageRequestId,
        metadata: debit.metadata,
      });
    } catch (error) {
      if (newlyChargedCredits.lte(0)) throw error;

      throw new DebitWithOrgFallbackPartialError(
        newlyChargedCredits,
        debit.usageRequestId,
        error,
      );
    }
    results.push(result);
    if (!result.idempotent) {
      newlyChargedCredits = newlyChargedCredits.plus(
        new Prisma.Decimal(debit.amountCredits),
      );
    }
  }
  return {
    idempotent: results.every((result) => result.idempotent),
    newlyChargedCredits,
  };
}
