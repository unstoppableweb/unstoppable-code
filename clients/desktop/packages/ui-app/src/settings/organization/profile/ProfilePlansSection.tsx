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
import { fetchMemberSharedPlans } from './profile-api';
import { PlanList, SharedPlansSkeleton } from './profile-lists';
import { useMemberPagedResource } from './use-member-paged-resource';

interface ProfilePlansSectionProps {
  orgId: string;
  userId: string;
  /** Display name of the subject, used in the empty-state copy. */
  memberName: string;
}

/**
 * The member's TEAM/ORGANIZATION-shared plans in this org, newest-updated
 * first. Each row links through to the plan detail route. The list is gated by
 * the same membership check the API enforces, so it is visible to every org
 * member regardless of the usage-stats threshold.
 */
export function ProfilePlansSection({
  orgId,
  userId,
  memberName,
}: ProfilePlansSectionProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const {
    items: plans,
    initialLoaded,
    loadingMore,
    error,
    hasMore,
    loadMore,
    retry,
  } = useMemberPagedResource(orgId, userId, fetchMemberSharedPlans);

  if (!initialLoaded) {
    return (
      <div data-testid="profile-plans-loading">
        <DelayedLoadingPlaceholder>
          <SharedPlansSkeleton />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }

  if (plans.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {error ? (
          <ErrorBanner
            errorSource="profile-plans-section"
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
              data-testid="profile-plans-empty"
            >
              {memberName} hasn&apos;t shared any plans with this team yet.
            </p>
          </Surface>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <PlanList plans={plans} />

      {error && (
        <ErrorBanner
          errorSource="profile-plans-section"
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
            data-testid="profile-plans-load-more"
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
