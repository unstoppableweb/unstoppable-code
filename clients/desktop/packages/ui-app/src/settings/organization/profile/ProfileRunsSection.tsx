'use client';

import { type JSX } from 'react';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Surface,
} from '@canopy/ui-shared/components';
import { MostExpensiveRuns } from '../statistics/MostExpensiveRuns';
import {
  ExpensiveRunsSkeleton,
  ProfileRunsHeading,
  ProfileRunsRestricted,
} from './profile-lists';
import { useMemberUsage } from './useMemberUsage';

interface ProfileRunsSectionProps {
  orgId: string;
  userId: string;
  /**
   * Whether the viewer clears the org's `usageStatsMinRole`. When false the
   * whole tab is the restricted notice — runs are cost data and stay gated.
   */
  viewerCanViewStats: boolean;
  /** Owners with the transcript browser on get a transcript link per row. */
  viewerCanViewTranscripts?: boolean;
  memberName: string;
}

/**
 * Runs tab: the subject's most expensive agent runs for a selectable range,
 * gated on the org's usage-stats threshold (same gate as the Overview headline
 * stats). This is the deeper cost breakdown that used to sit on the Overview
 * before the activity feed took that spot.
 */
export function ProfileRunsSection({
  orgId,
  userId,
  viewerCanViewStats,
  viewerCanViewTranscripts = false,
  memberName,
}: ProfileRunsSectionProps): JSX.Element {
  const { usage, loading, error, rangeMs, setRangeMs, retry } = useMemberUsage(
    orgId,
    userId,
    viewerCanViewStats,
  );

  if (!viewerCanViewStats) {
    return <ProfileRunsRestricted memberName={memberName} />;
  }

  return (
    <section className="flex flex-col gap-5" data-testid="profile-runs">
      <ProfileRunsHeading rangeMs={rangeMs} onRangeChange={setRangeMs} />

      <ErrorBanner
        errorSource="profile-runs-section"
        error={error?.copy}
        details={error?.details}
        onRetry={retry}
      />

      {loading && !usage ? (
        <div data-testid="profile-runs-loading">
          <DelayedLoadingPlaceholder>
            <ExpensiveRunsSkeleton />
          </DelayedLoadingPlaceholder>
        </div>
      ) : error ? null : !usage ? (
        <Surface variant="dashed">
          <p
            className="px-4 py-12 text-center text-s fg-secondary"
            data-testid="profile-runs-empty"
          >
            No usage data available for this range.
          </p>
        </Surface>
      ) : (
        <Surface variant="elevated" corner="16" padding="default">
          <MostExpensiveRuns
            runs={usage.mostExpensiveRuns}
            transcriptOrgId={viewerCanViewTranscripts ? orgId : undefined}
          />
        </Surface>
      )}
    </section>
  );
}
