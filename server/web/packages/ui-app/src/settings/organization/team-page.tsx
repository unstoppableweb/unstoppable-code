'use client';

import { useState, type JSX, type ReactNode } from 'react';
import { Plus, UserPlus } from '@canopy/ui-shared/icons/AppIcons';
import { Button, buttonClassName, Notice } from '@canopy/ui-shared/components';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import { useOptionalSettingsStoreApi } from '@canopy/app-state/settings';
import {
  ORGANIZATION_SETTINGS_SUBTABS,
  type OrganizationDetail,
  type OrganizationSettingsSubtab,
} from '@canopy/protocol/settings';
import {
  canEditOrg,
  canManageMembers,
  canManageSubTeams,
  visibleOrganizationSettingsSubtabs,
} from '@canopy/protocol/settings/organization-permissions';
import {
  organizationReadingPageDescription,
  organizationSettingsSubtabItem,
  resolveOrganizationSettingsSubtab,
  teamNavItem,
  type TeamTab,
} from '../navigation/organization-nav-items';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';
import { SettingsPageNotice } from '../layout/settings-page-notice';
import {
  SettingsLink,
  useSettingsHost,
  useSettingsNavigation,
  useSettingsRouter,
  useSettingsSearchParams,
  useSettingsWorkspaceContext,
} from '../host';
import {
  organizationTabColumnWidth,
  PersonalOverviewHeader,
} from './organization-header';
import { TeamFeedSection } from './team-feed-section';
import { TeamPageHeaderSlotContext } from './team-page-header-slot';
import { TeamMembersSection } from './team-members-section';
import {
  TeamProjectsHeaderActions,
  TeamProjectsSection,
  teamProjectsRepositoriesAvailable,
} from './team-projects-section';
import { TeamSubTeamsSection } from './team-subteams-section';
import { TeamSettingsSection } from './settings/team-settings-section';
import { useOrganizationSettingsSubtabSlots } from './settings/organization-settings-subtab-slots';
import { canManageOrganizationExternalAgents } from './settings/external-agents-policy';
import { TeamStatisticsSection } from './statistics/TeamStatisticsSection';
import { useOrganizationSettingsSlots } from './organization-settings-slots';
import { useMembershipChangeFollowUp } from './membership-change';
import { Surface } from '@canopy/ui-shared/components';

export interface TeamPageProps {
  initialDetail: OrganizationDetail;
  viewerEmail: string;
  billingEnabled: boolean;
  memoryEnabled: boolean;
  projectsEnabled: boolean;
  activeTab: TeamTab;
  mobileBrowser: boolean;
  highlightItemId?: string;
  digestContent?: ReactNode;
  memoryContent?: ReactNode;
  transcriptsContent?: ReactNode;
  justJoined?: boolean;
  inviteOnLoad?: boolean;
  externalAgentsEnabled?: boolean;
  aiGatewayEnabled?: boolean;
}

export function TeamPage({
  initialDetail,
  viewerEmail,
  billingEnabled,
  memoryEnabled,
  projectsEnabled,
  activeTab,
  mobileBrowser,
  highlightItemId,
  digestContent,
  memoryContent,
  transcriptsContent,
  justJoined = false,
  inviteOnLoad = false,
  externalAgentsEnabled = false,
  aiGatewayEnabled = false,
}: TeamPageProps): JSX.Element {
  const router = useSettingsRouter();
  const navigation = useSettingsNavigation();
  const searchParams = useSettingsSearchParams();
  const webOrigin = useSettingsHost().webOrigin();
  const { accountKey } = useSettingsWorkspaceContext();
  const { renderExternalAgentsPolicy } = useOrganizationSettingsSubtabSlots();
  const { PromotionDialog } = useOrganizationSettingsSlots();
  const settingsStore = useOptionalSettingsStoreApi();
  const [detail, setDetailState] = useState<OrganizationDetail>(initialDetail);
  const [personalInviteId, setPersonalInviteId] = useState<string | null>(null);
  if (
    detail.id === initialDetail.id &&
    detail.isPersonal === true &&
    initialDetail.isPersonal !== true
  ) {
    setDetailState(initialDetail);
  }
  const setDetail = (next: OrganizationDetail): void => {
    const railChanged =
      next.name !== detail.name ||
      next.logoUrl !== detail.logoUrl ||
      next.viewerRole !== detail.viewerRole ||
      next.canViewUsageStats !== detail.canViewUsageStats ||
      next.githubConnection.connected !== detail.githubConnection.connected;
    setDetailState(next);
    settingsStore?.getState().rememberOrganizationDetail(next.id, next);
    if (railChanged) router.refresh();
  };

  const personal = detail.isPersonal === true;
  const canEdit = canEditOrg(detail.viewerRole);

  const settingsSubtabs = visibleOrganizationSettingsSubtabs({
    aiGatewayEnabled,
    viewerRole: detail.viewerRole,
    lapsed: false,
    billingEnabled,
    canViewUsageStats: detail.canViewUsageStats,
    externalAgentsPolicy:
      renderExternalAgentsPolicy !== undefined &&
      canManageOrganizationExternalAgents(detail, externalAgentsEnabled),
    personal,
  });
  const settingsSubtab =
    activeTab === 'settings'
      ? resolveOrganizationSettingsSubtab(
          parseSettingsSubtab(searchParams.get('tab')),
          settingsSubtabs,
        )
      : null;
  const pageNavItem =
    settingsSubtab === null
      ? teamNavItem(activeTab)
      : organizationSettingsSubtabItem(settingsSubtab);

  const followMembershipChange = useMembershipChangeFollowUp();
  const afterMembershipRemoved = (): void =>
    followMembershipChange('/organization');
  const refreshPage = (): void => router.refresh();
  const onBillingChanged = refreshPage;

  const openPersonalInvite = (): void => {
    if (PromotionDialog !== undefined) {
      setPersonalInviteId(detail.id);
      return;
    }
    navigation.openExternal(
      `${webOrigin}${teamNavItem('feed').href(detail.id)}`,
    );
  };

  const canInvite = canManageMembers(detail.viewerRole);
  const canCreateTeam = canManageSubTeams(detail.viewerRole);
  const [addingMember, setAddingMember] = useState(inviteOnLoad && canInvite);
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectRepositoriesOpen, setProjectRepositoriesOpen] = useState(false);
  const [projectAddAvailable, setProjectAddAvailable] = useState(false);
  const projectRepositoriesAvailable = teamProjectsRepositoriesAvailable(
    detail,
    projectsEnabled,
  );

  const [headerSlot, setHeaderSlot] = useState<HTMLSpanElement | null>(null);
  const headerSlotElement = (
    <span
      ref={setHeaderSlot}
      className="contents"
      data-testid="team-page-header-slot"
    />
  );
  const headerActions = ((): ReactNode => {
    switch (activeTab) {
      case 'feed':
        return headerSlotElement;
      case 'members':
        if (!canInvite) return undefined;
        return (
          <Button
            size="compact"
            variant="secondary"
            onClick={() => setAddingMember(true)}
            data-testid="team-add-member"
          >
            <UserPlus size={14} />
            Add member
          </Button>
        );
      case 'groups':
        return canCreateTeam && !creatingTeam ? (
          <Button
            size="compact"
            variant="secondary"
            onClick={() => setCreatingTeam(true)}
            data-testid="team-create-subteam"
          >
            <Plus size={14} />
            New team
          </Button>
        ) : undefined;
      case 'projects':
        return projectRepositoriesAvailable || projectAddAvailable ? (
          <>
            {headerSlotElement}
            <TeamProjectsHeaderActions
              repositoriesAvailable={projectRepositoriesAvailable}
              addAvailable={projectAddAvailable}
              onAdd={() => setCreatingProject(true)}
              onRepositories={() => setProjectRepositoriesOpen(true)}
            />
          </>
        ) : undefined;
      case 'digests':
        return canEdit ? (
          <SettingsLink
            href={`/organization/${detail.id}/settings`}
            className={buttonClassName({
              variant: 'secondary',
              size: 'compact',
            })}
            data-testid="org-digest-settings-link"
          >
            Digest settings
          </SettingsLink>
        ) : undefined;
      default:
        return undefined;
    }
  })();

  const tabContent = ((): ReactNode => {
    switch (activeTab) {
      case 'feed':
        return (
          <TeamFeedSection
            key={`${detail.id}:${highlightItemId ?? ''}`}
            orgId={detail.id}
            organizationName={detail.name}
            viewerIdentity={viewerEmail}
            mobileBrowser={mobileBrowser}
            canManageMembers={canManageMembers(detail.viewerRole)}
            members={detail.members}
            highlightItemId={highlightItemId}
            personal={personal}
          />
        );
      case 'digests':
        return digestContent ?? null;
      case 'statistics':
        return detail.canViewUsageStats ? (
          <TeamStatisticsSection
            orgId={detail.id}
            organizationName={detail.name}
            viewerIdentity={viewerEmail}
            mobileBrowser={mobileBrowser}
            subTeams={detail.subTeams}
            members={detail.members}
            personal={personal}
          />
        ) : (
          <Surface variant="dashed">
            <p
              className="px-4 py-12 text-center text-s fg-secondary"
              data-testid="team-statistics-forbidden"
            >
              You don&apos;t have permission to view usage statistics for this
              organization.
            </p>
          </Surface>
        );
      case 'members':
        return (
          <TeamMembersSection
            detail={detail}
            viewerEmail={viewerEmail}
            onDetailChange={setDetail}
            onLeft={afterMembershipRemoved}
            adding={addingMember && canInvite}
            onAddingChange={setAddingMember}
          />
        );
      case 'groups':
        return (
          <TeamSubTeamsSection
            detail={detail}
            onDetailChange={setDetail}
            creating={creatingTeam}
            onCreatingChange={setCreatingTeam}
          />
        );
      case 'projects':
        return (
          <TeamProjectsSection
            detail={detail}
            onDetailChange={setDetail}
            projectsEnabled={projectsEnabled}
            creating={creatingProject}
            onCreatingChange={setCreatingProject}
            repositoriesOpen={projectRepositoriesOpen}
            onRepositoriesOpenChange={setProjectRepositoriesOpen}
            onAddAvailableChange={setProjectAddAvailable}
          />
        );
      case 'memory':
        return memoryContent ?? null;
      case 'transcripts':
        return transcriptsContent ?? null;
      case 'settings':
        return settingsSubtab === null ? null : (
          <TeamSettingsSection
            subtab={settingsSubtab}
            detail={detail}
            onDetailChange={setDetail}
            onBillingChanged={onBillingChanged}
            memoryEnabled={memoryEnabled}
            onDeleted={afterMembershipRemoved}
            externalAgentsEnabled={externalAgentsEnabled}
            aiGatewayEnabled={aiGatewayEnabled}
            projectsEnabled={projectsEnabled}
          />
        );
    }
    const exhaustive: never = activeTab;
    return exhaustive;
  })();

  return (
    <SettingsPageColumn
      className="relative"
      width={organizationTabColumnWidth(activeTab)}
    >
      {personal ? (
        <PersonalOverviewHeader onInvite={openPersonalInvite} />
      ) : null}

      {personalInviteId && accountKey !== null && PromotionDialog && (
        <PromotionDialog
          accountKey={accountKey}
          personalOrganizationId={personalInviteId}
          inviteRequired
          onClose={() => setPersonalInviteId(null)}
        />
      )}

      <PageHeader
        inset="none"
        headingLevel={personal ? 'h2' : 'h1'}
        reserveActions
        title={pageNavItem.label}
        description={
          personal
            ? undefined
            : (organizationReadingPageDescription(activeTab, detail.name) ??
              undefined)
        }
        actions={headerActions}
      />

      <SettingsPageNotice />

      {justJoined && (
        <Notice intent="positive" data-testid="team-joined-notice">
          {`You've joined ${detail.name}.`}
        </Notice>
      )}

      <TeamPageHeaderSlotContext.Provider value={headerSlot}>
        {tabContent}
      </TeamPageHeaderSlotContext.Provider>
    </SettingsPageColumn>
  );
}

function parseSettingsSubtab(
  value: string | null,
): OrganizationSettingsSubtab | null {
  return (
    ORGANIZATION_SETTINGS_SUBTABS.find((subtab) => subtab === value) ?? null
  );
}
