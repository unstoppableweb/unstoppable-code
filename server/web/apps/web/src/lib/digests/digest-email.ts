import {
  MAX_RECIPIENT_NAME_LENGTH,
  MAX_RECIPIENTS_PER_EVENT,
} from '@canopy/email-events';
import {
  PERSONAL_BILLING_PATH,
  organizationBillingPath,
  publicAppBaseUrl,
} from '@/lib/billing/billing-page-path';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { EmailRecipient } from '@/lib/email/email-service';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { submitEmailEvent } from '@/lib/email/email-transport-composition';
import { canViewUsageStats } from '@/lib/teams/team-permissions';
import type { OrganizationRole } from '@/lib/teams/types';
import { createDigestUnsubscribeToken } from './unsubscribe-token';
import type { DigestCadence } from '../../../generated/client';

const log = loggerFor('digests/email');

/**
 * Digest-specific recipient resolution.
 *
 * Deliberately NOT `resolveOwnerRecipients` from `lib/billing`. That resolver
 * filters on email presence and org role only — it is correct for billing
 * notices, which a suspended account still needs to receive. A digest is
 * different: it is work-summary content, and the fan-out candidate query
 * already refuses to create one for a user who is not
 * `status = 'ACTIVE' AND is_service_account = false AND is_anonymous = false`.
 *
 * Reusing the billing resolver dropped those predicates at the last hop, in two
 * ways that the fan-out filter cannot cover:
 *   - an ORGANIZATION digest fans out on the org's own eligibility, then
 *     delivers to every OWNER/ADMIN membership — including members who are
 *     themselves suspended or are service accounts;
 *   - a USER deactivated between fan-out and delivery still received theirs,
 *     because nothing re-checked status downstream.
 *
 * Filtering in the query (rather than post-hoc in JS) keeps the predicate in
 * one place and lets an all-ineligible org surface as the existing
 * "no deliverable recipients" error.
 */
const DELIVERABLE_USER_WHERE = {
  status: 'ACTIVE',
  isServiceAccount: false,
  isAnonymous: false,
} as const;

function toRecipient(
  email: string | null | undefined,
  name: string | null | undefined,
): EmailRecipient | null {
  const trimmedEmail = email?.trim();
  if (!trimmedEmail) return null;
  const trimmedName = name?.trim();
  return trimmedName
    ? { email: trimmedEmail, name: trimmedName }
    : { email: trimmedEmail };
}

/**
 * The subset of the client this module reads through.
 *
 * Narrow rather than `PrismaClient` so a `Prisma.TransactionClient` satisfies
 * it: `sendInsufficientCreditsNotice` publishes from inside an interactive
 * transaction that holds a `pg_advisory_xact_lock`, and resolving recipients on
 * the global client there would check out a SECOND pooled connection while the
 * first is still held. Under concurrent daily/weekly/monthly notice traffic
 * every pooled connection can then be held by a transaction waiting on a
 * connection only another transaction can release.
 */
export type DigestRecipientReader = Pick<
  typeof prisma,
  'user' | 'organizationUser' | 'organizationConfig'
>;

interface DigestRecipientResolution {
  recipients: EmailRecipient[];
  includeCosts: boolean;
}

async function resolveDigestRecipientAccess(
  subject: { userId: number } | { organizationId: number },
  client: DigestRecipientReader = prisma,
): Promise<DigestRecipientResolution> {
  if ('userId' in subject) {
    const user = await client.user.findFirst({
      where: { id: subject.userId, ...DELIVERABLE_USER_WHERE },
      select: { email: true, name: true },
    });
    const recipient = toRecipient(user?.email, user?.name);
    return { recipients: recipient ? [recipient] : [], includeCosts: true };
  }

  const [admins, config] = await Promise.all([
    client.organizationUser.findMany({
      where: {
        organizationId: subject.organizationId,
        role: { in: ['OWNER', 'ADMIN'] },
        user: DELIVERABLE_USER_WHERE,
        // Organization deletion is SOFT, so the memberships outlive it. Without
        // this the last chokepoint before an org send would happily resolve
        // recipients for an organization that no longer exists — the user side
        // has always had its liveness predicate here, and this is its twin.
        organization: { deletedAt: null, personalOwnerUserId: null },
      },
      select: {
        role: true,
        user: { select: { email: true, name: true } },
      },
      orderBy: { userId: 'asc' },
    }),
    client.organizationConfig.findUnique({
      where: { organizationId: subject.organizationId },
      select: { usageStatsMinRole: true },
    }),
  ]);

  const minRole: OrganizationRole = config?.usageStatsMinRole ?? 'ADMIN';
  const recipients: EmailRecipient[] = [];
  let includeCosts = true;
  for (const membership of admins) {
    const recipient = toRecipient(membership.user.email, membership.user.name);
    if (!recipient) continue;
    recipients.push(recipient);
    if (!canViewUsageStats(membership.role, minRole)) includeCosts = false;
  }

  // Deliberately NOT truncated to `MAX_RECIPIENTS_PER_EVENT`.
  //
  // An earlier revision capped the query at 50 to keep one digest inside one
  // event, because `makeTransactionalEmailSender` chunks past that limit and
  // publishes the chunks with `Promise.all` — a partial failure then re-sends
  // to everyone in the chunks that already succeeded. That traded a duplicate
  // for a silent NON-delivery, which is the worse failure: with a stable
  // `userId asc` order it is always the same admins who never receive a
  // digest, with no error anywhere.
  //
  // So: deliver to everyone, and make the chunking observable instead. The
  // duplicate-on-partial-failure behavior is a property of the shared
  // transactional pipeline (deterministic `eventId`, idempotency tracked in
  // CAN-1763), not of this caller.
  //
  // Counts only — never addresses or names. See apps/email-worker/CLAUDE.md.
  if (recipients.length > MAX_RECIPIENTS_PER_EVENT) {
    log.warn('organization digest spans multiple recipient events', {
      organizationId: subject.organizationId,
      recipientCount: recipients.length,
      maxPerEvent: MAX_RECIPIENTS_PER_EVENT,
    });
  }
  return { recipients, includeCosts };
}

export async function resolveDigestRecipients(
  subject: { userId: number } | { organizationId: number },
  client: DigestRecipientReader = prisma,
): Promise<EmailRecipient[]> {
  return (await resolveDigestRecipientAccess(subject, client)).recipients;
}

export interface DigestEmailInput {
  externalId: string;
  shareSlug: string;
  subjectType: 'USER' | 'ORGANIZATION';
  subjectId: number;
  subjectExternalId: string;
  subjectName: string | null;
  cadence: DigestCadence;
  periodStart: Date;
  periodEnd: Date;
  headline: string;
  executiveSummaryMarkdown: string;
  variant: 'FULL' | 'NUDGE' | 'INSUFFICIENT_CREDITS';
  metrics: DigestEmailMetrics;
}

export interface DigestEmailMetrics {
  turnTotals: { turnCount: number; totalCostUsd: number | null };
  worktreeCount: number;
  /** Exact count; persisted legacy rows are normalized to their array length. */
  mergedPullRequestCount: number;
  mergedPullRequests: readonly unknown[];
  planCount: number;
  contributors: readonly unknown[];
  previousPeriod: {
    turnCount: number | null;
    totalCostUsd: number | null;
    worktreeCount: number | null;
    planCount: number | null;
    mergedPullRequestCount: number | null;
  } | null;
}

/**
 * `subjectName` is capped at `MAX_RECIPIENT_NAME_LENGTH` by the event contract,
 * but `User.name` / `Organization.name` are `VarChar(256)`. Truncating here
 * mirrors what `normalizeRecipients` already does for recipient names: without
 * it a 201+ character display name fails `EmailPayloadSchema.parse` at publish
 * time, which drops the send and re-runs the paid LLM generation on every
 * retry until the digest lands in FAILED.
 */
function boundedSubjectName(name: string | null): string | null {
  const trimmed = name?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  const truncated = trimmed.slice(0, MAX_RECIPIENT_NAME_LENGTH).trim();
  return truncated.length === 0 ? null : truncated;
}

function publicBaseUrl(): string {
  const value = publicAppBaseUrl();
  if (!value) throw new Error('BETTER_AUTH_URL is required for digest links');
  return value;
}

/**
 * `client` exists so a caller already inside an interactive transaction can
 * resolve recipients on that transaction's connection instead of checking out a
 * second one from the pool. See `DigestRecipientReader`. Only the recipient
 * read is routed through it — the publish itself is not transactional.
 */
export async function sendDigestEmail(
  input: DigestEmailInput,
  client: DigestRecipientReader = prisma,
): Promise<void> {
  const recipientAccess = await resolveDigestRecipientAccess(
    input.subjectType === 'USER'
      ? { userId: input.subjectId }
      : { organizationId: input.subjectId },
    client,
  );
  if (recipientAccess.recipients.length === 0)
    throw new Error('Digest has no deliverable recipients');
  const base = publicBaseUrl();
  // Link to the AUTHENTICATED view, not the share URL.
  //
  // `loadSharedDigest` requires `sharingEnabled: true`, so a share link in the
  // email breaks the moment the owner turns sharing off or rotates the slug —
  // a privacy control silently 404-ing deliveries it was never meant to touch.
  // Sharing is also opt-in now, so the share URL is dead for most digests at
  // send time. The share slug stays exclusively for links an owner chooses to
  // hand out.
  // For an ORGANIZATION subject the notice goes to the org's OWNER/ADMINs, so
  // it must point at the ORG's billing surface. `/account/billing` is the
  // recipient's personal wallet — topping that up does not fund the pool that
  // failed, and an admin has no reason to connect it to the org report they
  // were just told could not be generated.
  //
  // `organizationBillingPath` targets `?tab=billing` on org settings, not the
  // deleted `/organization/<id>/billing` route that would 404 the one action
  // this email exists to prompt.
  const viewPath =
    input.variant === 'INSUFFICIENT_CREDITS'
      ? input.subjectType === 'USER'
        ? PERSONAL_BILLING_PATH
        : organizationBillingPath(input.subjectExternalId)
      : input.subjectType === 'USER'
        ? `/account/digests/${encodeURIComponent(input.externalId)}`
        : `/organization/${encodeURIComponent(input.subjectExternalId)}/digests/${encodeURIComponent(input.externalId)}`;
  // ON_DEMAND has no cadence to unsubscribe from, so the link goes to the
  // settings surface that owns this digest instead — which for an ORGANIZATION
  // subject is the org's own digest settings, not the recipient's personal
  // notification preferences. Sending an org admin to `/account/notifications`
  // pointed them at a page that cannot change anything about the digest they
  // just received.
  const settingsPath =
    input.subjectType === 'USER'
      ? '/account/notifications'
      : `/organization/${encodeURIComponent(input.subjectExternalId)}/digests`;
  const unsubscribeUrl =
    input.cadence === 'ON_DEMAND'
      ? `${base}${settingsPath}`
      : `${base}/digests/unsubscribe?token=${encodeURIComponent(
          createDigestUnsubscribeToken({
            subjectType: input.subjectType,
            subjectExternalId: input.subjectExternalId,
            cadence: input.cadence,
          }),
        )}`;
  let publishAttempts = 0;
  let published = 0;
  let publishFailure: string | undefined;
  const send = makeTransactionalEmailSender({
    log,
    submit: async (event) => {
      publishAttempts += 1;
      try {
        const result = await submitEmailEvent(event);
        if (result.status === 'accepted') published += 1;
        else publishFailure = result.status;
        return result;
      } catch (error) {
        publishFailure = 'failed';
        throw error;
      }
    },
  });
  await send('work-digest', recipientAccess.recipients, {
    digestId: input.externalId,
    subjectType: input.subjectType.toLowerCase(),
    cadence: input.cadence.toLowerCase(),
    subjectName: boundedSubjectName(input.subjectName),
    periodStart: input.periodStart.toISOString(),
    periodEnd: input.periodEnd.toISOString(),
    headline: input.headline,
    executiveSummaryMarkdown: input.executiveSummaryMarkdown,
    viewUrl: `${base}${viewPath}`,
    unsubscribeUrl,
    turnCount: input.metrics.turnTotals.turnCount,
    worktreeCount: input.metrics.worktreeCount,
    pullRequestsMerged:
      input.metrics.mergedPullRequestCount ??
      input.metrics.mergedPullRequests.length,
    planCount: input.metrics.planCount,
    contributorCount:
      input.subjectType === 'USER' ? 1 : input.metrics.contributors.length,
    variant: input.variant.toLowerCase(),
    totalCostUsd: recipientAccess.includeCosts
      ? input.metrics.turnTotals.totalCostUsd
      : null,
    previousTotalCostUsd: recipientAccess.includeCosts
      ? (input.metrics.previousPeriod?.totalCostUsd ?? null)
      : null,
    previousPullRequestsMerged:
      input.metrics.previousPeriod?.mergedPullRequestCount ?? null,
    previousPlanCount: input.metrics.previousPeriod?.planCount ?? null,
    previousWorktreeCount: input.metrics.previousPeriod?.worktreeCount ?? null,
  });
  if (publishAttempts === 0 || published !== publishAttempts) {
    throw new Error(
      `Digest email publish ${publishFailure ?? 'produced no valid events'}`,
    );
  }
}
