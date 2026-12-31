'use client';

import { useMemo, type JSX } from 'react';
import {
  Button,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  LoadingSpinner,
  Surface,
} from '@canopy/ui-shared/components';
import { markdownDescriptionToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';
import { fetchMemberSharedPipelines } from './profile-api';
import { PipelineList, PipelinesSkeleton } from './profile-lists';
import { useMemberPagedResource } from './use-member-paged-resource';
import { useSettingsPrivacy } from '../../host';
import { joinClassNames } from '../join-class-names';

interface ProfilePipelinesSectionProps {
  orgId: string;
  userId: string;
  /** Display name of the subject, used in the empty-state copy. */
  memberName: string;
}

/**
 * The member's TEAM/ORGANIZATION-shared pipelines in this org, newest-updated
 * first. The web Portal has no pipeline detail route today, so rows are
 * read-only info cards (name + description) rather than links. Visible to every
 * org member regardless of the usage-stats threshold.
 */
export function ProfilePipelinesSection({
  orgId,
  userId,
  memberName,
}: ProfilePipelinesSectionProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const {
    items: pipelines,
    initialLoaded,
    loadingMore,
    error,
    hasMore,
    loadMore,
    retry,
  } = useMemberPagedResource(orgId, userId, fetchMemberSharedPipelines);
  const rows = useMemo(
    () =>
      pipelines.map((pipeline) => ({
        id: pipeline.id,
        name: pipeline.name,
        description: markdownDescriptionToPlainText(pipeline.description),
      })),
    [pipelines],
  );

  if (!initialLoaded) {
    return (
      <div data-testid="profile-pipelines-loading">
        <DelayedLoadingPlaceholder>
          <PipelinesSkeleton />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }

  if (pipelines.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {error ? (
          <ErrorBanner
            errorSource="profile-pipelines-section"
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
              data-testid="profile-pipelines-empty"
            >
              {memberName} hasn&apos;t shared any workflows with this team yet.
            </p>
          </Surface>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <PipelineList pipelines={rows} />

      {error && (
        <ErrorBanner
          errorSource="profile-pipelines-section"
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
            data-testid="profile-pipelines-load-more"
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
