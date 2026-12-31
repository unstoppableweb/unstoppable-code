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
import { fetchMemberSharedRuns } from './profile-api';
import { SharedRunList, SharedRunsSkeleton } from './profile-lists';
import { useMemberPagedResource } from './use-member-paged-resource';

interface ProfileSharedRunsSectionProps {
  orgId: string;
  userId: string;
  /** Display name of the subject, used in the empty-state copy. */
  memberName: string;
}

/**
 * The member's ORGANIZATION-shared runs (sessions) in this org, newest-updated
 * first. Each row links through to the standalone run viewer (`/runs/{id}`). The
 * list is gated by the same membership check the API enforces, so it is visible
 * to every org member regardless of the usage-stats threshold. This is the
 * "profile discovery" counterpart to the org feed's `run_shared` card.
 */
export function ProfileSharedRunsSection({
  orgId,
  userId,
  memberName,
}: ProfileSharedRunsSectionProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const {
    items: runs,
    initialLoaded,
    loadingMore,
    error,
    hasMore,
    loadMore,
    retry,
  } = useMemberPagedResource(orgId, userId, fetchMemberSharedRuns);

  if (!initialLoaded) {
    return (
      <div data-testid="profile-sessions-loading">
        <DelayedLoadingPlaceholder>
          <SharedRunsSkeleton />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }

  if (runs.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {error ? (
          <ErrorBanner
            errorSource="profile-shared-runs-section"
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
              data-testid="profile-sessions-empty"
            >
              {memberName} hasn&apos;t shared any sessions with this team yet.
            </p>
          </Surface>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <SharedRunList runs={runs} />

      {error && (
        <ErrorBanner
          errorSource="profile-shared-runs-section"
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
            data-testid="profile-sessions-load-more"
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
