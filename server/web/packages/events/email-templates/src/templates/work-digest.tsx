import type { WorkDigestPayload } from '@canopy/email-events';
import { Link } from '@react-email/components';
import type { RenderableTemplate } from '../template-model';
import { renderRestrictedMarkdown } from '../markdown';
import { computeEmailTrend, formatCount, formatUsd } from '../formatting';
import { collapseHeaderText, ellipsize } from '../header-text';
import { EmailLayout, EMAIL_PALETTE, type MetricCard } from './layout';
import { CREDITS_PURCHASE_LABEL } from '../credits-copy';

/**
 * Subject-line length before truncation.
 *
 * Mail clients cut display around 70–80 characters anyway, and the headline is
 * schema-bounded at 1000 — long enough to make an unreadable header.
 */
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

/**
 * True only when `[start, lastCoveredDay]` is exactly one calendar month —
 * first of the month through its final day, same month and year.
 */
function isCalendarMonth(start: Date, lastCoveredDay: Date): boolean {
  if (start.getUTCDate() !== 1) return false;
  if (start.getUTCFullYear() !== lastCoveredDay.getUTCFullYear()) return false;
  if (start.getUTCMonth() !== lastCoveredDay.getUTCMonth()) return false;
  const dayAfter = new Date(lastCoveredDay.getTime() + 24 * 60 * 60 * 1000);
  return dayAfter.getUTCDate() === 1;
}

function periodAnchor(payload: WorkDigestPayload): string {
  const start = new Date(payload.periodStart);
  // `periodEnd` is exclusive everywhere upstream (the rollup queries with
  // `lt: periodEnd`, and the narrative prompt says "end exclusive"), so the
  // last covered day is the instant before it. Formatting `periodEnd` directly
  // advertised a day the digest does not cover: `[Aug 14, Aug 21)` rendered as
  // "Aug 14-21" rather than "Aug 14-20".
  const lastCoveredDay = new Date(new Date(payload.periodEnd).getTime() - 1);
  const cadence = payload.cadence.toUpperCase();
  // Only a true calendar month may use the "July 2026" shorthand. Monthly
  // digests support a configurable anchor day, so a [Jul 15, Aug 15) period is
  // a monthly digest that is NOT July — labelling it "July 2026" would omit
  // half its actual range and imply a calendar-month report.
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
  // Year compared as well as month, matching `isCalendarMonth`. Without it an
  // ON_DEMAND period spanning a year or more that starts and ends in the same
  // calendar month rendered as e.g. `Dec 20-19`.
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
  // The documented 120-character cap applies to every subject variant. This
  // one cannot exceed it arithmetically today, but enforcing it here keeps the
  // invariant true by construction rather than by coincidence.
  return ellipsize(
    `${boundedOrganizationName(payload)}: ${notice}`,
    MAX_SUBJECT_LENGTH,
  );
}

/**
 * Every metric the digest headline strip can draw from.
 *
 * Keys mirror the web report's metric keys so the two surfaces stay
 * describable by the same vocabulary.
 */
type MetricKey = 'merged' | 'worktrees' | 'plans' | 'cost' | 'turns';

/**
 * The ordered four cards the strip renders, outcome first and cost last.
 *
 * `PRs merged` leads because it is the only card representing shipped, merged
 * reality. `Worktrees` is breadth: the distinct threads of work run in the
 * period. `Plans` is deliberate designed work, a real artifact rather than
 * activity. `Spend` closes the row, cost reported after the output it bought.
 *
 * Four is a design constraint, not a layout one. `metricColumnWidth` in
 * `layout.tsx` derives the desktop column width from the card count, so a
 * short row still renders correctly — the strip does not break at three.
 * What four buys is a clean 2-up mobile grid (`.cn-metric` is a fixed 50%
 * regardless of count, so an odd count leaves a ragged last row) and parity
 * with the report's `sm:grid-cols-4`. Keep it at four for those reasons
 * rather than because the layout would otherwise fall apart.
 *
 * User and organization digests deliberately share one order: a single order
 * for both subject types keeps this template free of any subject-type branch,
 * which is the whole reason the email set is declared once here rather than
 * mirroring the web report's two sets.
 *
 * The cost is a known divergence. The web report gives an org viewer
 * `Contributors` in slot 3, so an org owner reads `[PRs merged, Worktrees,
 * Plans, Spend]` in the email and `[PRs merged, Worktrees, Contributors,
 * Spend]` after clicking through. Closing that gap means either a
 * subject-type branch here or adding `previousContributorCount` to
 * `WorkDigestPayloadSchema` (additive, but it regenerates the Avro schema and
 * its digest). Neither is worth it for one slot; the divergence is accepted
 * deliberately, not overlooked.
 */
const PRIMARY_METRIC_KEYS: readonly MetricKey[] = [
  'merged',
  'worktrees',
  'plans',
  'cost',
];

/**
 * Substituted into a primary card's slot when that primary has no value, so
 * the order and the four-card count both hold.
 *
 * `Spend` is the only withholdable primary (`totalCostUsd` is the sole
 * nullable metric on the payload), so `Turns` is the whole chain. It renders
 * without a trend chip because the payload carries no `previousTurnCount`;
 * adding one would be an email data-contract change. That only shows on the
 * cost-withheld path, which already rendered a chip-less dead `—` card
 * before this fallback existed.
 *
 * Note this diverges from the web report on the org path: `Plans` is already
 * a primary here, so it cannot also be a fallback, leaving `Turns` to fill
 * the withheld `Spend` slot — whereas `ORGANIZATION_FALLBACK_KEYS` in
 * `apps/web/src/components/digests/digest-metrics.ts` ranks `plans` first and
 * so never surfaces `Turns` at all. An org recipient below
 * `usageStatsMinRole` therefore sees `Turns` in the email and `Plans` on the
 * report. This is a presentation difference, not a disclosure one:
 * `projectMetrics` keeps `turnTotals.turnCount` in the projection for every
 * viewer and scopes `usageStatsMinRole` to per-member turn counts, so the
 * aggregate is intentionally ungated on both surfaces.
 */
const FALLBACK_METRIC_KEYS: readonly MetricKey[] = ['turns'];

/**
 * Build every candidate card. A `null` entry means the metric has no value for
 * this payload and cannot occupy a slot.
 */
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

/**
 * Resolve the ranked set: walk the primaries, replacing any valueless primary
 * in place with the next fallback that has a value. Each fallback is consumed
 * at most once, and a slot is dropped only when the chain is exhausted.
 *
 * The drop-on-exhaustion branch is unreachable for the email as the schema
 * stands: `totalCostUsd` is the only nullable metric on `WorkDigestPayload`
 * and `turnCount` is non-nullable, so `cost` is the one primary that can go
 * missing, `turns` always has a value to replace it with, and this always
 * returns exactly four cards. It is kept for contract symmetry with the web
 * resolver in `apps/web/src/components/digests/digest-metrics.ts`, which faces
 * loosely-typed projection data and does need it — so do not go looking for
 * the payload that triggers it here; the Avro/Zod contract forbids one.
 */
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
              {/* Only a scheduled cadence's `unsubscribeUrl` turns something
                  off; an on-demand digest's points at the settings page, and
                  an on-demand notice has nothing to turn off. */}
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
