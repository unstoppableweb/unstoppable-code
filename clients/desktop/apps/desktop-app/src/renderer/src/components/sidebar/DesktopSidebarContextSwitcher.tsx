import type { JSX, ReactNode } from 'react';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { SidebarContextHeader } from '@canopy/ui-app/sidebar';
import {
  SidebarContextRow,
  resolveSidebarContextActions,
} from '@canopy/ui-app';
import {
  useDesktopWorkspaceContextSwitcher,
  type DesktopWorkspaceContextSwitcher,
  type DesktopWorkspaceContextAvailability,
} from '@/hooks/useDesktopWorkspaceContextSwitcher';
import { useOrgCreditPoolBalance } from '@/hooks/useOrgCreditPoolBalance';
import { useSubscriptionStatus } from '@/hooks/useSubscriptionStatus';
import { openSettingsPathOrWeb } from '@/lib/navigation/settings-destinations';
import { useDesktopPendingInvitations } from './useDesktopPendingInvitations';
import { useDesktopTeamDialogs } from './useDesktopTeamDialogs';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useNavigationStore } from '@/stores/navigationStore';

const openSettingsPath = (path: string): void => {
  openSettingsPathOrWeb(path);
};

const openSignIn = (): void => {
  useNavigationStore
    .getState()
    .openAccountOrganizationSettings({ scope: 'account', page: 'account' });
};

export function DesktopSidebarContextSwitcher({
  availability,
  action,
}: {
  readonly availability: DesktopWorkspaceContextAvailability;
  readonly action?: ReactNode;
}): JSX.Element | null {
  const switcher = useDesktopWorkspaceContextSwitcher(availability);
  if (!switcher.available) return null;
  return <AvailableContextSwitcher switcher={switcher} action={action} />;
}

function AvailableContextSwitcher({
  switcher,
  action,
}: {
  readonly action?: ReactNode;
  readonly switcher: DesktopWorkspaceContextSwitcher;
}): JSX.Element {
  const { account, authenticated } = switcher;
  const subscription = useSubscriptionStatus();
  const accountId = authenticated ? (account?.account?.id ?? null) : null;
  const personalOrganizationId = authenticated
    ? (account?.personalOrganizationId ?? null)
    : null;
  const creditsVisible = authenticated && subscription.aiCreditsVisible;
  const digestsVisible = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key),
  );
  const currentPath = useNavigationStore((state) =>
    state.activePage === 'hosted-page' && state.hostedPageLocation !== null
      ? settingsRouteToPath(state.hostedPageLocation.route)
      : null,
  );
  const teamDialogs = useDesktopTeamDialogs({
    accountId,
    personalOrganizationId,
  });
  const { creditsOrganizationId } = resolveSidebarContextActions({
    context: switcher.context,
    organizations: switcher.organizations,
    authenticated,
    personalOrganizationId,
    creditsVisible,
  });
  const pool = useOrgCreditPoolBalance(
    creditsOrganizationId === null
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId: creditsOrganizationId },
    accountId,
  );
  const invitations = useDesktopPendingInvitations(accountId);

  return (
    <>
      <SidebarContextHeader testId="sidebar-top-context-row" action={action}>
        <SidebarContextRow
          context={switcher.context}
          organizations={switcher.organizations}
          disabled={switcher.switching}
          contextsWithUpdates={switcher.contextsWithUpdates}
          invitations={invitations}
          menuInstantInteractions
          onSelect={switcher.select}
          placement="top"
          orgScoped={{
            authenticated,
            personalOrganizationId,
            creditsVisible,
            digestsVisible,
            personalDigestsVisible: digestsVisible,
            currentPath,
            onOpenPath: openSettingsPath,
            onSignIn: openSignIn,
            onCreateTeam: teamDialogs.openCreateTeam,
            onInviteToTeam: teamDialogs.openInvite,
            ...(creditsOrganizationId === null
              ? {}
              : {
                  credits: {
                    organizationId: creditsOrganizationId,
                    balanceCredits: pool.balanceCredits,
                    refresh: pool.refresh,
                  },
                }),
          }}
        />
      </SidebarContextHeader>
      {teamDialogs.dialog}
    </>
  );
}
