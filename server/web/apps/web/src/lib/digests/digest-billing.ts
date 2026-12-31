import type {
  DigestCadence,
  DigestSubjectType,
} from '../../../generated/client';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { AI_CREDIT_USD_PER_CREDIT } from '@/lib/billing/catalog';
import { debitAndMaybeAutoTopUp } from '@/lib/billing/debit-with-auto-top-up';
import { debitWithOrgFallback } from '@/lib/billing/debit-with-org-fallback';
import {
  creditsFromUsd,
  getBalance,
  getRawBalance,
} from '@/lib/billing/ledger-service';
import { isUserOwner, type LedgerOwner } from '@/lib/billing/ledger-types';
import { resolveScopedOrgPool } from '@/lib/llm-proxy/billing-source';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('digests/billing');

export interface DigestPayer {
  owner: LedgerOwner;
  fundingOrganizationId: number | null;
  subjectName: string | null;
}

export function digestUsageRequestId(
  digestExternalId: string,
  attempt: number,
): string {
  if (attempt > 9) {
    return `d:${digestExternalId}:a${attempt.toString(36)}`;
  }
  return `digest:${digestExternalId}:a${attempt}`;
}

export function digestUsageRequestIdForCandidate(
  digestExternalId: string,
  attempt: number,
  candidateIndex: number,
): string {
  const primary = digestUsageRequestId(digestExternalId, attempt);
  return candidateIndex === 0 ? primary : `${primary}:m${candidateIndex + 1}`;
}

export async function resolveDigestPayer(input: {
  subjectType: DigestSubjectType;
  subjectId: number;
  cadence: DigestCadence;
  requestedByUserId: number | null;
}): Promise<DigestPayer | null> {
  if (input.subjectType === 'USER') {
    return {
      owner: { userId: input.subjectId },
      fundingOrganizationId: null,
      subjectName: null,
    };
  }

  const organization = await prisma.organization.findUnique({
    where: { id: input.subjectId },
    select: { id: true, externalId: true, name: true },
  });
  if (organization === null) {
    log.error('digest payer organization was not found', {
      organizationId: input.subjectId,
    });
    return null;
  }

  if (input.cadence === 'ON_DEMAND') {
    if (input.requestedByUserId === null) {
      log.error('on-demand organization digest has no requester attribution', {
        organizationId: input.subjectId,
      });
      return null;
    }
    const membership = await prisma.organizationUser.findFirst({
      where: {
        userId: input.requestedByUserId,
        organizationId: input.subjectId,
      },
      select: { organizationId: true },
    });
    if (!membership) return null;
    const pool = await resolveScopedOrgPool(organization);
    return {
      owner: { userId: input.requestedByUserId },
      fundingOrganizationId:
        pool.status === 'eligible' ? pool.organizationId : null,
      subjectName: organization.name,
    };
  }

  return {
    owner: { organizationId: input.subjectId },
    fundingOrganizationId: null,
    subjectName: organization.name,
  };
}

export interface DigestSpendability {
  spendable: boolean;
  balanceCredits: number;
  fundingKey: number;
}

export async function readDigestSpendability(
  payer: DigestPayer,
): Promise<DigestSpendability> {
  const balance = await getBalance(payer.owner);
  const poolBalance =
    payer.fundingOrganizationId === null
      ? 0
      : await getRawBalance({
          organizationId: payer.fundingOrganizationId,
        });
  return {
    spendable: balance.balanceCredits > 0 || poolBalance > 0,
    balanceCredits: balance.balanceCredits,
    fundingKey: balance.balanceCredits + poolBalance,
  };
}

export async function hasSpendableCredits(
  payer: DigestPayer,
): Promise<boolean> {
  return (await readDigestSpendability(payer)).spendable;
}

export async function resolveDigestFundingLabel(
  payer: DigestPayer,
): Promise<string | null> {
  const organizationId = payer.fundingOrganizationId;
  if (organizationId === null) return null;
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { name: true },
  });
  return organization?.name ?? null;
}

export async function billDigest(input: {
  payer: DigestPayer;
  digestExternalId: string;
  costUsd: number;
  modelVersion: string | null;
  cadence: DigestCadence;
  attempt: number;
  subjectType: DigestSubjectType;
  subjectId: number;
  subjectName: string | null;
  periodStart: Date;
  periodEnd: Date;
  requestedByUserId: number | null;
  usageRequestId?: string;
}): Promise<Prisma.Decimal | null> {
  const amountCredits = creditsFromUsd(input.costUsd);
  if (amountCredits.lte(0)) return null;
  const usageRequestId =
    input.usageRequestId ??
    digestUsageRequestId(input.digestExternalId, input.attempt);
  const metadata = {
    digestExternalId: input.digestExternalId,
    cadence: input.cadence,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    ...(input.subjectType === 'ORGANIZATION'
      ? { organizationName: input.subjectName }
      : {}),
    periodStart: input.periodStart.toISOString(),
    periodEnd: input.periodEnd.toISOString(),
    attempt: input.attempt,
    requestedByUserId: input.requestedByUserId,
    modelVersion: input.modelVersion,
    gatewayCostUsd: input.costUsd,
    usdPerCredit: AI_CREDIT_USD_PER_CREDIT,
  };

  if (isUserOwner(input.payer.owner)) {
    const result = await debitWithOrgFallback({
      owner: input.payer.owner,
      fundingOrganizationId: input.payer.fundingOrganizationId,
      actorUserId: input.payer.owner.userId,
      amountCredits,
      reason: 'digest_generation',
      usageRequestId,
      replayable: true,
      metadata,
    });
    return result.newlyChargedCredits.gt(0) ? result.newlyChargedCredits : null;
  }

  const result = await debitAndMaybeAutoTopUp({
    owner: input.payer.owner,
    amountCredits,
    reason: 'digest_generation',
    usageRequestId,
    metadata,
  });
  return result.idempotent ? null : amountCredits;
}
