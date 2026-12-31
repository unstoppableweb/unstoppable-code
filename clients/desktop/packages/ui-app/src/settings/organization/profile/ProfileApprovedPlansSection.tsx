'use client';

import type { JSX } from 'react';
import { useSettingsPrivacy } from '../../host';
import { joinClassNames } from '../join-class-names';
import {
  Button,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  LoadingSpinner,
  Surface,
} from '@canopy/ui-shared/components';
import { fetchMemberApprovedPlans } from './profile-api';
import { ApprovedPlanList, ApprovedPlansSkeleton } from './profile-lists';
import { useMemberPagedResource } from './use-member-paged-resource';

interface ProfileApprovedPlansSectionProps {
  orgId: string;
  userId: string;
  /** Display name of the subject, used in the empty-state copy. */
  memberName: string;
}

/**
 * The approved (telemetry) plans a member has started implementing in this org,
 * newest-first. Each row links to the read-only `/plans/implemented/{id}` viewer.
 * These are point-in-time snapshots distinct from the shared plans above, gated
 * by the same membership check the API enforces.
 */
export function ProfileApprovedPlansSection({
  orgId,
  userId,
  memberName,
}: ProfileApprovedPlansSectionProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const {
    items: plans,
    initialLoaded,
    loadingMore,
    error,
    hasMore,
    loadMore,
    retry,
  } = useMemberPagedResource(orgId, userId, fetchMemberApprovedPlans);

  if (!initialLoaded) {
    return (
      <div data-testid="profile-approved-plans-loading">
        <DelayedLoadingPlaceholder>
          <ApprovedPlansSkeleton />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }

  if (plans.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {error ? (
          <ErrorBanner
            errorSource="profile-approved-plans-section"
            error={error?.copy}
            details={error?.details}
            onRetry={retry}
          />
        ) : (
          <Surface variant="dashed">
            <p
              className={joinClassNames(
                'px-4 py-12 text-center text-s fg-secondary',
                blockClassName,
              )}
              data-testid="profile-approved-plans-empty"
            >
              {memberName} hasn&apos;t started implementing any plans yet.
            </p>
          </Surface>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <ApprovedPlanList plans={plans} />

      {error && (
        <ErrorBanner
          errorSource="profile-approved-plans-section"
          error={error?.copy}
          details={error?.details}
          onRetry={retry}
        />
      )}

      {hasMore && (
        <div className="flex justify-center py-2">
          <Button
            size="compact"
            onClick={() => void loadMore()}
            disabled={loadingMore}
            data-testid="profile-approved-plans-load-more"
          >
            {loadingMore ? (
              <>
                <LoadingSpinner />
                <span className="sr-only">Loading more</span>
              </>
            ) : (
              'Load more'
            )}
          </Button>
        </div>
      )}
    </div>
  );
}
