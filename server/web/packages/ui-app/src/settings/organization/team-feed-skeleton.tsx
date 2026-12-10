'use client';

import type { JSX } from 'react';
import type {
  FeedItemType,
  PlanSharedFeedItem,
  WorktreeStartedFeedItem,
} from '@canopy/protocol';
import type { OrganizationMember } from '@canopy/protocol/settings/organization';
import type { SettingsRoute } from '@canopy/protocol/settings';
import { Skeleton } from '@canopy/ui-shared/components';
import { useOrganizationHeaderModel } from './organization-header-model';
import { PlanSharedCard, WorktreeStartedCard } from './team-feed-card-shell';
import { TeamFeedToolbar } from './team-feed-toolbar';

const SAMPLE_TIME = '2026-01-01T12:00:00.000Z';

/**
 * Plain sample cards: a short title or branch per card, with no chips,
 * summaries or links beyond the card's own chrome.
 */
const SAMPLE_PLAN_SHARED: PlanSharedFeedItem = {
  id: 'sample-feed-item-1',
  type: 'plan_shared',
  occurredAt: SAMPLE_TIME,
  actor: { userId: 'sample-actor', displayName: 'Sample member' },
  worktreeId: null,
  sharedPlanId: 'sample-plan',
  title: 'Checkout retry fix',
  shareScope: 'organization',
};

const SAMPLE_WORKTREE_STARTED: WorktreeStartedFeedItem = {
  id: 'sample-feed-item-2',
  type: 'worktree_started',
  occurredAt: SAMPLE_TIME,
  actor: { userId: 'sample-actor', displayName: 'Sample member' },
  worktreeId: null,
  branchName: 'fix-checkout',
  workspaceName: 'Web app',
};

interface TeamFeedSkeletonProps {
  orgId: string;
  /** What the status region announces while loading. */
  label: string;
}

/**
 * The activity feed's loading state: the feed's own cards with sample data
 * inside `Skeleton`, so skullet measures them into bars and the loaded feed
 * replaces the skeleton in place.
 */
export function TeamFeedSkeleton({
  orgId,
  label,
}: TeamFeedSkeletonProps): JSX.Element {
  return (
    <Skeleton loading label={label} testId="settings-skeleton-list">
      <div className="flex flex-col gap-3">
        <PlanSharedCard
          item={SAMPLE_PLAN_SHARED}
          orgId={orgId}
          highlighted={false}
        />
        <WorktreeStartedCard
          item={SAMPLE_WORKTREE_STARTED}
          orgId={orgId}
          highlighted={false}
        />
      </div>
    </Skeleton>
  );
}

const noop = (): void => undefined;

/**
 * Any member: the toolbar shows its member filter whenever one is listed,
 * which the section does for every organization but the personal one.
 */
const SAMPLE_MEMBERS: readonly OrganizationMember[] = [
  {
    id: 'sample-member',
    name: 'Sample member',
    email: '',
    image: null,
    role: 'MEMBER',
    subTeamIds: [],
  },
];

const NO_TYPES: ReadonlySet<FeedItemType> = new Set();

/**
 * Whether the organization is personal comes from the cached detail or
 * bootstrap membership, as the page's header reads it; unknown, it is not.
 */
function FeedLoadingBody({ orgId }: { readonly orgId: string }): JSX.Element {
  const personal = useOrganizationHeaderModel(orgId)?.isPersonal === true;
  return (
    <section className="flex flex-col gap-4">
      <div className="contents" inert>
        <TeamFeedToolbar
          searchInput=""
          onSearchChange={noop}
          members={personal ? [] : SAMPLE_MEMBERS}
          selectedMember=""
          onMemberChange={noop}
          selectedTypes={NO_TYPES}
          onToggleType={noop}
          hasActiveFilters={false}
          onClearFilters={noop}
        />
      </div>
      <TeamFeedSkeleton orgId={orgId} label="Loading the timeline" />
    </section>
  );
}

/**
 * The `organization.feed` and `organization.feedItem` routes' loading body:
 * the Timeline section as it first renders, its toolbar unfiltered above the
 * feed's skeleton, so the section replaces it in place. The toolbar is
 * inert until the section's own takes over.
 */
export function OrganizationFeedLoadingBody(route: SettingsRoute): JSX.Element {
  const orgId = route.scope === 'organization' ? route.organizationId : '';
  return <FeedLoadingBody orgId={orgId} />;
}
