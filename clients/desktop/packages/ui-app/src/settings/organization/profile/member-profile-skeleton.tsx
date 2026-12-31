'use client';

import type { JSX } from 'react';
import type { MemberProfileHeader } from '@canopy/protocol/team';
import type { SettingsRoute } from '@canopy/protocol/settings';
import { canViewUsageStats } from '@canopy/protocol/settings/organization-permissions';
import { useOptionalSettingsStore } from '@canopy/app-state/settings';
import { Heading, Skeleton } from '@canopy/ui-shared/components';
import { useSettingsSearchParams } from '../../host';
import { useOrganizationHeaderModel } from '../organization-header-model';
import { HeadlineCardsSkeleton } from '../statistics/HeadlineCards';
import { TeamFeedSkeleton } from '../team-feed-skeleton';
import {
  isProfileTab,
  ProfileBackLink,
  ProfilePlansTab,
  ProfileSessionsTab,
  ProfileTabBar,
  ProfileUsageHeading,
  type ProfileTab,
} from './member-profile-parts';
import { ProfileHeaderView } from './profile-header-view';
import {
  ApprovedPlansSkeleton,
  ExpensiveRunsSkeleton,
  PipelinesSkeleton,
  ProfileDigestsSkeleton,
  ProfileRunsHeading,
  ProfileRunsRestricted,
  SharedPlansSkeleton,
  SharedRunsSkeleton,
} from './profile-lists';
import { DEFAULT_USAGE_RANGE_MS } from './UsageRangeSelect';

const noop = (): void => undefined;

/** A plain sample member: a name, an email and a join date. */
const SAMPLE_MEMBER: MemberProfileHeader = {
  id: 'sample-member',
  name: 'Sample member',
  email: 'member@example.com',
  image: null,
  role: 'MEMBER',
  memberSinceIso: '2026-01-01T12:00:00.000Z',
};

/** The organization's usage-stats threshold when it was never changed. */
const DEFAULT_USAGE_STATS_MIN_ROLE = 'ADMIN';

/**
 * Whether the viewer may see usage, as the page's `viewerCanViewStats`
 * says: from the cached organization detail when a tab loaded it, else the
 * viewer's bootstrap role against the default threshold. Knowing neither, it
 * assumes they may, which draws the larger page.
 */
function useViewerCanViewStats(orgId: string): boolean {
  const detail = useOptionalSettingsStore(
    (state) => state.organizationDetails[orgId],
  );
  const model = useOrganizationHeaderModel(orgId);
  if (detail !== undefined) return detail.canViewUsageStats;
  if (model === null) return true;
  return canViewUsageStats(model.viewerRole, DEFAULT_USAGE_STATS_MIN_ROLE);
}

/** The Overview as its sections first render: usage, then the activity. */
function OverviewSkeleton({
  orgId,
  canViewStats,
}: {
  readonly orgId: string;
  readonly canViewStats: boolean;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-8">
      {canViewStats && (
        <section className="flex flex-col gap-5">
          <Skeleton loading className="w-full">
            <ProfileUsageHeading
              memberName={SAMPLE_MEMBER.name}
              rangeMs={DEFAULT_USAGE_RANGE_MS}
              onRangeChange={noop}
            />
          </Skeleton>
          <HeadlineCardsSkeleton label="Loading usage" />
        </section>
      )}
      <section className="flex flex-col gap-3">
        <Heading level={2} variant="title">
          Recent activity
        </Heading>
        <TeamFeedSkeleton orgId={orgId} label="Loading activity" />
      </section>
    </div>
  );
}

/** The most expensive sessions as `ProfileRunsSection` first renders. */
function ExpensiveSessionsSkeleton({
  canViewStats,
}: {
  readonly canViewStats: boolean;
}): JSX.Element {
  if (!canViewStats) {
    return (
      <Skeleton loading label="Loading sessions" className="w-full">
        <ProfileRunsRestricted memberName={SAMPLE_MEMBER.name} />
      </Skeleton>
    );
  }
  return (
    <section className="flex flex-col gap-5">
      <div className="contents" inert>
        <ProfileRunsHeading
          rangeMs={DEFAULT_USAGE_RANGE_MS}
          onRangeChange={noop}
        />
      </div>
      <ExpensiveRunsSkeleton />
    </section>
  );
}

function TabSkeleton({
  tab,
  orgId,
  canViewStats,
}: {
  readonly tab: ProfileTab;
  readonly orgId: string;
  readonly canViewStats: boolean;
}): JSX.Element {
  switch (tab) {
    case 'overview':
      return <OverviewSkeleton orgId={orgId} canViewStats={canViewStats} />;
    case 'digests':
      // Another member's digests: the viewer's own profile is not known yet.
      return (
        <ProfileDigestsSkeleton
          orgId={orgId}
          userId={SAMPLE_MEMBER.id}
          memberName={SAMPLE_MEMBER.name}
          isOwnProfile={false}
        />
      );
    case 'runs':
      return (
        <ProfileSessionsTab
          sharedSessions={<SharedRunsSkeleton />}
          expensiveSessions={
            <ExpensiveSessionsSkeleton canViewStats={canViewStats} />
          }
        />
      );
    case 'plans':
      return (
        <ProfilePlansTab
          sharedPlans={<SharedPlansSkeleton />}
          implementedPlans={<ApprovedPlansSkeleton />}
        />
      );
    case 'pipelines':
      return <PipelinesSkeleton />;
  }
}

/**
 * The tab comes from `?tab=`, as the page reads it. A `digests` link
 * assumes the profile offers Digests: the page falls back to Overview only
 * when it doesn't, which only the page data says.
 */
function MemberLoadingBody({ orgId }: { readonly orgId: string }): JSX.Element {
  const searchParams = useSettingsSearchParams();
  const tabParam = searchParams.get('tab');
  const tab: ProfileTab = isProfileTab(tabParam) ? tabParam : 'overview';
  const orgName = useOrganizationHeaderModel(orgId)?.name ?? 'Organization';
  const canViewStats = useViewerCanViewStats(orgId);
  return (
    <div className="flex flex-col gap-6">
      <Skeleton loading label="Loading the profile" className="w-full">
        <div className="flex flex-col gap-6">
          <ProfileBackLink orgId={orgId} orgName={orgName} />
          <ProfileHeaderView member={SAMPLE_MEMBER} />
        </div>
      </Skeleton>
      <div className="contents" inert>
        <ProfileTabBar
          showDigestsTab={tab === 'digests'}
          value={tab}
          onChange={noop}
        />
      </div>
      <TabSkeleton tab={tab} orgId={orgId} canViewStats={canViewStats} />
    </div>
  );
}

/**
 * The `organization.member` route's loading body: the profile's back link
 * and header measured from a sample member, its tabs (inert) as themselves,
 * and the `?tab=` view as its sections first render, so the page replaces
 * it in place.
 */
export function OrganizationMemberLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  const orgId = route.scope === 'organization' ? route.organizationId : '';
  return <MemberLoadingBody orgId={orgId} />;
}
