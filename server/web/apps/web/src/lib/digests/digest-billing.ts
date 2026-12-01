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

/**
 * The ledger idempotency key for one digest generation attempt.
 *
 * This string is the only thing standing between a replay and a second real
 * debit: `debitWithOrgFallback` is idempotent on it, so re-running an attempt
 * with the same key cannot double-charge — and constructing a DIFFERENT key
 * for the same attempt silently can. It was previously interpolated by hand at
 * four sites across two modules, including two log statements that rebuilt the
 * literal rather than reusing the value actually passed to the ledger, so a
 * typo in one place would have produced a real duplicate charge that the
 * operator runbook then pointed at the wrong key to replay.
 *
 * Attempt-scoped on purpose: `claimDigest` increments `attempts`, so each retry
 * is a distinct chargeable unit of work rather than a replay of the last one.
 */
export function digestUsageRequestId(
  digestExternalId: string,
  attempt: number,
): string {
  // Attempts 1-5 are the deployed namespace and must never change. Shutdown
  // cancellation may grant replacement claims beyond that queue ceiling while
  // keeping the ordinal monotonic; once the decimal ordinal would widen the
  // legacy key, use a shorter prefix plus base-36 so split-debit suffixes still
  // fit the ledger's 64-character column.
  if (attempt > 9) {
    return `d:${digestExternalId}:a${attempt.toString(36)}`;
  }
  return `digest:${digestExternalId}:a${attempt}`;
}

/**
 * Stable key for one model candidate within a digest attempt.
 *
 * Candidate zero keeps the deployed legacy key. Later candidates use the
 * compact `:mN` suffix so `debitWithOrgFallback` can still append its longest
 * possible `:org:<int32>` suffix within the ledger's 64-character column.
 */
export function digestUsageRequestIdForCandidate(
  digestExternalId: string,
  attempt: number,
  candidateIndex: number,
): string {
  const primary = digestUsageRequestId(digestExternalId, attempt);
  return candidateIndex === 0 ? primary : `${primary}:m${candidateIndex + 1}`;
}

/**
 * Resolve who funds a digest.
 *
 * Scheduled organization digests always debit the organization ledger. They
 * never select a human OWNER as an implicit payer: organization configuration
 * authority does not establish consent to spend that person's credits or
 * trigger their personal auto-top-up.
 */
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
    // The requester is the payer for an on-demand organization report. Rows
    // written by an older pod during the nullable-column rollout have no safe
    // way to reconstruct that identity, so fail closed instead of silently
    // routing their charge to the scheduled organization payer.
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
  /** The payer's own wallet, which is what the credits line renders. */
  balanceCredits: number;
  /**
   * Change key over EVERY source this payer may draw on, not just the wallet.
   *
   * The request form uses this to retire a 402 rejection. Keying that on
   * `balanceCredits` alone stranded org-pool-funded requesters permanently:
   * their personal wallet sits at 0 by definition, so "the balance did not
   * move" stayed true forever and the form never re-enabled after a single
   * rejection, even once the pool was refunded. Summing the pools makes a
   * top-up anywhere in the funding chain observable.
   */
  fundingKey: number;
}

/**
 * Price every source this payer may draw on, in one pass.
 *
 * `getBalance` already materializes the lazy allotments through
 * `ensureOnDemandGrants` before it reads its snapshot, so an unattended
 * scheduled run still cannot mistake a stale zero for an empty wallet. Calling
 * `ensureOnDemandGrants` here as well re-ran the whole membership/allotment
 * resolution on every spendability check — a hot path on page renders, enqueue,
 * and the worker preflight.
 *
 * Returns the wallet balance it read so callers do not issue a second
 * `getBalance`, which would replay the RepeatableRead FIFO consumption window
 * (and mint again) for a value already in hand.
 */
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
    // Only the subject's captured organization can fund this digest. Looking at
    // any other membership would make the form report spendable for a pool the
    // debit is forbidden to reach.
    spendable: balance.balanceCredits > 0 || poolBalance > 0,
    balanceCredits: balance.balanceCredits,
    fundingKey: balance.balanceCredits + poolBalance,
  };
}

/** Boolean projection for callers that only gate on spendability. */
export async function hasSpendableCredits(
  payer: DigestPayer,
): Promise<boolean> {
  return (await readDigestSpendability(payer)).spendable;
}

/** Name the fallback pool that `debitWithOrgFallback` will actually use. */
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
  /** Stable override for a secondary model leg; primary keeps the legacy key. */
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
    // The amount this call actually moved, NOT `amountCredits`. A split whose
    // `:user` leg replayed while its `:org:<id>` leg was new reports
    // `idempotent: false`, so charging the caller the full amount again would
    // stamp `billed_credits` with the replayed leg a second time.
    return result.newlyChargedCredits.gt(0) ? result.newlyChargedCredits : null;
  }

  const result = await debitAndMaybeAutoTopUp({
    owner: input.payer.owner,
    amountCredits,
    reason: 'digest_generation',
    usageRequestId,
    metadata,
  });
  // Single-owner debit: no split exists, so `idempotent` is exact.
  return result.idempotent ? null : amountCredits;
}
