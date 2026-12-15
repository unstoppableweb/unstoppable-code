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

/** The dependency clock, usable before the per-call `clock` binding exists. */
function clockOf(dependencies: GenerateDigestDependencies): () => Date {
  return dependencies.now ?? ((): Date => new Date());
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    DIGEST_LAST_ERROR_MAX_CHARS,
  );
}

/**
 * `lastError` carries two unrelated things: a transient per-attempt failure,
 * and the one durable fact that a digest shipped with a degraded narrative.
 * Delivery retries clear and overwrite the first, so without a marker the
 * second is destroyed by any send that fails once and succeeds on retry —
 * leaving `status='READY', model=NULL, last_error=NULL`, which is
 * indistinguishable from a nudge or a policy-blocked-model digest and is
 * therefore invisible to the operator query in `docs/digests.md`.
 *
 * The tag stays leading so `startsWith` identifies it once a reason is
 * appended behind the separator. Both constants live in `./config` because
 * `fanout-service`'s abandonment sweep also has to recognize the tag.
 *
 * The notice reserves headroom rather than taking the whole budget: at the
 * full ceiling every later composition would collapse back to the notice
 * alone (`${notice}${SEPARATOR}${reason}`.slice(0, MAX) === notice), silently
 * dropping the reason, and just under it the slice would bisect the separator
 * so `preservedNarrativeFallback` could no longer split the halves.
 */
function narrativeFallbackNotice(reason: string): string {
  return `${NARRATIVE_FALLBACK_TAG} ${reason}`.slice(
    0,
    DIGEST_LAST_ERROR_MAX_CHARS - DIGEST_LAST_ERROR_REASON_RESERVE,
  );
}

/**
 * The degradation notice alone, or null when `lastError` holds anything else.
 * Drops an appended delivery error so a later success does not preserve a
 * transient failure that is no longer true.
 */
function preservedNarrativeFallback(lastError: string | null): string | null {
  if (lastError === null || !lastError.startsWith(NARRATIVE_FALLBACK_TAG)) {
    return null;
  }
  const [notice] = lastError.split(DELIVERY_ERROR_SEPARATOR);
  return notice ?? null;
}

/**
 * Record a terminal reason without losing a degradation notice already on the
 * row. Every write that settles a READY row goes through this: the degradation
 * is a permanent property of the delivered content, while a send failure,
 * a staleness withhold, and an entitlement loss are all reasons that came
 * after it and must not replace it.
 */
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
  // Annotated at the declaration rather than cast at the return: `JSON.parse`
  // is `any`, so the annotation is what actually constrains it. (CLAUDE.md
  // forbids `as`.)
  const roundTripped: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return roundTripped;
}

/** Normalize the durable field to its append-only per-attempt representation. */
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

/**
 * Remove facts needed only while generating the narrative before writing the
 * Datastream-published `digests.metrics` JSON column. The full rollup remains
 * available to narrative generation and the immediate email projection.
 */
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

/**
 * Re-read cadence and subject liveness immediately before a send.
 *
 * The checks after the claim run BEFORE the rollup and the LLM call, which is
 * where they belong — they are what stops us paying for a narrative nobody may
 * receive. But generation is the slow part of this handler, measured in tens of
 * seconds, and the send happens after it. A subject who unsubscribes, is
 * deactivated, or whose organization is soft-deleted inside that window would
 * otherwise still be mailed, because nothing between the gate and the send
 * looks again.
 *
 * Deliberately NOT re-checking entitlement: that is a billing lookup rather
 * than a DB read, and a trial lapsing mid-generation is a billing edge, not a
 * deliverability or privacy one. Cadence and liveness are the two that
 * represent someone saying "stop" or "this account is gone".
 *
 * Returns a reason when the send must not happen, `null` when it may.
 */
async function stillDeliverable(
  digest: {
    subjectType: 'USER' | 'ORGANIZATION';
    cadence: DigestCadence;
  },
  // Taken as an already-narrowed parameter rather than read off the row. With
  // `id: digest.userId ?? undefined` a null id silently drops the predicate,
  // so `findFirst` would match an arbitrary live row and this fail-closed
  // function would fail OPEN. Not expressible now that the caller must hand in
  // the id it already null-checked.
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

/**
 * Narrow the subject filter without asserting. The DB CHECK constraint
 * guarantees exactly one of the two ids is non-null for a given `subjectType`,
 * but that is not expressible in the generated Prisma types — so callers pass
 * the already-null-checked `subjectId` rather than re-deriving it here with a
 * cast that would defeat the check.
 */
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
    // The rolling window itself moves with each invocation. Using that
    // millisecond timestamp as the lock identity gives concurrent workers for
    // a subject with no billing subscription different locks and defeats
    // serialization. The predicate still
    // uses `windowStart`; only the shared lock identity is stable.
    subscription?.currentPeriodStart?.toISOString() ?? 'rolling-30d',
  ].join(':');
  try {
    const sent = await prisma.$transaction(
      async (tx) => {
        // Serialize every cadence/row for this subject and billing period. Keep
        // the lock until publication is confirmed, then stamp the durable
        // completion marker in the same transaction. If the worker dies before
        // publishing, the transaction rolls back and a later worker can retry.
        // If it dies after publishing but before commit, delivery is at-least-once
        // and a retry may duplicate the deterministic email event; it cannot be
        // lost. Hash collisions only over-serialize unrelated notices, which is
        // safe.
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
          // Use the actual settlement timestamp, not row creation. Fan-out may
          // create a row well before generation or a billing-period boundary.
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
              // Same string as OUT_OF_CREDITS_TITLE in @canopy/ui-shared
              // (components/creditsPromptCopy.ts), so the email and the in-app
              // notice name the state the same way. Restated rather than
              // imported: that module is only exported through the React
              // components barrel, which the digest worker bundle avoids.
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
            // Resolve recipients on THIS transaction's connection. The global
            // client would check out a second pooled connection while this
            // transaction holds the first and the advisory lock. See
            // `DigestRecipientReader`.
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
      // MUST stay above the submit ceiling. `lib/prisma.ts` sets no
      // `transactionOptions`, so this transaction would otherwise inherit
      // Prisma's 5s interactive default while the email transport submits
      // within `EMAIL_SUBMIT_MAX_TIMEOUT_MS` (10_000). A submit that takes
      // 5-10s — slow but ultimately SUCCESSFUL — would deterministically abort
      // the transaction with P2028 after the mail had already gone out,
      // rolling back the `emailedAt` completion marker. `alreadyNotified` keys
      // on `emailedAt`, so the retry could not see the first send and would
      // duplicate the "out of credits" notice. Keeping this comfortably above
      // the submit ceiling means a submit that is going to succeed gets to
      // finish and commit its marker; one that is going to time out fails
      // inside the transport and rolls back (under SMTP a timeout after DATA
      // is ambiguous: the server may still deliver).
      { timeout: DIGEST_NOTICE_TRANSACTION_TIMEOUT_MS, maxWait: 5_000 },
    );
    if (!sent) return;
  } catch (error) {
    // The transaction rolls back both publication completion and the terminal
    // state, leaving this worker's GENERATING claim intact. Release it to the
    // reconciliation path unless this claim consumed the final generation
    // attempt; an exhausted PENDING row can never be claimed again and would
    // also block a later on-demand request for the same period.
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

// Re-exported from the leaf `eligibility` module so the worker and the manual
// enqueue endpoint share one definition. See that file for why.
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

/**
 * Terminally park a digest whose subject turned out not to be entitled, or who
 * disabled the cadence between fan-out and generation.
 *
 * This writes a tombstone instead of deleting the row. Fan-out's only dedupe is
 * its period-overlap guard against this subject's existing digests for the
 * cadence, so a deleted row is immediately re-createable: any disagreement between the raw
 * SQL candidate filter and these TypeScript entitlement checks became a
 * perpetual create → publish → delete cycle, once per fan-out run per affected
 * subject — and `dueCadences()` now evaluates all three cadences every run,
 * tripling it. A terminal row makes the outcome self-limiting and auditable.
 */
async function markIneligible(
  digest: { id: number; status: string; lastError: string | null },
  token: string,
  reason: string,
): Promise<void> {
  // NEVER tombstone a READY row. The entitlement and cadence checks also run on
  // the delivery-only retry path, where the narrative is already generated,
  // encrypted, and readable — so a subject who unsubscribes (or an org whose
  // billing lapses) inside the delivery retry window would have an existing,
  // visible digest silently destroyed. Every read path filters
  // `status: 'READY'`, nothing transitions out of `SKIPPED_INELIGIBLE`, and
  // fan-out's `NOT EXISTS` blocks regenerating that period, so the loss is
  // permanent and takes the share link with it.
  //
  // This is the same invariant the catch block protects against `FAILED`,
  // reached through a different door. Stop delivering, keep the content.
  if (digest.status === 'READY') {
    await updateClaimed(digest.id, token, {
      emailClaimedAt: null,
      claimToken: null,
      // A READY row may already record a degraded narrative. Losing
      // entitlement afterwards is a later, separate fact — compose rather than
      // replace, or the digest stops matching the operator query in
      // `docs/digests.md`. Only the READY branch needs this: the
      // SKIPPED_INELIGIBLE branch below never generated content to degrade.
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
      /** Fencing token this worker must present on every completion write. */
      token: string;
    }
  | { status: 'busy'; phase: 'generate' | 'email' }
  | { status: 'ignored' };

/**
 * Write to a digest only while this worker still holds the claim.
 *
 * `updateMany` (not `update`) because the fencing token has to be part of the
 * `where`. A worker whose lease expired and was reclaimed matches zero rows and
 * learns it lost, instead of silently overwriting the new holder's work.
 */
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

/**
 * Raised when a completion write finds the claim has been reclaimed.
 *
 * DELIVERY IS AT-LEAST-ONCE, not exactly-once. The email is published before
 * `emailedAt` is recorded, so if the lease expires (or the process dies) in
 * that window, the email went out but nothing recorded it and the reclaiming
 * worker will send again. Fencing prevents *state* corruption; it cannot
 * unsend. With a 15-minute lease this is unlikely, but do not build on an
 * exactly-once assumption — closing it needs idempotency at the email
 * worker/provider boundary keyed on the deterministic event id, which that
 * worker explicitly does not implement today.
 *
 * Throwing here nacks, which is correct: redelivery finds a live row as `busy`
 * and remains retryable, or finds an already emailed row and acks as `ignored`.
 */
class DigestClaimLostError extends Error {
  constructor(digestExternalId: string) {
    super(
      `Digest claim for ${digestExternalId} was reclaimed by another worker`,
    );
    this.name = 'DigestClaimLostError';
  }
}

/**
 * Take an exclusive, expiring claim on the digest.
 *
 * Both branches are single atomic `updateMany`s whose `where` includes the
 * state being left, so exactly one concurrent worker can win. A claim older
 * than the lease is reclaimable — the previous holder died without releasing
 * it.
 *
 * Every acquisition rotates `claimToken`. That token is the fence: the lease
 * timestamp decides *who may take* the claim, and the token decides *who may
 * complete it*. Without it, reclaiming only replaced a timestamp, so a
 * slow-but-alive predecessor could still write `READY`, clear the new holder's
 * claim from its catch block, or publish a second email.
 */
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
        // Shutdown cancellation is not a failed generation attempt. It leaves
        // positive requeue evidence and keeps `attempts` monotonic so any
        // already-settled usage key can never be reused by the replacement
        // claim, even when cancellation happened at the normal ceiling.
        { status: 'PENDING', requeueRequestedAt: { not: null } },
        // Reclaim a generation abandoned by a worker that died mid-flight.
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
      // The requeue request has been honored — this worker is generating.
      requeueRequestedAt: null,
    },
  });
  if (claimedForGeneration.count > 0) {
    return { status: 'claimed', phase: 'generate', token };
  }

  // Delivery-only retry: the narrative is already written and readable, only
  // the email is outstanding. `emailClaimedAt` (not a counter) is the predicate
  // that makes this exclusive, and `emailAttempts` is a budget separate from
  // `attempts` so generation retries cannot starve delivery of its own.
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
      // Deliberately NOT cleared here, unlike the generation claim above.
      // Generation rewrites the row's content, so a stale error there is
      // meaningless; delivery does not, and a narrative degradation recorded
      // by the generating run has to survive every delivery attempt to stay
      // discoverable. The write that settles this attempt sets `lastError`
      // explicitly either way, so nothing stale outlives the claim.
    },
  });
  if (claimedForEmail.count > 0) {
    return { status: 'claimed', phase: 'email', token };
  }

  // A failed atomic claim is ambiguous: it can mean terminal work, or a live
  // holder won the race. Only the latter must remain retryable. Read the
  // minimal state required to classify it without exposing digest content.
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

/**
 * Take the exclusive delivery claim for a digest this worker just generated.
 *
 * The row is written `READY` before the email is sent so the content is
 * readable even if delivery fails. That publishes it to any concurrent
 * duplicate delivery, which could otherwise claim and send the same email — so
 * the generating worker takes the same claim every delivery path takes.
 */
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
      // Still ours: if another worker reclaimed while we were generating, this
      // no longer matches and we must not send.
      claimToken: token,
      emailedAt: null,
      OR: [{ emailClaimedAt: null }, { emailClaimedAt: { lt: staleBefore } }],
    },
    // Consumes the delivery budget like every other send, so the generating
    // worker's own attempt is not off-budget (which made the effective ceiling
    // maxAttempts + 1).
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
  // Ack (return) rather than nack when digests are disabled, and leave the row
  // PENDING.
  //
  // `variation()` swallows LaunchDarkly errors and returns the fail-closed
  // fallback, so "deliberately off" and "LD unreachable" are indistinguishable
  // here. Throwing to force a nack would therefore turn the documented kill
  // switch into a mass dead-lettering: an operator flipping the flag off with a
  // large backlog queued would burn all `max_delivery_attempts` on every one of
  // those messages, each logged at error level by `AsyncSubscriber`, and land
  // the whole backlog in the DLQ as a manual replay job — when the rows are
  // already recoverable by the reconciliation sweep.
  //
  // Acking is safe ONLY because the row is handed back to the reconciliation
  // sweep: clearing `enqueuedAt` is what makes it visible again.
  //
  // Returning without that clear was a real stranding bug. Fan-out stamps
  // `enqueuedAt` on a confirmed publish, and the sweep selects
  // `status: PENDING AND enqueuedAt: null` — so an acked, still-stamped row was
  // invisible to reconciliation *and* excluded by fan-out's `NOT EXISTS` guard,
  // i.e. permanently lost. The two fixes (the ack, and the stamp that stops the
  // sweep amplifying backlogged rows) each made sense alone and cancelled each
  // other out when combined.
  //
  // Record an EXPLICIT requeue request rather than relying on the cleared stamp
  // alone. Publish and stamp are not atomic — fan-out publishes and only then
  // stamps — so Pub/Sub can deliver and this update can commit BEFORE the stamp
  // lands, after which fan-out re-stamps the very row that asked to be
  // requeued. `requeueRequestedAt` survives that, because the post-publish
  // update writes `enqueuedAt` only and never clears this column.
  //
  // The marker replaced an age-based sweep arm, which could not tell a raced
  // requeue from a job merely waiting on a slow worker and so re-amplified the
  // backlog the stamp exists to protect. Positive evidence beats a heuristic.
  //
  // `enqueuedAt` is still cleared as the fast path; the marker is the guarantee.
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

    // Re-checked HERE, not just at fan-out and manual enqueue.
    //
    // Those gates run when the row is created; this runs when the job is
    // executed, and the two are separated by a queue, a retry budget, and a
    // reconciliation sweep that can republish days later. Between them a user
    // can be deactivated and an organization soft-deleted.
    //
    // The user case degrades safely on its own — `resolveDigestRecipients`
    // filters on the same predicates, so the email goes nowhere — but the
    // narrative is generated and PAID FOR first, and every redelivery pays
    // again. The organization case is worse than wasteful: `deletedAt` is a
    // SOFT delete, so the memberships survive, and a still-billing deleted org
    // would generate a report and mail it to its retained OWNER/ADMINs, linking
    // to a page that correctly 404s for the org that no longer exists.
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
          // Carry a narrative degradation across the delivery retry. Clearing
          // it unconditionally erased the record on exactly the digests that
          // needed a second send, which is the case an operator is most likely
          // to be looking at.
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

    /**
     * Refuse for lack of credits, but only for work that will actually be
     * billed.
     *
     * Deliberately NOT a gate before the rollup. Three outcomes below cost the
     * gateway nothing and are never debited: a quiet period produces the
     * deterministic `nudgeNarrative`, `SKIPPED_EMPTY` produces no narrative at
     * all, and a blocked org model policy leaves `model === null` and falls
     * through to `generateDeterministicDigestNarrative` (`costUsd: 0`). Gating
     * all three on a funded wallet marked them `SKIPPED_INELIGIBLE` and emailed
     * "You are out of AI credits" for work that would never have been charged —
     * and for a scheduled cadence, fan-out's `NOT EXISTS` dedupe means that
     * period is then lost permanently rather than retried.
     *
     * The rollup running first is affordable: scheduled subjects reach it once
     * per period, and the on-demand path already gates on `hasSpendableCredits`
     * at enqueue and bounds repeat unbilled work with the terminal-row ceiling.
     */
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

    // One stamp for both the rollup's comparison window and the narrative
    // prompt, so the metrics and the prose describe the same coverage. It only
    // matters for an on-demand range ending today, where `periodEnd` is still
    // in the future and the row covers `periodStart` through here.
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
      // Same re-check as the full path. The nudge narrative is deterministic
      // rather than model-generated, so the window is smaller — but the rollup
      // that precedes it is still several queries wide.
      const staleNudgeReason = await stillDeliverable(digest, subjectId);
      if (staleNudgeReason !== null) {
        await updateClaimed(digest.id, token, {
          emailClaimedAt: null,
          claimToken: null,
          lastError: staleNudgeReason,
        });
        return 'ready';
      }
      // The row is now READY and visible to a concurrent duplicate delivery,
      // so take the exclusive delivery claim before sending.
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
    // The only billable branch, so this is where funding is required. A null
    // `model` means an enforcing org policy blocked every configured model and
    // the deterministic narrative runs instead, which costs nothing.
    // This is an eligibility preflight, not a reservation. The shared credit
    // ledger is explicitly deliver-then-debit and permits usage overdraft (the
    // same contract used by the streaming gateway proxy), because the exact
    // cost does not exist until the model returns. Concurrently delivered work
    // may therefore settle negative by design; this check only refuses a payer
    // that was already empty before generation began.
    if (models.length > 0 && !(await hasSpendableCredits(payer))) {
      return await refuseForCredits();
    }

    let narrative: DigestNarrative;
    // Why the degradation is recorded rather than logged: `claimDigest` clears
    // `lastError`, and the READY write below is the row an operator reads.
    // Without this the digest silently lands metrics-only with
    // `last_error IS NULL`, which is exactly the column `docs/digests.md`
    // points them at. `DIGEST_MAX_ATTEMPTS` is configurable, so at 1 the very
    // first failure degrades with no retry and would otherwise leave no trace.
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
            // Cancellation controls lifecycle cleanup. A failed accounting
            // write must not replace it and make a final-attempt shutdown look
            // like an exhausted generation failure. The outer fenced release
            // persists these receivables together with PENDING/requeue state.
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
              // Resolved amount, NOT `{ increment: ... }`. Prisma compiles increment
              // to `SET billed_credits = billed_credits + $1` with no COALESCE, and
              // the column starts NULL, so an increment would leave every first
              // debit NULL and the per-report cost would never render.
              //
              // Adding to the claim-time snapshot is safe without an atomic operator
              // because only the claim holder writes this column. A worker whose
              // lease was reclaimed fails the fencing predicate in `updateClaimed`
              // and raises below instead of stomping the new holder's total.
              billedCredits:
                digest.billedCredits === null
                  ? chargedCredits
                  : digest.billedCredits.plus(chargedCredits),
            }
          : {}),
      };
      if (!(await updateClaimed(digest.id, token, billingUpdate))) {
        // The debit already COMMITTED before this fencing write was attempted, so
        // this is not a clean abort: a real ledger entry now exists that no
        // `billed_credits` stamp accounts for. The row keeps its durable
        // `billing_pending` receivable and so stays in the reconcile set
        // (`docs/digests.md`) while the ledger says otherwise, so log the
        // orphan explicitly rather than leaving the discrepancy to be
        // discovered as an accounting mismatch.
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
    // Generation is the slow part of this handler; re-check the two conditions
    // that mean "stop sending me this" before acting on a decision made before
    // it. The content stays READY and readable either way — only the email is
    // withheld.
    const staleReason = await stillDeliverable(digest, subjectId);
    if (staleReason !== null) {
      await updateClaimed(digest.id, token, {
        emailClaimedAt: null,
        claimToken: null,
        // Composed, not replaced: the row may have been written READY moments
        // ago carrying a degraded-narrative notice, and a staleness withhold
        // arriving afterwards must not erase it.
        lastError: withNarrativeNotice(narrativeFallbackError, staleReason),
      });
      return 'ready';
    }
    // The row is now READY and visible to a concurrent duplicate delivery, so
    // take the exclusive delivery claim before sending.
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
        // Successful delivery clears the error, except a narrative
        // degradation: that is a property of the content just delivered, not a
        // stale failure this send superseded. Clearing it here would erase the
        // record on exactly the runs that complete normally.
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
      // A READY row is already generated, encrypted, and readable — only its
      // delivery failed. It must never become FAILED: every read path filters
      // `status: 'READY'`, so failing it here would silently remove a digest
      // the user can already see (and break its share link) because an SMTP
      // outage outlasted the retry budget. Release the delivery claim, record
      // the error, and leave the content readable; the
      // `emailAttempts < maxAttempts` guard in claimDigest is what stops the
      // delivery retries.
      //
      // Only GENERATING — where there is no content to preserve — exhausts to
      // FAILED. Shutdown cancellation is not a generation failure, so return it
      // to PENDING even at the normal ceiling. Keep `attempts` monotonic:
      // cancellation may already have settled gateway usage under that attempt
      // number, and refunding it would make the replacement call reuse the same
      // ledger idempotency key. The explicit requeue marker lets claimDigest
      // grant that replacement beyond the normal queue-attempt ceiling.
      const cancelled = error instanceof DigestNarrativeCancelledError;
      const failed =
        current.status === 'GENERATING' &&
        current.attempts >= digestMaxAttempts() &&
        !cancelled;
      // Fenced like every other completion write. Without the token, a worker
      // that had already lost its lease would reach this on the way out and
      // stomp the new holder's live claim back to PENDING/READY.
      const restoredToPending = current.status === 'GENERATING' && !failed;
      // A row can reach here having ALREADY been debited: the billing settle
      // commits `billed_credits` (and clears `billing_pending`) before
      // `encryptDigestBody` and the second fenced write to READY. A crash or
      // throw in that gap on the final attempt terminalizes real money to
      // FAILED with nothing delivered — and the row matches NEITHER operator
      // query: the reconcile set is `READY AND billing_pending IS NOT NULL`,
      // and the unbilled-work ceiling requires `billed_credits IS NULL`. Log it
      // so the charge is findable; `docs/digests.md` carries the companion
      // query. Same spirit as the orphaned-charge log on the debit path.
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
        // Returning to PENDING must hand the row back to reconciliation, not
        // rely on the `throw` below nacking.
        //
        // That nack is a no-op whenever this handler has outlived its own
        // delivery: `abandonActiveMessages()` settles the message at the drain
        // deadline WITHOUT cancelling the handler, and a redelivery sees the
        // fresh GENERATING lease as `busy` and remains retryable until this catch
        // only then does this catch run. The row would land PENDING with its
        // original `enqueuedAt` still stamped and no marker — matched by no
        // sweep arm, skipped by terminalization (which only touches
        // GENERATING/READY), and blocked from recreation by fan-out's
        // `NOT EXISTS`. Permanently stranded.
        //
        // This is the third door into that room: success lands in READY (the
        // sweep's READY arm), SIGKILL lands in GENERATING-with-a-stale-lease
        // (the GENERATING arm), and a thrown error lands here. A hung call is
        // also the *likely* cause of a drain overrun, so this is the common
        // case rather than the exotic one.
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
        // Append rather than replace when the row already records a narrative
        // degradation. A failed send is transient and will be retried; the
        // degradation is a permanent property of the content being delivered,
        // and overwriting it here would destroy the record before the retry
        // that preserves it ever reads the row.
        lastError: appendDeliveryError(current.lastError, error),
      });
    }
    throw error;
  }
}
