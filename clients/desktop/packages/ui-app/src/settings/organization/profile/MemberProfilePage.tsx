'use client';

import { useCallback, useEffect, useMemo, type JSX } from 'react';
import type { MemberProfileHeader } from '@canopy/protocol/team';
import type { OrganizationMember } from '@canopy/protocol/settings';
import {
  useSettingsPathname,
  useSettingsRouter,
  useSettingsSearchParams,
} from '../../host';
import { useViewerDataSharing } from '../use-viewer-data-sharing';
import { OrganizationDataSharingOptIn } from '../web-data-sharing-opt-in';
import {
  isProfileTab,
  ProfileBackLink,
  ProfilePlansTab,
  ProfileSessionsTab,
  ProfileTabBar,
  type ProfileTab,
} from './member-profile-parts';
import { ProfileHeader } from './ProfileHeader';
import type { ProfileEditTarget } from './use-profile-editor';
import { ProfileOverviewSection } from './ProfileOverviewSection';
import { ProfileRunsSection } from './ProfileRunsSection';
import { ProfilePlansSection } from './ProfilePlansSection';
import { ProfileApprovedPlansSection } from './ProfileApprovedPlansSection';
import { ProfileSharedRunsSection } from './ProfileSharedRunsSection';
import { ProfilePipelinesSection } from './ProfilePipelinesSection';
import { SettingsPageColumn } from '../../layout/SettingsPageColumn';
import { ProfileDigestsSection } from './ProfileDigestsSection';

export interface MemberProfilePageProps {
  org: { id: string; name: string };
  member: MemberProfileHeader;
  viewerCanViewStats: boolean;
  viewerCanViewTranscripts?: boolean;
  editContext: ProfileEditTarget | null;
  showDigestsTab?: boolean;
  isOwnProfile?: boolean;
  mobileBrowser: boolean;
}

export function MemberProfilePage({
  org,
  member,
  viewerCanViewStats,
  viewerCanViewTranscripts = false,
  editContext,
  showDigestsTab = false,
  isOwnProfile = false,
  mobileBrowser,
}: MemberProfilePageProps): JSX.Element {
  const router = useSettingsRouter();
  const pathname = useSettingsPathname();
  const searchParams = useSettingsSearchParams();
  const tabParam = searchParams.get('tab');
  const requestedTab: ProfileTab = isProfileTab(tabParam)
    ? tabParam
    : 'overview';
  const activeTab: ProfileTab =
    requestedTab === 'digests' && !showDigestsTab ? 'overview' : requestedTab;

  useEffect(() => {
    if (requestedTab === 'digests' && !showDigestsTab) {
      router.replace(pathname);
    }
  }, [requestedTab, showDigestsTab, router, pathname]);

  const subject = useMemo<OrganizationMember>(
    () => ({
      id: member.id,
      name: member.name,
      email: member.email,
      image: member.image,
      role: member.role,
      subTeamIds: [],
    }),
    [member.id, member.name, member.email, member.image, member.role],
  );

  const showSharingHint = isOwnProfile;
  const viewerSharing = useViewerDataSharing(
    showSharingHint ? org.id : null,
    member.id,
  );

  const selectTab = useCallback(
    (tab: ProfileTab): void => {
      const query = tab === 'overview' ? '' : `?tab=${tab}`;
      router.replace(`${pathname}${query}`, { scroll: false });
    },
    [pathname, router],
  );

  return (
    <SettingsPageColumn width="wide">
      <div className="flex flex-col gap-6" data-testid="member-profile-page">
        <ProfileBackLink orgId={org.id} orgName={org.name} />

        <ProfileHeader member={member} editContext={editContext} />

        <>
          {showSharingHint && (
            <OrganizationDataSharingOptIn
              feature="member-profiles"
              orgId={org.id}
              organizationName={org.name}
              mobileBrowser={mobileBrowser}
              sharing={viewerSharing}
            />
          )}
          <ProfileTabBar
            showDigestsTab={showDigestsTab}
            value={activeTab}
            onChange={selectTab}
          />

          {activeTab === 'overview' && (
            <ProfileOverviewSection
              orgId={org.id}
              userId={member.id}
              viewerCanViewStats={viewerCanViewStats}
              memberName={member.name}
              subject={subject}
            />
          )}
          {activeTab === 'digests' && (
            <ProfileDigestsSection
              orgId={org.id}
              userId={member.id}
              memberName={member.name}
              isOwnProfile={isOwnProfile}
            />
          )}
          {activeTab === 'runs' && (
            <ProfileSessionsTab
              testId="profile-sessions-tab"
              sharedSessions={
                <ProfileSharedRunsSection
                  orgId={org.id}
                  userId={member.id}
                  memberName={member.name}
                />
              }
              expensiveSessions={
                <ProfileRunsSection
                  orgId={org.id}
                  userId={member.id}
                  viewerCanViewStats={viewerCanViewStats}
                  viewerCanViewTranscripts={viewerCanViewTranscripts}
                  memberName={member.name}
                />
              }
            />
          )}
          {activeTab === 'plans' && (
            <ProfilePlansTab
              testId="profile-plans-tab"
              sharedPlans={
                <ProfilePlansSection
                  orgId={org.id}
                  userId={member.id}
                  memberName={member.name}
                />
              }
              implementedPlans={
                <ProfileApprovedPlansSection
                  orgId={org.id}
                  userId={member.id}
                  memberName={member.name}
                />
              }
            />
          )}
          {activeTab === 'pipelines' && (
            <ProfilePipelinesSection
              orgId={org.id}
              userId={member.id}
              memberName={member.name}
            />
          )}
        </>
      </div>
    </SettingsPageColumn>
  );
}
