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
  const viewPath =
    input.variant === 'INSUFFICIENT_CREDITS'
      ? input.subjectType === 'USER'
        ? PERSONAL_BILLING_PATH
        : organizationBillingPath(input.subjectExternalId)
      : input.subjectType === 'USER'
        ? `/account/digests/${encodeURIComponent(input.externalId)}`
        : `/organization/${encodeURIComponent(input.subjectExternalId)}/digests/${encodeURIComponent(input.externalId)}`;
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
