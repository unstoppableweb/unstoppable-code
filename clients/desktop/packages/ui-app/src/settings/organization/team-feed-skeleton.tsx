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
  label: string;
}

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

export function OrganizationFeedLoadingBody(route: SettingsRoute): JSX.Element {
  const orgId = route.scope === 'organization' ? route.organizationId : '';
  return <FeedLoadingBody orgId={orgId} />;
}
