'use client';

import { type JSX } from 'react';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
  Heading,
} from '@canopy/ui-shared/components';
import type { OrganizationMember } from '@canopy/protocol/settings';
import {
  HeadlineCards,
  HeadlineCardsSkeleton,
} from '../statistics/HeadlineCards';
import { ProfileUsageHeading } from './member-profile-parts';
import { useMemberUsage } from './useMemberUsage';
import { ProfileActivitySection } from './ProfileActivitySection';
import { Surface } from '@canopy/ui-shared/components';

interface ProfileOverviewSectionProps {
  orgId: string;
  userId: string;
  viewerCanViewStats: boolean;
  memberName: string;
  subject: OrganizationMember;
}

export function ProfileOverviewSection({
  orgId,
  userId,
  viewerCanViewStats,
  memberName,
  subject,
}: ProfileOverviewSectionProps): JSX.Element {
  const { usage, loading, error, rangeMs, setRangeMs, retry } = useMemberUsage(
    orgId,
    userId,
    viewerCanViewStats,
  );

  return (
    <div className="flex flex-col gap-8" data-testid="profile-overview">
      {viewerCanViewStats && (
        <section
          className="flex flex-col gap-5"
          data-testid="profile-overview-stats"
        >
          <ProfileUsageHeading
            memberName={memberName}
            rangeMs={rangeMs}
            onRangeChange={setRangeMs}
          />

          <ErrorBanner
            errorSource="profile-overview-section"
            error={error?.copy}
            details={error?.details}
            onRetry={retry}
          />

          {loading && !usage ? (
            <div data-testid="profile-overview-loading">
              <DelayedLoadingPlaceholder>
                <HeadlineCardsSkeleton />
              </DelayedLoadingPlaceholder>
            </div>
          ) : error ? null : !usage ? (
            <Surface variant="dashed">
              <p
                className="px-4 py-12 text-center text-s fg-secondary"
                data-testid="profile-overview-empty"
              >
                No usage data available for this range.
              </p>
            </Surface>
          ) : (
            <HeadlineCards cards={usage.headline} />
          )}
        </section>
      )}

      <section
        className="flex flex-col gap-3"
        data-testid="profile-overview-activity"
      >
        <Heading level={2} variant="title">
          Recent activity
        </Heading>
        <ProfileActivitySection
          orgId={orgId}
          userId={userId}
          subject={subject}
        />
      </section>
    </div>
  );
}
