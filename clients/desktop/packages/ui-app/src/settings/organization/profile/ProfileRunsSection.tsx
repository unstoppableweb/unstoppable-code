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
  viewerCanViewStats: boolean;
  viewerCanViewTranscripts?: boolean;
  memberName: string;
}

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
