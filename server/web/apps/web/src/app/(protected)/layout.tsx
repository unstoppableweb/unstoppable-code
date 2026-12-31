import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { RemoteContentImagePolicy } from '@/components/remote-content-image-policy';
import { WorkspaceContextOrganizationsProvider } from '@/components/WorkspaceContextOrganizationsProvider';
import { ProductAnalyticsIdentity } from '@/components/product-analytics-identity';
import { WebPendingInvitationsProvider } from '@/components/remote-control/sidebar/use-web-pending-invitations';
import { WebSettingsHostProvider } from '@/components/settings-host/WebSettingsHostProvider';
import { loadWorkspaceContextOrganizations } from '@/lib/teams/workspace-context-organizations';
import { listIncomingInvitesForUser } from '@/lib/invite-service';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { AppShell, VisitorShell } from '@/components/app-shell';
import { GuestGateProvider } from '@/components/guest-gate';
import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForBrowserUser } from '@/lib/feature-flags/model-library';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';
import { isLedgerEnabledForBrowserUser } from '@/lib/feature-flags/ledger';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { isIssueTrackerChoiceEnabledForBrowserUser } from '@/lib/feature-flags/issue-tracker-choice';
import { isWebWorkflowsEnabledForBrowserUser } from '@/lib/feature-flags/web-workflows';
import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { gateProtectedRoute } from '@/lib/account/protected-route-gate';
import { resolveBillingChrome } from '@/lib/billing/billing-chrome';
import { hasMobileActivationForPromo } from '@/lib/account/device-service';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import { UnstoppableMarketingShell } from '@/components/unstoppable-marketing-shell';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { safeErrorMeta } from '@canopy/backend-logging';
import { logger } from '@/lib/logger';
import { browserTelemetryServer } from '@/hosted/registry';
import {
  DATA_CHOICES_ONBOARDING_STEP,
  hasCompletedWebOnboarding,
} from '@/lib/account/onboarding-profile-service';
import { layoutTierForUserAgent } from '@/lib/mobile-user-agent';
import { isBotsLabsEnabledForUser } from '@/lib/experiments/bots-labs.server';
import { loadAppFirstScreen } from '@/lib/first-screen/app-first-screen.server';
import {
  arrivedFirstScreen,
  firstScreenWanted,
  graceFirstScreenLoad,
} from '@/lib/first-screen/first-screen-read.server';

export async function generateMetadata(): Promise<Metadata> {
  return {
    robots: { index: false, follow: false },
  };
}

function GuestSurfaceFrame({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return <Surface variant="page">{children}</Surface>;
}

export default async function ProtectedLayout({
  children: page,
}: {
  children: React.ReactNode;
}) {
  const children = <RemoteContentImagePolicy>{page}</RemoteContentImagePolicy>;
  const currentHeaders = await headers();
  const currentPath = currentHeaders.get('x-canopy-pathname');
  const firstScreen = (await firstScreenWanted()) ? loadAppFirstScreen() : null;
  const access = await gateProtectedRoute({
    requestHeaders: currentHeaders,
    currentPath,
  });
  if (access.kind !== 'user') {
    return (
      <VisitorShell
        layoutTier={layoutTierForUserAgent(currentHeaders.get('user-agent'))}
      >
        <WebSettingsHostProvider>{children}</WebSettingsHostProvider>
      </VisitorShell>
    );
  }
  const { user } = access;

  const brand = await getBrandForCurrentRequest();
  const brandDeclaresMobileApps = brand.web.mobileApps != null;
  const orgProjectsEnabled = Promise.resolve(
    user.status === 'ACTIVE' && !user.isAnonymous,
  );
  const contextSwitcherEnabled = Promise.resolve(user.status === 'ACTIVE');
  const initialInvitations = orgProjectsEnabled.then(async (enabled) => {
    if (!enabled) return null;
    try {
      return await listIncomingInvitesForUser(user);
    } catch {
      logger.warn('Pending invitations unavailable on first load');
      return null;
    }
  });
  const [
    cloudEnabled,
    billingChrome,
    mobileActivated,
    workspaceContextOrganizations,
    accountMcpEnabled,
    externalAgentsEnabled,
    ledgerFeedEnabled,
    workflowsPageEnabled,
    incomingInvitations,
    externalAgentComputersEnabled,
    directRemoteControlAvailable,
    dataChoicesPending,
    sharedArtifactsEnabled,
    botsLabsEnabled,
    organizationDigestsEnabled,
    personalDigestsEnabled,
    issueTrackerChoiceEnabled,
  ] =
    user.status === 'ACTIVE' && !user.isAnonymous
      ? await Promise.all([
          isCloudAgentsEnabledForBrowserUser(),
          resolveBillingChrome(user),
          brandDeclaresMobileApps
            ? hasMobileActivationForPromo(user.id)
            : Promise.resolve(false),
          Promise.all([
            orgProjectsEnabled,
            loadWorkspaceContextOrganizations(user).catch((error: unknown) => {
              logger.warn('Workspace context organizations unavailable', {
                userId: user.id,
                ...safeErrorMeta(error),
              });
              return null;
            }),
          ]).then(([enabled, organizations]) => ({
            enabled,
            organizations,
          })),
          true,
          true,
          isLedgerEnabledForBrowserUser(user),
          isWebWorkflowsEnabledForBrowserUser(user),
          initialInvitations,
          import('@/lib/external-agents/access')
            .then((module) => module.externalAgentComputersEnabled())
            .catch(() => false),
          isRemoteControlAvailable(),
          browserTelemetryServer.isConfigured().then((configured) =>
            configured
              ? hasCompletedWebOnboarding(user.id, DATA_CHOICES_ONBOARDING_STEP)
                  .then((completed) => !completed)
                  .catch((error: unknown) => {
                    logger.warn('Data choices onboarding step unavailable', {
                      userId: user.id,
                      ...safeErrorMeta(error),
                    });
                    return false;
                  })
              : false,
          ),
          Promise.resolve(true),
          isBotsLabsEnabledForUser(user).catch(() => false),
          isDigestsEnabled('org-digest-list').catch(() => false),
          isDigestsEnabled('digest-list').catch(() => false),
          isIssueTrackerChoiceEnabledForBrowserUser(user),
        ])
      : [
          user.status === 'ACTIVE'
            ? await isCloudAgentsEnabledForBrowserUser()
            : false,
          null,
          false,
          { enabled: false, organizations: null },
          false,
          false,
          false,
          false,
          null,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
        ];

  if (user.status === 'ACTIVE') {
    const recommendedConnectorsSession =
      !user.isAnonymous && cloudEnabled && isRealtimeStreamEnabled()
        ? {
            accountKey: user.accountKey,
            authGeneration: user.authGeneration,
          }
        : undefined;
    const modelLibraryPurchaseGate =
      await isModelLibraryRequiresPurchaseForBrowserUser(user);
    const personalModelLibrary = await createModelLibraryAccessResolver(
      { id: user.id, isGuest: user.isAnonymous },
      () => Promise.resolve(modelLibraryPurchaseGate),
    )({ kind: 'personal' });
    await graceFirstScreenLoad(firstScreen);
    return (
      <GuestGateProvider
        isGuest={user.isAnonymous}
        accountKey={String(user.id)}
        accountId={user.externalId}
        modelLibrary={personalModelLibrary}
        modelLibraryPurchaseGate={modelLibraryPurchaseGate}
      >
        <WorkspaceContextOrganizationsProvider
          accountId={user.id}
          enabled={workspaceContextOrganizations.enabled}
          switcherEnabled={await contextSwitcherEnabled}
          organizationDigestsEnabled={organizationDigestsEnabled}
          personalDigestsEnabled={personalDigestsEnabled}
          organizations={workspaceContextOrganizations.organizations}
          personalOrganizationId={
            user.isAnonymous ? null : user.personalOrganizationExternalId
          }
        >
          <ProductAnalyticsIdentity
            visitorId={user.externalId}
            guest={user.isAnonymous}
          />
          <WebSettingsHostProvider
            issueTrackerChoiceEnabled={issueTrackerChoiceEnabled}
          >
            <WebPendingInvitationsProvider
              enabled={
                !user.isAnonymous && workspaceContextOrganizations.enabled
              }
              initialSnapshot={
                incomingInvitations === null
                  ? undefined
                  : { accountKey: String(user.id), items: incomingInvitations }
              }
            >
              <AppShell
                user={user}
                layoutTier={layoutTierForUserAgent(
                  currentHeaders.get('user-agent'),
                )}
                isGuest={user.isAnonymous}
                brand={brand}
                cloudEnabled={cloudEnabled}
                {...(recommendedConnectorsSession === undefined
                  ? {}
                  : { recommendedConnectorsSession })}
                canopyOrgProjectsEnabled={workspaceContextOrganizations.enabled}
                organizations={
                  workspaceContextOrganizations.organizations ?? []
                }
                billing={billingChrome}
                hasMobileActivation={mobileActivated}
                accountMcpEnabled={accountMcpEnabled}
                externalAgentsEnabled={externalAgentsEnabled}
                externalAgentComputersEnabled={externalAgentComputersEnabled}
                directRemoteControlAvailable={directRemoteControlAvailable}
                directRemoteControlAccountKey={user.externalId}
                ledgerFeedEnabled={ledgerFeedEnabled}
                workflowsPageEnabled={workflowsPageEnabled}
                firstScreen={arrivedFirstScreen(firstScreen)}
                dataChoicesPending={dataChoicesPending}
                sharedArtifactsEnabled={sharedArtifactsEnabled}
                botsLabsEnabled={botsLabsEnabled}
              >
                {children}
              </AppShell>
            </WebPendingInvitationsProvider>
          </WebSettingsHostProvider>
        </WorkspaceContextOrganizationsProvider>
      </GuestGateProvider>
    );
  }

  if (hasMarketingSurface(brand)) {
    const autoActivateSignups = await isAutoActivateSignupsEnabled();
    return (
      <UnstoppableMarketingShell
        autoActivateSignups={autoActivateSignups}
        pendingSession
      >
        <WebSettingsHostProvider>{children}</WebSettingsHostProvider>
      </UnstoppableMarketingShell>
    );
  }

  return (
    <GuestSurfaceFrame>
      <WebSettingsHostProvider>{children}</WebSettingsHostProvider>
    </GuestSurfaceFrame>
  );
}
