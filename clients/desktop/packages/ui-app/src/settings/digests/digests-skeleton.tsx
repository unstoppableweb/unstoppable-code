'use client';

import type { JSX } from 'react';
import type { DigestReportData } from '@canopy/protocol/settings';
import {
  Button,
  DigestRequestSurface,
  Heading,
  SKELETON_KEEP,
  Skeleton,
} from '@canopy/ui-shared/components';
import { ShareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';
import { DigestDetailNavigation } from './digest-detail-navigation';
import { DigestList, type DigestListItem } from './digest-list';
import { DigestReportFrame } from './digest-report-frame';
import {
  DigestRequestFields,
  DigestRequestIntro,
} from './digest-request-form-view';

const noop = (): void => undefined;

const SAMPLE_DIGESTS: readonly DigestListItem[] = [
  {
    externalId: 'sample-digest-1',
    cadence: 'WEEKLY',
    periodStart: '2026-01-05T00:00:00.000Z',
    periodEnd: '2026-01-12T00:00:00.000Z',
    headline: 'Shipped the checkout retry fix',
    variant: 'FULL',
    status: 'READY',
    createdAt: '2026-01-12T00:00:00.000Z',
    billedCredits: null,
  },
  {
    externalId: 'sample-digest-2',
    cadence: 'WEEKLY',
    periodStart: '2025-12-29T00:00:00.000Z',
    periodEnd: '2026-01-05T00:00:00.000Z',
    headline: 'Reviewed the new billing plan',
    variant: 'FULL',
    status: 'READY',
    createdAt: '2026-01-05T00:00:00.000Z',
    billedCredits: null,
  },
];

function RequestFormSample(): JSX.Element {
  return (
    <DigestRequestSurface testId="sample-digest-request">
      <div {...SKELETON_KEEP}>
        <DigestRequestIntro testIdPrefix="sample" />
      </div>
      <DigestRequestFields
        testIdPrefix="sample"
        startDate=""
        endDate=""
        maxDate={null}
        locked={false}
        canSubmit={false}
        submitting={false}
        onStartDateChange={noop}
        onEndDateChange={noop}
        onSubmit={noop}
      />
    </DigestRequestSurface>
  );
}

function DigestArchiveSkeleton({
  request,
}: {
  readonly request: boolean;
}): JSX.Element {
  return (
    <Skeleton loading label="Loading digests">
      <div className="flex flex-col gap-4">
        {request ? <RequestFormSample /> : null}
        <div className="pt-1 flex flex-col gap-3">
          <Heading level={3} variant="title" {...SKELETON_KEEP}>
            Past digests
          </Heading>
          <DigestList
            digests={SAMPLE_DIGESTS}
            basePath=""
            emptyMessage="No digests yet."
          />
        </div>
      </div>
    </Skeleton>
  );
}

export function accountDigestsLoadingBody(): JSX.Element {
  return <DigestArchiveSkeleton request />;
}

export function organizationDigestsLoadingBody(): JSX.Element {
  return <DigestArchiveSkeleton request={false} />;
}

const SAMPLE_REPORT: DigestReportData = {
  externalId: 'sample-digest',
  subjectType: 'USER',
  cadence: 'WEEKLY',
  periodStart: '2026-01-05T00:00:00.000Z',
  periodEnd: '2026-01-12T00:00:00.000Z',
  headline: 'Shipped the checkout retry fix',
  executiveSummaryMarkdown: null,
  bodyMarkdown: null,
  metrics: {
    mergedPullRequestCount: 12,
    worktreeCount: 8,
    planCount: 3,
    turnTotals: { totalCostUsd: 42.5, turnCount: 300 },
  },
  variant: 'FULL',
};

const SAMPLE_REPORT_BODY = (
  <>
    <p>This week you shipped the checkout retry fix.</p>
    <p>Two smaller fixes went out beside it.</p>
    <p>Reviewed two plans and closed the release.</p>
  </>
);

function DigestReportSample({
  settings,
}: {
  readonly settings: boolean;
}): JSX.Element {
  return (
    <>
      <DigestReportFrame
        digest={SAMPLE_REPORT}
        memberLinksOrgId={null}
        renderMarkdown={() => SAMPLE_REPORT_BODY}
      />
      <DigestDetailNavigation
        olderHref={null}
        newerHref={null}
        settingsHref={settings ? '#' : null}
      />
    </>
  );
}

function DigestDetailHeaderSample({
  share,
}: {
  readonly share: boolean;
}): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-s font-medium fg-accent" {...SKELETON_KEEP}>
        ← All digests
      </span>
      {share ? (
        <div className="shrink-0">
          <Button variant="secondary" size="compact" onClick={noop}>
            <ShareIcon size={16} aria-hidden="true" />
            Share
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function accountDigestLoadingBody(): JSX.Element {
  return (
    <Skeleton loading label="Loading digest">
      <div className="flex flex-col gap-4">
        <DigestDetailHeaderSample share />
        <DigestReportSample settings />
      </div>
    </Skeleton>
  );
}

export function organizationDigestLoadingBody(): JSX.Element {
  return (
    <SettingsPageColumn as="main">
      <div className="flex w-full max-w-3xl flex-col gap-4">
        <Skeleton loading label="Loading digest">
          <div className="flex flex-col gap-4">
            <DigestDetailHeaderSample share={false} />
            <DigestReportSample settings={false} />
          </div>
        </Skeleton>
      </div>
    </SettingsPageColumn>
  );
}

export function organizationMemberDigestLoadingBody(): JSX.Element {
  return (
    <SettingsPageColumn>
      <div className="flex w-full max-w-3xl flex-col gap-4">
        <Skeleton loading label="Loading digest">
          <div className="flex flex-col gap-4">
            <span className="text-s font-medium fg-secondary">
              ← Back to Sample member&rsquo;s digests
            </span>
            <DigestReportSample settings={false} />
          </div>
        </Skeleton>
      </div>
    </SettingsPageColumn>
  );
}
