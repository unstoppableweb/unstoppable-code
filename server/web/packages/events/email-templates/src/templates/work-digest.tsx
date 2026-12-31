import type { WorkDigestPayload } from '@canopy/email-events';
import { Link } from '@react-email/components';
import type { RenderableTemplate } from '../template-model';
import { renderRestrictedMarkdown } from '../markdown';
import { computeEmailTrend, formatCount, formatUsd } from '../formatting';
import { collapseHeaderText, ellipsize } from '../header-text';
import { EmailLayout, EMAIL_PALETTE, type MetricCard } from './layout';
import { CREDITS_PURCHASE_LABEL } from '../credits-copy';

const MAX_SUBJECT_LENGTH = 120;
const MAX_SUBJECT_NAME_LENGTH = 40;

function subjectHeadline(headline: string, maxLength: number): string {
  return ellipsize(collapseHeaderText(headline), maxLength);
}

function monthDay(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function isCalendarMonth(start: Date, lastCoveredDay: Date): boolean {
  if (start.getUTCDate() !== 1) return false;
  if (start.getUTCFullYear() !== lastCoveredDay.getUTCFullYear()) return false;
  if (start.getUTCMonth() !== lastCoveredDay.getUTCMonth()) return false;
  const dayAfter = new Date(lastCoveredDay.getTime() + 24 * 60 * 60 * 1000);
  return dayAfter.getUTCDate() === 1;
}

function periodAnchor(payload: WorkDigestPayload): string {
  const start = new Date(payload.periodStart);
  const lastCoveredDay = new Date(new Date(payload.periodEnd).getTime() - 1);
  const cadence = payload.cadence.toUpperCase();
  if (cadence === 'MONTHLY' && isCalendarMonth(start, lastCoveredDay)) {
    return new Intl.DateTimeFormat('en-US', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(start);
  }
  if (cadence === 'DAILY') return monthDay(start);
  const startText = monthDay(start);
  const endText = monthDay(lastCoveredDay);
  if (
    start.getUTCFullYear() === lastCoveredDay.getUTCFullYear() &&
    start.getUTCMonth() === lastCoveredDay.getUTCMonth() &&
    start.getUTCDate() === lastCoveredDay.getUTCDate()
  ) {
    return startText;
  }
  if (
    start.getUTCFullYear() === lastCoveredDay.getUTCFullYear() &&
    start.getUTCMonth() === lastCoveredDay.getUTCMonth()
  ) {
    return `${startText}-${lastCoveredDay.getUTCDate()}`;
  }
  return `${startText} - ${endText}`;
}

function cadenceLabel(cadence: string): string {
  switch (cadence.toUpperCase()) {
    case 'DAILY':
      return 'Daily digest';
    case 'WEEKLY':
      return 'Weekly digest';
    case 'MONTHLY':
      return 'Monthly digest';
    case 'ON_DEMAND':
      return 'On-demand digest';
    default:
      return 'Work digest';
  }
}

function boundedOrganizationName(payload: WorkDigestPayload): string {
  const organizationName =
    collapseHeaderText(payload.subjectName ?? '') || 'Organization';
  return ellipsize(organizationName, MAX_SUBJECT_NAME_LENGTH);
}

function workDigestSubject(payload: WorkDigestPayload): string {
  const digest = `${cadenceLabel(payload.cadence)} (${periodAnchor(payload)})`;
  const isOrganization = payload.subjectType.toLowerCase() === 'organization';
  const prefix = isOrganization
    ? `${boundedOrganizationName(payload)}: ${digest} - `
    : `${digest}: `;
  return `${prefix}${subjectHeadline(payload.headline, MAX_SUBJECT_LENGTH - prefix.length)}`;
}

function insufficientCreditsSubject(payload: WorkDigestPayload): string {
  const notice = 'Work Digest paused, buy credits to resume';
  if (payload.subjectType.toLowerCase() !== 'organization') return notice;
  return ellipsize(
    `${boundedOrganizationName(payload)}: ${notice}`,
    MAX_SUBJECT_LENGTH,
  );
}

type MetricKey = 'merged' | 'worktrees' | 'plans' | 'cost' | 'turns';

const PRIMARY_METRIC_KEYS: readonly MetricKey[] = [
  'merged',
  'worktrees',
  'plans',
  'cost',
];

const FALLBACK_METRIC_KEYS: readonly MetricKey[] = ['turns'];

function buildMetricCandidates(
  payload: WorkDigestPayload,
): Record<MetricKey, MetricCard | null> {
  return {
    merged: {
      label: 'PRs merged',
      value: formatCount(payload.pullRequestsMerged),
      trend: computeEmailTrend(
        payload.pullRequestsMerged,
        payload.previousPullRequestsMerged,
      ),
    },
    worktrees: {
      label: 'Worktrees',
      value: formatCount(payload.worktreeCount),
      trend: computeEmailTrend(
        payload.worktreeCount,
        payload.previousWorktreeCount,
      ),
    },
    plans: {
      label: 'Plans',
      value: formatCount(payload.planCount),
      trend: computeEmailTrend(payload.planCount, payload.previousPlanCount),
    },
    cost:
      payload.totalCostUsd === null
        ? null
        : {
            label: 'Spend',
            value: formatUsd(payload.totalCostUsd),
            trend: computeEmailTrend(
              payload.totalCostUsd,
              payload.previousTotalCostUsd,
            ),
          },
    turns: {
      label: 'Turns',
      value: formatCount(payload.turnCount),
      trend: null,
    },
  };
}

function buildMetricCards(payload: WorkDigestPayload): MetricCard[] {
  const candidates = buildMetricCandidates(payload);
  const fallbacks: MetricKey[] = [...FALLBACK_METRIC_KEYS];
  const cards: MetricCard[] = [];
  for (const key of PRIMARY_METRIC_KEYS) {
    const primary = candidates[key];
    if (primary !== null) {
      cards.push(primary);
      continue;
    }
    let substitute: MetricCard | null = null;
    while (substitute === null) {
      const fallbackKey = fallbacks.shift();
      if (fallbackKey === undefined) break;
      substitute = candidates[fallbackKey];
    }
    if (substitute !== null) cards.push(substitute);
  }
  return cards;
}

export const workDigestTemplate: RenderableTemplate<WorkDigestPayload> = {
  subject: (payload) =>
    payload.variant === 'insufficient_credits'
      ? insufficientCreditsSubject(payload)
      : workDigestSubject(payload),
  render(payload, { greetingToken, brandDisplayName, logoUrl }) {
    const nudge = payload.variant === 'nudge';
    const insufficientCredits = payload.variant === 'insufficient_credits';
    const metricCards = buildMetricCards(payload);
    return (
      <EmailLayout
        preview={payload.headline}
        greetingToken={greetingToken}
        brandDisplayName={brandDisplayName}
        logoUrl={logoUrl}
        heading={payload.headline}
        paragraphs={[]}
        content={renderRestrictedMarkdown(payload.executiveSummaryMarkdown)}
        detailRows={[]}
        metricCards={nudge || insufficientCredits ? undefined : metricCards}
        ctaLabel={
          insufficientCredits
            ? CREDITS_PURCHASE_LABEL
            : nudge
              ? 'Start working'
              : 'View the full digest'
        }
        ctaHref={payload.viewUrl}
        footer={
          insufficientCredits ? (
            <>
              You received this billing notice because Work Digests are enabled.
              {payload.cadence.toUpperCase() === 'ON_DEMAND' ? null : (
                <>
                  {' '}
                  <Link
                    href={payload.unsubscribeUrl}
                    style={{ color: EMAIL_PALETTE.cta }}
                  >
                    Turn off Work Digests
                  </Link>
                  .
                </>
              )}
            </>
          ) : (
            <>
              You received this email because Work Digests are enabled.{' '}
              <Link
                href={payload.unsubscribeUrl}
                style={{ color: EMAIL_PALETTE.cta }}
              >
                Unsubscribe
              </Link>
              .
            </>
          )
        }
      />
    );
  },
};
