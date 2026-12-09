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

/**
 * Timeline, Statistics and Digests open in the main window, and the AI
 * Credits pool and Organization settings inside Settings, when hosted
 * settings are openable here; otherwise each opens on the web.
 */
const openSettingsPath = (path: string): void => {
  openSettingsPathOrWeb(path);
};

/** Signed out, the Account page in Settings is the sign-in. */
const openSignIn = (): void => {
  useNavigationStore
    .getState()
    .openAccountOrganizationSettings({ scope: 'account', page: 'account' });
};

/**
 * The sidebar's top-of-rail Personal/organization switcher (CAN-4053): the
 * shared `SidebarContextRow` with the organization actions, as on the web
 * (`WebSidebarContextSwitcher`). Rendered whenever the org-projects flag is
 * on: signed out, as a guest, or with no organizations it shows Personal,
 * whose actions need a signed-in account.
 */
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

/**
 * The switcher's body, mounted separately so its billing and pool reads run
 * only while the switcher shows.
 */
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
  // One flag covers your own digests and an organization's here.
  const digestsVisible = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key),
  );
  // The main window's hosted page, which the switcher stands for while it
  // shows one of the selected context's pages.
  const currentPath = useNavigationStore((state) =>
    state.activePage === 'hosted-page' && state.hostedPageLocation !== null
      ? settingsRouteToPath(state.hostedPageLocation.route)
      : null,
  );
  const teamDialogs = useDesktopTeamDialogs({
    accountId,
    personalOrganizationId,
  });
  // The same policy the menu renders from, so the pool read is for the pool
  // the row opens and no pool is read for anyone else.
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
          pendingSharesByContext={switcher.pendingSharesByContext}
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
