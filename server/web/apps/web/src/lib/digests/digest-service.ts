import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import {
  resolveOrgEntitlements,
  resolveUserEntitlements,
} from '@/lib/billing/entitlements';
import { DebitWithOrgFallbackPartialError } from '@/lib/billing/debit-with-org-fallback';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { loggerFor } from '@/lib/logger';
import { getModelPolicyForUser } from '@/lib/model-policy/model-policy-service';
import { resolveEnforcedSettingsForOrganization } from '@/lib/teams/team-service';
import { cadenceEnabled } from './periods';
import { isOrgDigestEligible, isUserDigestEligible } from './eligibility';
import {
  assessDigestSufficiency,
  buildDigestRollup,
  hasPrimaryWorkInPeriod,
  type DigestRollup,
} from './digest-rollup';
import {
  configuredDigestModelSelection,
  generateDeterministicDigestNarrative,
  selectDigestNarrativeModels,
  type DigestNarrative,
} from './digest-narrative';
import {
  DigestNarrativeCancelledError,
  generateDigestNarrativeWithFailover,
  type DigestNarrativeBillingLeg,
} from './digest-narrative-orchestrator';
import { encryptDigestBody } from './digest-crypto';
import { sendDigestEmail, type DigestEmailMetrics } from './digest-email';
import type { DigestJobEvent } from './job-event';
import {
  billDigest,
  digestUsageRequestIdForCandidate,
  digestUsageRequestId,
  hasSpendableCredits,
  resolveDigestPayer,
  type DigestPayer,
} from './digest-billing';
import { Prisma, type DigestCadence } from '../../../generated/client';
import {
  DELIVERY_ERROR_SEPARATOR,
  DIGEST_LAST_ERROR_MAX_CHARS,
  DIGEST_LAST_ERROR_REASON_RESERVE,
  DIGEST_NOTICE_TRANSACTION_TIMEOUT_MS,
  NARRATIVE_FALLBACK_TAG,
  digestClaimLeaseMs,
  digestMaxAttempts,
  digestMinTurns,
} from './config';

export const INSUFFICIENT_CREDITS_REASON = 'insufficient AI credits';
const log = loggerFor('digests/service');

function clockOf(dependencies: GenerateDigestDependencies): () => Date {
  return dependencies.now ?? ((): Date => new Date());
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    DIGEST_LAST_ERROR_MAX_CHARS,
  );
}

function narrativeFallbackNotice(reason: string): string {
  return `${NARRATIVE_FALLBACK_TAG} ${reason}`.slice(
    0,
    DIGEST_LAST_ERROR_MAX_CHARS - DIGEST_LAST_ERROR_REASON_RESERVE,
  );
}

function preservedNarrativeFallback(lastError: string | null): string | null {
  if (lastError === null || !lastError.startsWith(NARRATIVE_FALLBACK_TAG)) {
    return null;
  }
  const [notice] = lastError.split(DELIVERY_ERROR_SEPARATOR);
  return notice ?? null;
}

function withNarrativeNotice(lastError: string | null, reason: string): string {
  const notice = preservedNarrativeFallback(lastError);
  return notice === null
    ? reason
    : `${notice}${DELIVERY_ERROR_SEPARATOR}${reason}`.slice(
        0,
        DIGEST_LAST_ERROR_MAX_CHARS,
      );
}

function appendDeliveryError(lastError: string | null, error: unknown): string {
  return withNarrativeNotice(lastError, errorMessage(error));
}

function jsonMetrics(value: unknown): Prisma.InputJsonValue {
  const roundTripped: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return roundTripped;
}

function billingReceivables(
  value: Prisma.JsonValue | null,
): Prisma.JsonValue[] {
  if (value === null) return [];
  return Array.isArray(value) ? [...value] : [value];
}

function billingReceivableUsageRequestId(value: unknown): string | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('usageRequestId' in value) ||
    typeof value.usageRequestId !== 'string'
  ) {
    return null;
  }
  return value.usageRequestId;
}

function appendUniqueBillingReceivables(
  existing: readonly Prisma.JsonValue[],
  additions: readonly Prisma.InputJsonValue[],
): Prisma.InputJsonValue[] {
  const usageRequestIds = new Set(
    existing
      .map(billingReceivableUsageRequestId)
      .filter((value): value is string => value !== null),
  );
  const merged: unknown[] = [...existing];
  for (const addition of additions) {
    const usageRequestId = billingReceivableUsageRequestId(addition);
    if (usageRequestId !== null && usageRequestIds.has(usageRequestId)) {
      continue;
    }
    merged.push(addition);
    if (usageRequestId !== null) usageRequestIds.add(usageRequestId);
  }
  return merged.map(jsonMetrics);
}

function billingReceivableForLeg(
  leg: DigestNarrativeBillingLeg,
  usageRequestId: string,
  payer: DigestPayer,
): Prisma.InputJsonValue | null {
  if (leg.costUsd === 0) return null;
  const missingCost = leg.costUsd === null || leg.costUsd < 0;
  return jsonMetrics({
    kind: missingCost ? 'MISSING_GATEWAY_COST' : 'DEBIT',
    usageRequestId,
    costUsd: missingCost ? null : leg.costUsd,
    modelVersion: leg.modelVersion,
    inputTokens: leg.inputTokens,
    outputTokens: leg.outputTokens,
    payer: {
      owner: payer.owner,
      fundingOrganizationId: payer.fundingOrganizationId,
      subjectName: payer.subjectName,
    },
  });
}

function persistedDigestMetrics(
  metrics: DigestRollup['metrics'],
): Prisma.InputJsonValue {
  const persisted = { ...metrics };
  delete persisted.coworkDeliveryEntries;
  return jsonMetrics(persisted);
}

export interface GenerateDigestDependencies {
  signal?: AbortSignal;
  sendEmail?: typeof sendDigestEmail;
  enabled?: () => Promise<boolean>;
  now?: () => Date;
  getPolicySettings?: (
    subjectType: 'USER' | 'ORGANIZATION',
    subjectId: number,
  ) => ReturnType<typeof getModelPolicyForUser>;
  hasRecentTelemetry?: typeof hasPrimaryWorkInPeriod;
}

export interface DigestNudgeHistory {
  previouslyActive: boolean;
  lastNudgeAt: Date | null;
  latestReadyVariants: readonly ('FULL' | 'NUDGE')[];
}

export function shouldSendDigestNudge(input: {
  subjectType: 'USER' | 'ORGANIZATION';
  cadence: DigestCadence;
  now: Date;
  history: DigestNudgeHistory;
}): boolean {
  if (
    input.subjectType === 'ORGANIZATION' ||
    input.cadence === 'DAILY' ||
    input.cadence === 'ON_DEMAND'
  )
    return false;
  if (!input.history.previouslyActive) return false;
  if (
    input.history.lastNudgeAt &&
    input.now.getTime() - input.history.lastNudgeAt.getTime() <
      30 * 24 * 60 * 60 * 1000
  )
    return false;
  return !(
    input.history.latestReadyVariants.length >= 2 &&
    input.history.latestReadyVariants
      .slice(0, 2)
      .every((value) => value === 'NUDGE')
  );
}

async function stillDeliverable(
  digest: {
    subjectType: 'USER' | 'ORGANIZATION';
    cadence: DigestCadence;
  },
  subjectId: number,
): Promise<string | null> {
  const [preference, live] = await Promise.all([
    prisma.digestPreference.findFirst({
      where:
        digest.subjectType === 'USER'
          ? { userId: subjectId }
          : { organizationId: subjectId },
      select: { daily: true, weekly: true, monthly: true },
    }),
    digest.subjectType === 'USER'
      ? prisma.user.findFirst({
          where: {
            id: subjectId,
            status: 'ACTIVE',
            isServiceAccount: false,
            isAnonymous: false,
          },
          select: { id: true },
        })
      : prisma.organization.findFirst({
          where: { id: subjectId, deletedAt: null, personalOwnerUserId: null },
          select: { id: true },
        }),
  ]);
  if (!live) return 'subject is no longer active';
  if (!cadenceEnabled(digest.cadence, preference))
    return 'cadence disabled for this subject';
  return null;
}

function subjectWhere(
  subjectType: 'USER' | 'ORGANIZATION',
  subjectId: number,
): { userId: number } | { organizationId: number } {
  return subjectType === 'USER'
    ? { userId: subjectId }
    : { organizationId: subjectId };
}

async function nudgeHistory(
  digest: {
    id: number;
    subjectType: 'USER' | 'ORGANIZATION';
    userId: number | null;
    organizationId: number | null;
    periodStart: Date;
  },
  subjectId: number,
  now: Date,
  hasRecentTelemetry: typeof hasPrimaryWorkInPeriod,
) {
  const where = subjectWhere(digest.subjectType, subjectId);
  const activityCutoff = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  const [priorFull, recentNudge, latestReady] = await Promise.all([
    prisma.digest.findFirst({
      where: {
        ...where,
        id: { not: digest.id },
        status: 'READY',
        variant: 'FULL',
        periodEnd: { gte: activityCutoff, lte: digest.periodStart },
      },
      select: { periodStart: true, periodEnd: true },
      orderBy: { periodEnd: 'desc' },
    }),
    prisma.digest.findFirst({
      where: {
        ...where,
        id: { not: digest.id },
        variant: 'NUDGE',
        emailedAt: { gte: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) },
      },
      select: { emailedAt: true },
      orderBy: { emailedAt: 'desc' },
    }),
    prisma.digest.findMany({
      where: {
        ...where,
        id: { not: digest.id },
        status: 'READY',
        emailedAt: { not: null },
      },
      select: { variant: true },
      orderBy: { periodStart: 'desc' },
      take: 2,
    }),
  ]);
  const recentTelemetry = priorFull
    ? false
    : await hasRecentTelemetry({
        subjectType: digest.subjectType,
        subjectId,
        periodStart: activityCutoff,
        periodEnd: digest.periodStart,
      });
  return {
    history: {
      previouslyActive: Boolean(priorFull) || recentTelemetry,
      lastNudgeAt: recentNudge?.emailedAt ?? null,
      latestReadyVariants: latestReady.map((row) => row.variant),
    },
    priorFull,
  };
}

function nudgeNarrative(
  priorFull: {
    periodStart: Date;
    periodEnd: Date;
  } | null,
): Pick<DigestNarrative, 'headline' | 'executiveSummaryMarkdown'> {
  const previous = priorFull
    ? ` Your last full digest covered ${priorFull.periodStart.toISOString().slice(0, 10)} through ${new Date(priorFull.periodEnd.getTime() - 1).toISOString().slice(0, 10)}.`
    : '';
  return {
    headline: 'A quiet period — ready when you are',
    executiveSummaryMarkdown: `Not much landed in this period.${previous} Start a new task when you are ready to build momentum again.`,
  };
}

async function sendInsufficientCreditsNotice(input: {
  digest: {
    id: number;
    externalId: string;
    shareSlug: string;
    subjectType: 'USER' | 'ORGANIZATION';
    cadence: DigestCadence;
    periodStart: Date;
    periodEnd: Date;
    attempts: number;
  };
  token: string;
  subjectId: number;
  subjectExternalId: string;
  subjectName: string | null;
  now: Date;
  sendEmail: typeof sendDigestEmail;
}): Promise<void> {
  const subscription = await prisma.billingSubscription.findFirst({
    where: {
      billingAccount:
        input.digest.subjectType === 'USER'
          ? { userId: input.subjectId }
          : { organizationId: input.subjectId },
      status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] },
      currentPeriodStart: { not: null, lte: input.now },
      OR: [{ currentPeriodEnd: null }, { currentPeriodEnd: { gt: input.now } }],
    },
    select: { currentPeriodStart: true },
    orderBy: { currentPeriodStart: 'desc' },
  });
  const windowStart =
    subscription?.currentPeriodStart ??
    new Date(input.now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const noticeLockKey = [
    'digest-insufficient-credits',
    input.digest.subjectType,
    input.subjectId,
    subscription?.currentPeriodStart?.toISOString() ?? 'rolling-30d',
  ].join(':');
  try {
    const sent = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${noticeLockKey}, 0))`;
        const alreadyNotified = await tx.digest.findFirst({
          where: {
            ...subjectWhere(input.digest.subjectType, input.subjectId),
            status: 'SKIPPED_INELIGIBLE',
            lastError: INSUFFICIENT_CREDITS_REASON,
            emailedAt: { gte: windowStart },
          },
          select: { id: true, emailedAt: true },
          orderBy: { emailedAt: 'desc' },
        });
        let shouldSend = true;
        if (alreadyNotified?.emailedAt) {
          const recoveredSinceNotice = await tx.digest.findFirst({
            where: {
              ...subjectWhere(input.digest.subjectType, input.subjectId),
              id: { not: input.digest.id },
              status: 'READY',
              billedAt: { gt: alreadyNotified.emailedAt },
            },
            select: { id: true },
          });
          shouldSend = recoveredSinceNotice !== null;
        }

        if (shouldSend) {
          await input.sendEmail(
            {
              externalId: input.digest.externalId,
              shareSlug: input.digest.shareSlug,
              subjectType: input.digest.subjectType,
              subjectId: input.subjectId,
              subjectExternalId: input.subjectExternalId,
              subjectName: input.subjectName,
              cadence: input.digest.cadence,
              periodStart: input.digest.periodStart,
              periodEnd: input.digest.periodEnd,
              headline: "You're out of credits",
              executiveSummaryMarkdown:
                'Your Work Digest resumes once you buy credits.',
              variant: 'INSUFFICIENT_CREDITS',
              metrics: {
                turnTotals: { turnCount: 0, totalCostUsd: null },
                worktreeCount: 0,
                mergedPullRequestCount: 0,
                mergedPullRequests: [],
                planCount: 0,
                contributors: [],
                previousPeriod: null,
              },
            },
            tx,
          );
        }
        const completed = await tx.digest.updateMany({
          where: {
            id: input.digest.id,
            status: 'GENERATING',
            claimToken: input.token,
            emailedAt: null,
          },
          data: {
            status: 'SKIPPED_INELIGIBLE',
            generationClaimedAt: null,
            emailClaimedAt: null,
            claimToken: null,
            lastError: INSUFFICIENT_CREDITS_REASON,
            emailedAt: shouldSend ? input.now : null,
          },
        });
        if (completed.count === 0) {
          throw new Error('Digest notice completion marker was not recorded');
        }
        return shouldSend;
      },
      { timeout: DIGEST_NOTICE_TRANSACTION_TIMEOUT_MS, maxWait: 5_000 },
    );
    if (!sent) return;
  } catch (error) {
    const exhausted = input.digest.attempts >= digestMaxAttempts();
    const released = await updateClaimed(input.digest.id, input.token, {
      status: exhausted ? 'FAILED' : 'PENDING',
      generationClaimedAt: null,
      claimToken: null,
      emailedAt: null,
      ...(exhausted
        ? { requeueRequestedAt: null }
        : { enqueuedAt: null, requeueRequestedAt: input.now }),
      lastError: 'insufficient-credits notice publication failed',
    });
    log.error('failed to send digest insufficient-credits notice', {
      digestExternalId: input.digest.externalId,
      error,
    });
    if (!released) throw new DigestClaimLostError(input.digest.externalId);
  }
}

export { isOrgDigestEligible, isUserDigestEligible };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storedOptionalMetric(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Digest READY row has invalid ${label}`);
  }
  return value;
}

function storedEmailMetrics(value: unknown): DigestEmailMetrics {
  if (!isRecord(value)) {
    throw new Error('Digest READY row has invalid metrics');
  }
  const {
    turnTotals,
    worktreeCount,
    planCount,
    mergedPullRequestCount,
    mergedPullRequests,
  } = value;
  const { contributors } = value;
  const previousPeriod = value.previousPeriod;
  if (
    !isRecord(turnTotals) ||
    typeof turnTotals.turnCount !== 'number' ||
    typeof worktreeCount !== 'number' ||
    typeof planCount !== 'number' ||
    !Array.isArray(mergedPullRequests) ||
    !Array.isArray(contributors)
  ) {
    throw new Error('Digest READY row has invalid metrics');
  }
  if (
    previousPeriod !== undefined &&
    previousPeriod !== null &&
    !isRecord(previousPeriod)
  ) {
    throw new Error('Digest READY row has invalid previous-period metrics');
  }
  return {
    turnTotals: {
      turnCount: turnTotals.turnCount,
      totalCostUsd: storedOptionalMetric(turnTotals.totalCostUsd, 'total cost'),
    },
    worktreeCount,
    planCount,
    mergedPullRequestCount:
      storedOptionalMetric(
        mergedPullRequestCount,
        'merged pull request count',
      ) ?? mergedPullRequests.length,
    mergedPullRequests,
    contributors,
    previousPeriod:
      previousPeriod === undefined || previousPeriod === null
        ? null
        : {
            turnCount: storedOptionalMetric(
              previousPeriod.turnCount,
              'previous turn count',
            ),
            totalCostUsd: storedOptionalMetric(
              previousPeriod.totalCostUsd,
              'previous total cost',
            ),
            worktreeCount: storedOptionalMetric(
              previousPeriod.worktreeCount,
              'previous worktree count',
            ),
            planCount: storedOptionalMetric(
              previousPeriod.planCount,
              'previous plan count',
            ),
            mergedPullRequestCount: storedOptionalMetric(
              previousPeriod.mergedPullRequestCount,
              'previous merged pull request count',
            ),
          },
  };
}

async function markIneligible(
  digest: { id: number; status: string; lastError: string | null },
  token: string,
  reason: string,
): Promise<void> {
  if (digest.status === 'READY') {
    await updateClaimed(digest.id, token, {
      emailClaimedAt: null,
      claimToken: null,
      lastError: withNarrativeNotice(digest.lastError, reason),
    });
    return;
  }
  await updateClaimed(digest.id, token, {
    status: 'SKIPPED_INELIGIBLE',
    generationClaimedAt: null,
    emailClaimedAt: null,
    claimToken: null,
    lastError: reason,
  });
}

type DigestClaimOutcome =
  | {
      status: 'claimed';
      phase: 'generate' | 'email';
      token: string;
    }
  | { status: 'busy'; phase: 'generate' | 'email' }
  | { status: 'ignored' };

async function updateClaimed(
  digestId: number,
  token: string,
  data: Prisma.DigestUpdateManyMutationInput,
): Promise<boolean> {
  const updated = await prisma.digest.updateMany({
    where: { id: digestId, claimToken: token },
    data,
  });
  return updated.count > 0;
}

class DigestClaimLostError extends Error {
  constructor(digestExternalId: string) {
    super(
      `Digest claim for ${digestExternalId} was reclaimed by another worker`,
    );
    this.name = 'DigestClaimLostError';
  }
}

async function claimDigest(
  digestExternalId: string,
  now: Date,
  maxAttempts: number,
  leaseMs: number,
): Promise<DigestClaimOutcome> {
  const staleBefore = new Date(now.getTime() - leaseMs);
  const token = randomUUID();

  const claimedForGeneration = await prisma.digest.updateMany({
    where: {
      externalId: digestExternalId,
      OR: [
        { status: 'PENDING', attempts: { lt: maxAttempts } },
        { status: 'PENDING', requeueRequestedAt: { not: null } },
        {
          status: 'GENERATING',
          attempts: { lt: maxAttempts },
          OR: [
            { generationClaimedAt: null },
            { generationClaimedAt: { lt: staleBefore } },
          ],
        },
      ],
    },
    data: {
      status: 'GENERATING',
      generationClaimedAt: now,
      claimToken: token,
      attempts: { increment: 1 },
      lastError: null,
      requeueRequestedAt: null,
    },
  });
  if (claimedForGeneration.count > 0) {
    return { status: 'claimed', phase: 'generate', token };
  }

  const claimedForEmail = await prisma.digest.updateMany({
    where: {
      externalId: digestExternalId,
      status: 'READY',
      emailedAt: null,
      emailAttempts: { lt: maxAttempts },
      OR: [{ emailClaimedAt: null }, { emailClaimedAt: { lt: staleBefore } }],
    },
    data: {
      emailClaimedAt: now,
      claimToken: token,
      emailAttempts: { increment: 1 },
    },
  });
  if (claimedForEmail.count > 0) {
    return { status: 'claimed', phase: 'email', token };
  }

  const current = await prisma.digest.findUnique({
    where: { externalId: digestExternalId },
    select: {
      status: true,
      attempts: true,
      generationClaimedAt: true,
      emailedAt: true,
      emailAttempts: true,
      emailClaimedAt: true,
      requeueRequestedAt: true,
    },
  });
  if (!current) return { status: 'ignored' };
  if (
    (current.status === 'PENDING' &&
      (current.attempts < maxAttempts ||
        current.requeueRequestedAt !== null)) ||
    (current.attempts < maxAttempts &&
      current.status === 'GENERATING' &&
      current.generationClaimedAt !== null &&
      current.generationClaimedAt >= staleBefore)
  ) {
    return { status: 'busy', phase: 'generate' };
  }
  if (
    current.status === 'READY' &&
    current.emailedAt === null &&
    current.emailAttempts < maxAttempts &&
    current.emailClaimedAt !== null &&
    current.emailClaimedAt >= staleBefore
  ) {
    return { status: 'busy', phase: 'email' };
  }
  return { status: 'ignored' };
}

async function claimGeneratedDigestForEmail(
  digestId: number,
  token: string,
  now: Date,
  leaseMs: number,
): Promise<boolean> {
  const staleBefore = new Date(now.getTime() - leaseMs);
  const claimed = await prisma.digest.updateMany({
    where: {
      id: digestId,
      claimToken: token,
      emailedAt: null,
      OR: [{ emailClaimedAt: null }, { emailClaimedAt: { lt: staleBefore } }],
    },
    data: { emailClaimedAt: now, emailAttempts: { increment: 1 } },
  });
  return claimed.count > 0;
}

export async function generateDigest(
  event: DigestJobEvent,
  dependencies: GenerateDigestDependencies = {},
): Promise<
  | 'disabled'
  | 'busy'
  | 'ignored'
  | 'skipped_ineligible'
  | 'skipped_empty'
  | 'ready'
> {
  if (!(await (dependencies.enabled ?? isDigestsEnabled)('digest-generate'))) {
    await prisma.digest.updateMany({
      where: { externalId: event.digestExternalId, status: 'PENDING' },
      data: { enqueuedAt: null, requeueRequestedAt: clockOf(dependencies)() },
    });
    return 'disabled';
  }

  const clock = dependencies.now ?? (() => new Date());
  const leaseMs = digestClaimLeaseMs();
  const claim = await claimDigest(
    event.digestExternalId,
    clock(),
    digestMaxAttempts(),
    leaseMs,
  );
  if (claim.status === 'busy') return 'busy';
  if (claim.status === 'ignored') return 'ignored';
  const { token } = claim;
  const emailOnlyRetry = claim.phase === 'email';
  let cancellationSettlementError: unknown;
  let cancellationSettlementReceivables: Prisma.InputJsonValue[] = [];

  try {
    const digest = await prisma.digest.findUnique({
      where: { externalId: event.digestExternalId },
      include: {
        user: {
          select: {
            externalId: true,
            name: true,
            status: true,
            isServiceAccount: true,
            isAnonymous: true,
          },
        },
        organization: {
          select: { externalId: true, name: true, deletedAt: true },
        },
      },
    });
    if (!digest) return 'ignored';
    const preference = await prisma.digestPreference.findFirst({
      where:
        digest.subjectType === 'USER'
          ? { userId: digest.userId }
          : { organizationId: digest.organizationId },
      select: { daily: true, weekly: true, monthly: true },
    });
    const subject =
      digest.subjectType === 'USER' ? digest.user : digest.organization;
    const subjectId = digest.userId ?? digest.organizationId;
    if (!subject || !subjectId || !cadenceEnabled(digest.cadence, preference)) {
      await markIneligible(digest, token, 'cadence disabled for this subject');
      return 'skipped_ineligible';
    }

    const subjectRetired =
      digest.subjectType === 'USER'
        ? digest.user !== null &&
          (digest.user.status !== 'ACTIVE' ||
            digest.user.isServiceAccount ||
            digest.user.isAnonymous)
        : digest.organization !== null &&
          digest.organization.deletedAt !== null;
    if (subjectRetired) {
      await markIneligible(digest, token, 'subject is no longer active');
      return 'skipped_ineligible';
    }

    const eligible =
      digest.subjectType === 'USER'
        ? isUserDigestEligible(
            await resolveUserEntitlements(subject.externalId),
          )
        : isOrgDigestEligible(await resolveOrgEntitlements(subject.externalId));
    if (!eligible) {
      await markIneligible(digest, token, 'subject is not entitled to digests');
      return 'skipped_ineligible';
    }

    if (emailOnlyRetry) {
      if (!digest.headline || !digest.executiveSummaryMarkdown) {
        throw new Error('Digest READY row is missing email content');
      }
      await (dependencies.sendEmail ?? sendDigestEmail)({
        externalId: digest.externalId,
        shareSlug: digest.shareSlug,
        subjectType: digest.subjectType,
        subjectId,
        subjectExternalId: subject.externalId,
        subjectName: subject.name,
        cadence: digest.cadence,
        periodStart: digest.periodStart,
        periodEnd: digest.periodEnd,
        headline: digest.headline,
        executiveSummaryMarkdown: digest.executiveSummaryMarkdown,
        variant: digest.variant,
        metrics: storedEmailMetrics(digest.metrics),
      });
      if (
        !(await updateClaimed(digest.id, token, {
          emailedAt: clock(),
          emailClaimedAt: null,
          claimToken: null,
          lastError: preservedNarrativeFallback(digest.lastError),
        }))
      ) {
        throw new DigestClaimLostError(event.digestExternalId);
      }
      return 'ready';
    }

    const payer = await resolveDigestPayer({
      subjectType: digest.subjectType,
      subjectId,
      cadence: digest.cadence,
      requestedByUserId: digest.requestedByUserId,
    });

    if (payer === null) {
      await markIneligible(
        digest,
        token,
        digest.cadence === 'ON_DEMAND'
          ? 'on-demand digest is missing requester attribution'
          : 'digest payer could not be resolved',
      );
      return 'skipped_ineligible';
    }

    const refuseForCredits = async (): Promise<'skipped_ineligible'> => {
      const now = clock();
      await sendInsufficientCreditsNotice({
        digest,
        token,
        subjectId,
        subjectExternalId: subject.externalId,
        subjectName: subject.name,
        now,
        sendEmail: dependencies.sendEmail ?? sendDigestEmail,
      });
      return 'skipped_ineligible';
    };

    const generatedAt = clock();
    const rollup = await buildDigestRollup({
      cadence: digest.cadence,
      subjectType: digest.subjectType,
      subjectId,
      periodStart: digest.periodStart,
      periodEnd: digest.periodEnd,
      generatedAt,
    });
    const sufficiency = assessDigestSufficiency(rollup, {
      minTurns: digestMinTurns(),
    });
    if (sufficiency !== 'sufficient') {
      const now = clock();
      const { history, priorFull } = await nudgeHistory(
        digest,
        subjectId,
        now,
        dependencies.hasRecentTelemetry ?? hasPrimaryWorkInPeriod,
      );
      if (
        !shouldSendDigestNudge({
          subjectType: digest.subjectType,
          cadence: digest.cadence,
          now,
          history,
        })
      ) {
        await updateClaimed(digest.id, token, {
          status: 'SKIPPED_EMPTY',
          generationClaimedAt: null,
          claimToken: null,
          metrics: persistedDigestMetrics(rollup.metrics),
        });
        return 'skipped_empty';
      }
      const nudge = nudgeNarrative(priorFull);
      if (
        !(await updateClaimed(digest.id, token, {
          status: 'READY',
          variant: 'NUDGE',
          headline: nudge.headline,
          executiveSummaryMarkdown: nudge.executiveSummaryMarkdown,
          encryptedBody: null,
          keyVersion: null,
          metrics: persistedDigestMetrics(rollup.metrics),
          model: null,
          inputTokens: BigInt(0),
          outputTokens: BigInt(0),
          generationClaimedAt: null,
        }))
      ) {
        throw new DigestClaimLostError(event.digestExternalId);
      }
      const staleNudgeReason = await stillDeliverable(digest, subjectId);
      if (staleNudgeReason !== null) {
        await updateClaimed(digest.id, token, {
          emailClaimedAt: null,
          claimToken: null,
          lastError: staleNudgeReason,
        });
        return 'ready';
      }
      if (
        !(await claimGeneratedDigestForEmail(digest.id, token, now, leaseMs))
      ) {
        return 'ready';
      }
      await (dependencies.sendEmail ?? sendDigestEmail)({
        externalId: digest.externalId,
        shareSlug: digest.shareSlug,
        subjectType: digest.subjectType,
        subjectId,
        subjectExternalId: subject.externalId,
        subjectName: subject.name,
        cadence: digest.cadence,
        periodStart: digest.periodStart,
        periodEnd: digest.periodEnd,
        headline: nudge.headline,
        executiveSummaryMarkdown: nudge.executiveSummaryMarkdown,
        variant: 'NUDGE',
        metrics: rollup.metrics,
      });
      if (
        !(await updateClaimed(digest.id, token, {
          emailedAt: now,
          emailClaimedAt: null,
          claimToken: null,
          lastError: null,
        }))
      ) {
        throw new DigestClaimLostError(event.digestExternalId);
      }
      return 'ready';
    }

    const narrativeInput = {
      subjectType: digest.subjectType,
      cadence: digest.cadence,
      periodStart: digest.periodStart,
      periodEnd: digest.periodEnd,
      generatedAt,
      rollup,
    };
    const policySettings = dependencies.getPolicySettings
      ? await dependencies.getPolicySettings(digest.subjectType, subjectId)
      : digest.subjectType === 'USER'
        ? await getModelPolicyForUser(subjectId)
        : await resolveEnforcedSettingsForOrganization(subjectId);
    const models = selectDigestNarrativeModels(
      policySettings,
      configuredDigestModelSelection(),
    );
    if (models.length > 0 && !(await hasSpendableCredits(payer))) {
      return await refuseForCredits();
    }

    let narrative: DigestNarrative;
    let narrativeFallbackError: string | null = null;
    let billingLegs: Awaited<
      ReturnType<typeof generateDigestNarrativeWithFailover>
    >['billingLegs'] = [];
    const priorBillingReceivables = billingReceivables(digest.billingPending);
    const settleCancellationBillingLegs = async (
      legs: readonly DigestNarrativeBillingLeg[],
    ): Promise<void> => {
      let chargedCredits: Awaited<ReturnType<typeof billDigest>> = null;
      const unsettledReceivables: Prisma.InputJsonValue[] = [];
      const settledUsageRequestIds = new Set<string>();
      let debitAttempted = false;
      let everyDebitSettled = true;

      for (const leg of legs) {
        const usageRequestId = digestUsageRequestIdForCandidate(
          digest.externalId,
          digest.attempts,
          leg.candidateIndex,
        );
        const receivable = billingReceivableForLeg(leg, usageRequestId, payer);
        if (receivable !== null) unsettledReceivables.push(receivable);
        if (receivable !== null) {
          if (
            !(await updateClaimed(digest.id, token, {
              billingPending: jsonMetrics([
                ...priorBillingReceivables,
                ...unsettledReceivables,
              ]),
            }))
          ) {
            throw new DigestClaimLostError(event.digestExternalId);
          }
        }
        if (leg.costUsd === null || leg.costUsd < 0) {
          log.warn(
            'cancelled digest gateway response omitted cost; skipping debit',
            {
              digestExternalId: digest.externalId,
              attempt: digest.attempts,
              candidateIndex: leg.candidateIndex,
              modelVersion: leg.modelVersion,
              reportedCostUsd: leg.costUsd,
            },
          );
          continue;
        }
        if (leg.costUsd === 0) continue;

        debitAttempted = true;
        try {
          const debit = await billDigest({
            payer,
            digestExternalId: digest.externalId,
            costUsd: leg.costUsd,
            modelVersion: leg.modelVersion,
            cadence: digest.cadence,
            attempt: digest.attempts,
            subjectType: digest.subjectType,
            subjectId,
            subjectName: payer.subjectName,
            periodStart: digest.periodStart,
            periodEnd: digest.periodEnd,
            requestedByUserId: digest.requestedByUserId,
            usageRequestId,
          });
          if (debit !== null) {
            chargedCredits =
              chargedCredits === null ? debit : chargedCredits.plus(debit);
          }
          settledUsageRequestIds.add(usageRequestId);
        } catch (error) {
          everyDebitSettled = false;
          if (
            error instanceof DebitWithOrgFallbackPartialError &&
            error.creditsAlreadyCharged.gt(0)
          ) {
            chargedCredits =
              chargedCredits === null
                ? error.creditsAlreadyCharged
                : chargedCredits.plus(error.creditsAlreadyCharged);
          }
          log.error(
            'cancelled digest debit failed; retaining billing receivable',
            {
              digestExternalId: digest.externalId,
              attempt: digest.attempts,
              usageRequestId,
              outstandingCostUsd: leg.costUsd,
              modelVersion: leg.modelVersion,
              partiallyChargedCredits:
                error instanceof DebitWithOrgFallbackPartialError
                  ? error.creditsAlreadyCharged.toString()
                  : undefined,
              failedLegUsageRequestId:
                error instanceof DebitWithOrgFallbackPartialError
                  ? error.failedUsageRequestId
                  : undefined,
              error,
            },
          );
        }
      }

      const remainingReceivables = unsettledReceivables.filter((value) => {
        if (
          typeof value !== 'object' ||
          value === null ||
          Array.isArray(value)
        ) {
          return true;
        }
        if (!('usageRequestId' in value)) return true;
        return (
          typeof value.usageRequestId !== 'string' ||
          !settledUsageRequestIds.has(value.usageRequestId)
        );
      });
      if (
        !debitAttempted &&
        chargedCredits === null &&
        unsettledReceivables.length === 0
      ) {
        return;
      }
      const billingUpdate: Prisma.DigestUpdateManyMutationInput = {
        billingPending:
          priorBillingReceivables.length + remainingReceivables.length === 0
            ? Prisma.DbNull
            : jsonMetrics([
                ...priorBillingReceivables,
                ...remainingReceivables,
              ]),
        ...(debitAttempted && everyDebitSettled ? { billedAt: clock() } : {}),
        ...(chargedCredits === null
          ? {}
          : {
              billedCredits:
                digest.billedCredits === null
                  ? chargedCredits
                  : digest.billedCredits.plus(chargedCredits),
            }),
      };
      if (!(await updateClaimed(digest.id, token, billingUpdate))) {
        log.error(
          'digest claim lost after cancelled usage debit committed; charge is orphaned',
          {
            digestExternalId: digest.externalId,
            attempt: digest.attempts,
            usageRequestIds: legs.map((leg) =>
              digestUsageRequestIdForCandidate(
                digest.externalId,
                digest.attempts,
                leg.candidateIndex,
              ),
            ),
            orphanedCredits: chargedCredits?.toString(),
          },
        );
        throw new DigestClaimLostError(event.digestExternalId);
      }
    };
    if (models.length > 0) {
      let outcome: Awaited<
        ReturnType<typeof generateDigestNarrativeWithFailover>
      >;
      try {
        outcome = await generateDigestNarrativeWithFailover(
          narrativeInput,
          models,
          {
            signal: dependencies.signal,
            digestExternalId: digest.externalId,
            rowAttempt: digest.attempts,
          },
        );
      } catch (error) {
        if (
          error instanceof DigestNarrativeCancelledError &&
          error.billingLegs.length > 0
        ) {
          cancellationSettlementReceivables = error.billingLegs
            .map((leg) =>
              billingReceivableForLeg(
                leg,
                digestUsageRequestIdForCandidate(
                  digest.externalId,
                  digest.attempts,
                  leg.candidateIndex,
                ),
                payer,
              ),
            )
            .filter((value): value is Prisma.InputJsonValue => value !== null);
          try {
            await settleCancellationBillingLegs(error.billingLegs);
          } catch (settlementError) {
            cancellationSettlementError = settlementError;
            log.error(
              'cancelled digest billing settlement failed; retaining receivables while releasing claim',
              {
                digestExternalId: digest.externalId,
                attempt: digest.attempts,
                usageRequestIds: cancellationSettlementReceivables
                  .map(billingReceivableUsageRequestId)
                  .filter((value): value is string => value !== null),
                error: settlementError,
              },
            );
          }
        }
        throw error;
      }
      narrative = outcome.narrative;
      billingLegs = outcome.billingLegs;
      const degradation =
        outcome.fallbackReason ?? outcome.degradedReason ?? null;
      if (degradation !== null) {
        narrativeFallbackError = narrativeFallbackNotice(degradation);
      }
    } else {
      narrative = generateDeterministicDigestNarrative(narrativeInput, {
        enumerateAll: true,
      });
    }
    let chargedCredits: Awaited<ReturnType<typeof billDigest>> = null;
    const unsettledReceivables: Prisma.InputJsonValue[] = [];
    const settledUsageRequestIds = new Set<string>();
    let debitAttempted = false;
    let everyDebitSettled = true;

    for (const leg of billingLegs) {
      const usageRequestId = digestUsageRequestIdForCandidate(
        digest.externalId,
        digest.attempts,
        leg.candidateIndex,
      );
      if (leg.costUsd === null || leg.costUsd < 0) {
        log.warn('digest gateway response omitted cost; skipping debit', {
          digestExternalId: digest.externalId,
          attempt: digest.attempts,
          candidateIndex: leg.candidateIndex,
          modelVersion: leg.modelVersion,
          reportedCostUsd: leg.costUsd,
        });
        const receivable = billingReceivableForLeg(leg, usageRequestId, payer);
        if (receivable !== null) unsettledReceivables.push(receivable);
        if (
          !(await updateClaimed(digest.id, token, {
            billingPending: jsonMetrics([
              ...priorBillingReceivables,
              ...unsettledReceivables,
            ]),
          }))
        ) {
          throw new DigestClaimLostError(event.digestExternalId);
        }
        continue;
      }
      if (leg.costUsd === 0) continue;

      debitAttempted = true;
      const receivable = billingReceivableForLeg(leg, usageRequestId, payer);
      if (receivable !== null) unsettledReceivables.push(receivable);
      if (
        !(await updateClaimed(digest.id, token, {
          billingPending: jsonMetrics([
            ...priorBillingReceivables,
            ...unsettledReceivables,
          ]),
        }))
      ) {
        throw new DigestClaimLostError(event.digestExternalId);
      }
      try {
        const debit = await billDigest({
          payer,
          digestExternalId: digest.externalId,
          costUsd: leg.costUsd,
          modelVersion: leg.modelVersion,
          cadence: digest.cadence,
          attempt: digest.attempts,
          subjectType: digest.subjectType,
          subjectId,
          subjectName: payer.subjectName,
          periodStart: digest.periodStart,
          periodEnd: digest.periodEnd,
          requestedByUserId: digest.requestedByUserId,
          usageRequestId,
        });
        if (debit !== null) {
          chargedCredits =
            chargedCredits === null ? debit : chargedCredits.plus(debit);
        }
        settledUsageRequestIds.add(usageRequestId);
      } catch (error) {
        everyDebitSettled = false;
        if (error instanceof DebitWithOrgFallbackPartialError) {
          if (error.creditsAlreadyCharged.gt(0)) {
            chargedCredits =
              chargedCredits === null
                ? error.creditsAlreadyCharged
                : chargedCredits.plus(error.creditsAlreadyCharged);
          }
        }
        log.error('digest debit failed; delivering generated report', {
          digestExternalId: digest.externalId,
          attempt: digest.attempts,
          usageRequestId,
          outstandingCostUsd: leg.costUsd,
          modelVersion: leg.modelVersion,
          subjectType: digest.subjectType,
          subjectId,
          requestedByUserId: digest.requestedByUserId,
          partiallyChargedCredits:
            error instanceof DebitWithOrgFallbackPartialError
              ? error.creditsAlreadyCharged.toString()
              : undefined,
          failedLegUsageRequestId:
            error instanceof DebitWithOrgFallbackPartialError
              ? error.failedUsageRequestId
              : undefined,
          error,
        });
      }
    }

    const remainingReceivables = unsettledReceivables.filter((value) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return true;
      }
      if (!('usageRequestId' in value)) return true;
      const usageRequestId = value.usageRequestId;
      return (
        typeof usageRequestId !== 'string' ||
        !settledUsageRequestIds.has(usageRequestId)
      );
    });
    if (
      debitAttempted ||
      chargedCredits !== null ||
      unsettledReceivables.length > 0
    ) {
      const billingUpdate: Prisma.DigestUpdateManyMutationInput = {
        billingPending:
          priorBillingReceivables.length + remainingReceivables.length === 0
            ? Prisma.DbNull
            : jsonMetrics([
                ...priorBillingReceivables,
                ...remainingReceivables,
              ]),
        ...(debitAttempted && everyDebitSettled
          ? {
              billedAt: clock(),
            }
          : {}),
        ...(chargedCredits !== null
          ? {
              billedCredits:
                digest.billedCredits === null
                  ? chargedCredits
                  : digest.billedCredits.plus(chargedCredits),
            }
          : {}),
      };
      if (!(await updateClaimed(digest.id, token, billingUpdate))) {
        log.error(
          'digest claim lost after debit committed; charge is orphaned',
          {
            digestExternalId: digest.externalId,
            attempt: digest.attempts,
            usageRequestIds: billingLegs.map((leg) =>
              digestUsageRequestIdForCandidate(
                digest.externalId,
                digest.attempts,
                leg.candidateIndex,
              ),
            ),
            orphanedCredits: chargedCredits?.toString(),
            gatewayCostUsd: narrative.costUsd,
          },
        );
        throw new DigestClaimLostError(event.digestExternalId);
      }
    }
    const encrypted = encryptDigestBody(
      narrative.bodyMarkdown,
      digest.externalId,
      digest.subjectType,
      subjectId,
    );
    if (
      !(await updateClaimed(digest.id, token, {
        headline: narrative.headline,
        executiveSummaryMarkdown: narrative.executiveSummaryMarkdown,
        encryptedBody: encrypted.envelope,
        keyVersion: encrypted.keyVersion,
        metrics: persistedDigestMetrics(rollup.metrics),
        model: narrative.model,
        inputTokens: BigInt(narrative.inputTokens),
        outputTokens: BigInt(narrative.outputTokens),
        status: 'READY',
        lastError: narrativeFallbackError,
        generationClaimedAt: null,
      }))
    ) {
      throw new DigestClaimLostError(event.digestExternalId);
    }
    const staleReason = await stillDeliverable(digest, subjectId);
    if (staleReason !== null) {
      await updateClaimed(digest.id, token, {
        emailClaimedAt: null,
        claimToken: null,
        lastError: withNarrativeNotice(narrativeFallbackError, staleReason),
      });
      return 'ready';
    }
    if (
      !(await claimGeneratedDigestForEmail(digest.id, token, clock(), leaseMs))
    ) {
      return 'ready';
    }
    await (dependencies.sendEmail ?? sendDigestEmail)({
      externalId: digest.externalId,
      shareSlug: digest.shareSlug,
      subjectType: digest.subjectType,
      subjectId,
      subjectExternalId: subject.externalId,
      subjectName: subject.name,
      cadence: digest.cadence,
      periodStart: digest.periodStart,
      periodEnd: digest.periodEnd,
      headline: narrative.headline,
      executiveSummaryMarkdown: narrative.executiveSummaryMarkdown,
      variant: 'FULL',
      metrics: rollup.metrics,
    });
    if (
      !(await updateClaimed(digest.id, token, {
        emailedAt: clock(),
        emailClaimedAt: null,
        claimToken: null,
        lastError: narrativeFallbackError,
      }))
    ) {
      throw new DigestClaimLostError(event.digestExternalId);
    }
    return 'ready';
  } catch (error) {
    const current = await prisma.digest.findUnique({
      where: { externalId: event.digestExternalId },
      select: {
        id: true,
        attempts: true,
        status: true,
        lastError: true,
        billedCredits: true,
        billingPending: true,
      },
    });
    if (
      current &&
      (current.status === 'GENERATING' || current.status === 'READY')
    ) {
      const cancelled = error instanceof DigestNarrativeCancelledError;
      const failed =
        current.status === 'GENERATING' &&
        current.attempts >= digestMaxAttempts() &&
        !cancelled;
      const restoredToPending = current.status === 'GENERATING' && !failed;
      if (failed && current.billedCredits !== null) {
        log.error(
          'digest failed after it was billed; report was never delivered',
          {
            digestExternalId: event.digestExternalId,
            attempt: current.attempts,
            usageRequestId: digestUsageRequestId(
              event.digestExternalId,
              current.attempts,
            ),
            billedCredits: current.billedCredits.toString(),
            error: errorMessage(error),
          },
        );
      }
      await updateClaimed(current.id, token, {
        status:
          current.status === 'GENERATING'
            ? failed
              ? 'FAILED'
              : 'PENDING'
            : 'READY',
        ...(current.status === 'GENERATING'
          ? { generationClaimedAt: null }
          : { emailClaimedAt: null }),
        ...(restoredToPending
          ? { enqueuedAt: null, requeueRequestedAt: clock() }
          : {}),
        ...(cancelled && cancellationSettlementError !== undefined
          ? {
              billingPending: jsonMetrics(
                appendUniqueBillingReceivables(
                  billingReceivables(current.billingPending),
                  cancellationSettlementReceivables,
                ),
              ),
            }
          : {}),
        claimToken: null,
        lastError: appendDeliveryError(current.lastError, error),
      });
    }
    throw error;
  }
}
