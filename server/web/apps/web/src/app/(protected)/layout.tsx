import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { RemoteContentImagePolicy } from '@/components/remote-content-image-policy';
import { WorkspaceContextOrganizationsProvider } from '@/components/WorkspaceContextOrganizationsProvider';
import { WebPendingInvitationsProvider } from '@/components/remote-control/sidebar/use-web-pending-invitations';
import { WebSettingsHostProvider } from '@/components/settings-host/WebSettingsHostProvider';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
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
import { isSharedArtifactsEnabledFor } from '@/lib/feature-flags/shared-artifacts';
import { isWebWorkflowsEnabledForBrowserUser } from '@/lib/feature-flags/web-workflows';
import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { isMcpAccountConnectionsEnabledForBrowserUser } from '@/lib/feature-flags/mcp-account-connections';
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

/**
 * Authenticated routes (portal / pending / desktop-auth) must not be indexed.
 * Overrides the root layout's default index/follow metadata.
 */
export async function generateMetadata(): Promise<Metadata> {
  return {
    robots: { index: false, follow: false },
  };
}

/**
 * Chrome-free frame for visitors with no ACTIVE account of their own: the
 * guest-entry state and the existing non-marketing non-ACTIVE fallback.
 * Extracted so those two branches cannot drift apart.
 */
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
  // Every transcript here is Markdown another computer or an agent wrote: its
  // images never request this origin or another Canopy site (CAN-9440).
  const children = <RemoteContentImagePolicy>{page}</RemoteContentImagePolicy>;
  const currentHeaders = await headers();
  const currentPath = currentHeaders.get('x-canopy-pathname');
  // Started first: it resolves its own session, so its reads overlap the gate
  // and the layout's reads below. The layout gives it a short grace once those
  // are done and hands the rail whatever has arrived (see `AppShell`).
  const firstScreen = (await firstScreenWanted()) ? loadAppFirstScreen() : null;
  // The layout's whole per-request access gate. Pages that serialize private
  // data run the same gate themselves, because a layout is not re-run on a
  // client-side navigation.
  const access = await gateProtectedRoute({
    requestHeaders: currentHeaders,
    currentPath,
  });
  if (access.kind !== 'user') {
    // No session at all: the guest chat entry or the public Marketplace
    // (CAN-2989). One client shell serves both and picks the frame from the
    // live pathname, because this layout is not re-run when the visitor
    // navigates between them. Nothing account-scoped is resolved for it.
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
  // One Promise.all so the mobile-activation lookup overlaps the flag and
  // billing I/O instead of adding a serial round trip to every page render.
  // The activation lookup is the fail-soft variant on purpose: a rejected
  // promise here would reject the whole Promise.all and fail the layout, so an
  // optional promotional signal must never become an availability dependency.
  //
  // It is also skipped outright unless the brand declares store listings. Under
  // a non-declaring brand (the default `canopy`) `MobileAppInterstitial` still
  // mounts but resolves no store URL and renders nothing, so the row this query
  // reads can never change the output — it would be a per-render database round
  // trip on every authenticated page for a surface that cannot appear. `brand`
  // is already awaited above, so the guard costs nothing.
  // ACTIVE guests resolve only the cloud flag for their own task chats.
  // Account-only lookups stay skipped for guests: they have no billing account,
  // orgs, paired device, account MCP connections, or external-agent access.
  const brandDeclaresMobileApps = brand.web.mobileApps != null;
  const orgProjectsEnabled =
    user.status === 'ACTIVE' && !user.isAnonymous
      ? isCanopyOrgProjectsEnabledForBrowserUser(user).catch(() => false)
      : Promise.resolve(false);
  // The rail's context switcher follows the same flag for a guest too: it
  // shows Personal alone, with no account actions (`orgProjectsEnabled`
  // stays off for guests, so nothing is scoped to an organization).
  const contextSwitcherEnabled =
    user.status === 'ACTIVE' && user.isAnonymous
      ? isCanopyOrgProjectsEnabledForBrowserUser(user).catch(() => false)
      : orgProjectsEnabled;
  // The switcher has an account-scoped invitation list on its first paint.
  // Start it alongside the other layout reads; a failed optional read falls
  // back to the switcher's existing client request.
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
  ] =
    user.status === 'ACTIVE' && !user.isAnonymous
      ? await Promise.all([
          isCloudAgentsEnabledForBrowserUser(user),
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
          // The Getting started checklist signs suggested tools in from the
          // account; a context failure resolves to the flag's closed default.
          isMcpAccountConnectionsEnabledForBrowserUser(user),
          // Loaded on demand so the MCP server modules stay out of every
          // protected page's module graph; any failure hides the navigation.
          import('@/lib/external-agents/access')
            .then((module) => module.externalAgentsEnabledForBrowserUser(user))
            .catch(() => false),
          // The Feed's rail row; its page and read routes check the same flag.
          isLedgerEnabledForBrowserUser(user),
          // The Workflows row's destination; the page checks the same gate.
          isWebWorkflowsEnabledForBrowserUser(user),
          initialInvitations,
          // Hosted agents pairing computers directly (CAN-5985); any failure
          // hides the section.
          import('@/lib/external-agents/access')
            .then(async (module) =>
              (await module.externalAgentsEnabledForBrowserUser(user))
                ? module.externalAgentComputersEnabledForBrowserUser(user)
                : false,
            )
            .catch(() => false),
          // Direct Remote Control over the device relay (CAN-5985), the
          // only Remote Control route since Portal retired (CAN-5986).
          isRemoteControlAvailable(),
          // The one-time "What you share" sheet only matters while product
          // analytics can send. Fail soft: a failed read counts as done so
          // it never fails the layout; the sheet returns on a later landing.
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
          // The Artifacts row (CAN-8227); its page and the operations route
          // check the same flag. A failed evaluation hides the row.
          isSharedArtifactsEnabledFor(user).catch(() => false),
          // The Bots section and Bots list (CAN-8318) follow the account's
          // desktop Labs choice; a failed read hides them.
          isBotsLabsEnabledForUser(user).catch(() => false),
          // The switcher's Digests row; the organization's digests page
          // checks the same key. A failed evaluation hides the row.
          isDigestsEnabled('org-digest-list').catch(() => false),
        ])
      : [
          user.status === 'ACTIVE'
            ? await isCloudAgentsEnabledForBrowserUser(user)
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
    // AppShell derives the compact-vs-standard chrome from the live pathname on
    // the client, so it stays correct across client-side navigation (a shared
    // server layout is not re-rendered when navigating between its children).
    return (
      // The gate wraps the shell rather than living inside it because the
      // composer it guards is a `children` descendant, and `isGuest` is already
      // resolved right here. Every surface a guest session reaches — `/chat`
      // and the public Marketplace (AppShell's guest guard) — is under this
      // layout, so one mount covers them all.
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
          organizations={workspaceContextOrganizations.organizations}
          personalOrganizationId={
            user.isAnonymous ? null : user.personalOrganizationExternalId
          }
        >
          {/* The settings host for the shared settings UI the signed-in
              chrome and pages render (the sidebar context switcher,
              account and organization pages). Every branch of this layout
              mounts it; the root layout does not. */}
          <WebSettingsHostProvider>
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
    // A non-ACTIVE user sees the anonymous chrome, so the anonymous gate is the
    // one that decides whether there is a self-serve trial to offer.
    // `pendingSession` already suppresses the trial CTA for PENDING users, but
    // the prop is resolved rather than defaulted so the INACTIVE case is right
    // too and the shell keeps one consistent contract at every call site.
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
