'use client';

import type { JSX, ReactNode } from 'react';
import type { DigestReportData } from '@canopy/protocol/settings';
import {
  Stack,
  Fact,
  FactList,
  Heading,
  Surface,
} from '@canopy/ui-shared/components';
import {
  formatCountExact,
  formatImpactScore,
  formatUsdExact,
} from '@canopy/ui-shared/lib';
import { SettingsLink, useSettingsPrivacy } from '../host';
import { joinClassNames } from './digest-class-names';
import { cadenceLabel, formatDigestPeriod } from './digest-format';
import { readContributorMetrics, readHeadlineMetrics } from './digest-metrics';
import { TrendIndicator } from '../organization/statistics/TrendIndicator';

const DIGEST_PROSE_CLASS =
  'prose prose-sm [--tw-prose-body:var(--fg-primary)] dark:prose-invert max-w-none break-words prose-pre:overflow-x-auto prose-headings:fg-primary prose-strong:fg-primary';

export interface DigestReportFrameProps {
  readonly digest: DigestReportData;
  readonly memberLinksOrgId: string | null;
  readonly renderMarkdown: (markdown: string) => ReactNode;
}

export function DigestReportFrame({
  digest,
  memberLinksOrgId,
  renderMarkdown,
}: DigestReportFrameProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const metrics = readHeadlineMetrics(digest.metrics, digest.subjectType);
  const contributors = readContributorMetrics(digest.metrics, {
    orgId: memberLinksOrgId,
  });

  return (
    <article className="flex flex-col gap-6" data-testid="digest-report">
      <Stack as="header" gap="tight">
        <p className="text-xs fg-secondary">
          {cadenceLabel(digest.cadence)} ·{' '}
          {formatDigestPeriod(digest.periodStart, digest.periodEnd)}
        </p>
        <Heading level={1} variant="page" data-testid="digest-report-headline">
          <span className={blockClassName === '' ? undefined : blockClassName}>
            {digest.headline ?? 'Work digest'}
          </span>
        </Heading>
      </Stack>

      <FactList
        layout="stacked"
        columns={4}
        valueSize="large"
        labelTone="secondary"
        columnGap="3"
        rowGap="3"
        dataTestId="digest-report-metrics"
      >
        {metrics.map((metric) => (
          <Fact
            key={metric.key}
            label={metric.label}
            testId={`digest-metric-${metric.key}`}
          >
            <div>
              {metric.value === null
                ? '—'
                : metric.key === 'cost'
                  ? formatUsdExact(metric.value)
                  : formatCountExact(metric.value)}
            </div>
            {metric.value !== null && (
              <TrendIndicator
                current={metric.value}
                previous={metric.previousValue}
                scheme="flex"
                requireComputablePercent
                data-testid={`digest-metric-${metric.key}-trend`}
              />
            )}
          </Fact>
        ))}
      </FactList>

      {digest.variant === 'NUDGE' ? (
        <Surface
          variant="elevated"
          corner="16"
          data-testid="digest-quiet-period"
        >
          <div className="p-5">
            <Heading level={2} variant="section">
              Quiet period
            </Heading>
            <div
              className={joinClassNames(
                `pt-2 ${DIGEST_PROSE_CLASS}`,
                blockClassName,
              )}
            >
              {renderMarkdown(
                digest.executiveSummaryMarkdown ??
                  'There was not enough activity for a full report.',
              )}
            </div>
          </div>
        </Surface>
      ) : (
        <Surface variant="elevated" corner="16">
          <div className="p-5">
            <div className={joinClassNames(DIGEST_PROSE_CLASS, blockClassName)}>
              {renderMarkdown(digest.bodyMarkdown ?? '')}
            </div>
          </div>
        </Surface>
      )}

      {digest.subjectType === 'ORGANIZATION' &&
        (contributors.rows.length > 0 || contributors.remainderCount > 0) && (
          <Surface
            gap="item"
            as="section"
            variant="elevated"
            corner="16"
            aria-labelledby="digest-contributors-heading"
            data-testid="digest-contributors"
          >
            <div className="p-5">
              <Heading
                level={2}
                variant="section"
                id="digest-contributors-heading"
              >
                Team
              </Heading>
              <ol className="divide-y">
                {contributors.rows.map((contributor) => (
                  <li
                    key={contributor.key}
                    className="flex items-center justify-between gap-4 py-2 text-s"
                    data-testid="digest-contributor-row"
                  >
                    <span
                      className={joinClassNames(
                        'min-w-0 truncate font-medium fg-primary',
                        blockClassName,
                      )}
                    >
                      {contributor.href === null ? (
                        contributor.name
                      ) : (
                        <SettingsLink
                          href={contributor.href}
                          className="hover:underline"
                        >
                          {contributor.name}
                        </SettingsLink>
                      )}
                    </span>
                    <span className="flex shrink-0 items-baseline gap-2">
                      {contributor.impactScore !== null && (
                        <span
                          className="font-medium fg-primary"
                          data-testid="digest-contributor-impact"
                        >
                          {formatImpactScore(contributor.impactScore)} impact
                        </span>
                      )}
                      <span className="fg-secondary">
                        {formatCountExact(contributor.turns)} turns ·{' '}
                        {formatUsdExact(contributor.costUsd)}
                      </span>
                    </span>
                  </li>
                ))}
              </ol>
              {contributors.remainderCount > 0 && (
                <p
                  className="text-xs fg-secondary"
                  data-testid="digest-contributors-remainder"
                >
                  and {formatCountExact(contributors.remainderCount)} more
                  contributor
                  {contributors.remainderCount === 1 ? '' : 's'}
                </p>
              )}
            </div>
          </Surface>
        )}
    </article>
  );
}
