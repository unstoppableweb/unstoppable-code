'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';

import { GitHubStarPromptProvider, PlanModeHintProvider } from '@canopy/ui-app';
import { createWebPlanModeHintScope } from '@/components/onboarding/plan-mode-hint-storage';
import { createWebGitHubStarPromptScope } from '@/components/onboarding/github-star-prompt-storage';
import { githubStarRepositoryFor } from '@/lib/marketing-surface';

import type { WorkspaceContextOrganization } from '@canopy/protocol/workspace-context';
import { LayoutTierProvider } from '@canopy/ui-shared/components';
import type { LayoutTier } from '@canopy/ui-shared/lib/layout-tier';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import { usePathname, useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { CanopyClientBoundary } from '@/components/canopy-client-boundary';
import type { RecommendedConnectorsSession } from '@/components/use-account-recommended-connectors';
import { MobileAppInterstitial } from '@/components/mobile-app-interstitial';
import { WebStandingConditions } from '@/components/standing-conditions/web-standing-conditions';
import {
  GuestSidebarProvider,
  SidebarDataProvider,
} from '@/components/remote-control/sidebar/SidebarDataProvider';
import { GuestGateProvider } from '@/components/guest-gate';
import { isPublicMarketplacePath } from '@/lib/routes/public-routes';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import type { AccountMenuUser } from '@/components/account-menu-items';
import type { BillingChrome } from '@/lib/billing/billing-chrome';
import { AUTH_NAV_ROUTES } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';
import { FirstScreenProvider } from '@/components/first-screen/first-screen';
import type { FirstScreenPayload } from '@/lib/first-screen/first-screen-payload';
import { ExternalAgentsNavProvider } from '@/components/external-agents/external-agents-nav';
import { WorkflowsNavProvider } from '@/components/workflows/workflows-nav';
import { ArtifactsNavProvider } from '@/components/share/artifacts/artifacts-nav';
import { BotsLabsProvider } from '@/components/bots/bots-labs';
import { LedgerFeedNavProvider } from '@/components/ledger/ledger-feed-nav';
import { useCookieConsent } from '@/components/cookie-consent-provider';

const DataChoicesSheet = dynamic(
  () =>
    import('@/components/onboarding/data-choices-sheet').then(
      (module) => module.DataChoicesSheet,
    ),
  { ssr: false },
);

const DATA_CHOICES_SUPPRESSED_PATHS: readonly string[] = [
  '/desktop-auth',
  '/pending',
  AUTH_NAV_ROUTES.twoFactor,
];

function isDataChoicesSuppressedRoute(pathname: string | null): boolean {
  if (pathname === null) return true;
  return DATA_CHOICES_SUPPRESSED_PATHS.some(
    (path) => pathname === path || pathname.startsWith(`${path}/`),
  );
}

export type AppShellUser = AccountMenuUser;

export interface AppShellProps {
  user: AppShellUser;
  layoutTier?: LayoutTier;
  brand: WebBrandRuntime;
  cloudEnabled: boolean;
  canopyOrgProjectsEnabled?: boolean;
  organizations?: readonly WorkspaceContextOrganization[];
  accountMcpEnabled?: boolean;
  externalAgentsEnabled?: boolean;
  externalAgentComputersEnabled?: boolean;
  recommendedConnectorsSession?: RecommendedConnectorsSession;
  ledgerFeedEnabled?: boolean;
  workflowsPageEnabled?: boolean;
  botsLabsEnabled?: boolean;
  sharedArtifactsEnabled?: boolean;
  directRemoteControlAvailable?: boolean;
  directRemoteControlAccountKey?: string;
  billing: BillingChrome | null;
  children: ReactNode;
  hasMobileActivation?: boolean;
  isGuest?: boolean;
  firstScreen?: FirstScreenPayload | null;
  dataChoicesPending?: boolean;
}

function isGuestMarketplaceRoute(pathname: string | null): boolean {
  return pathname !== null && isPublicMarketplacePath(pathname);
}

function useGuestConfinement(confined: boolean, pathname: string | null): void {
  const router = useRouter();
  useEffect(() => {
    if (!confined) return;
    const target = `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({
      [CALLBACK_URL_PARAM]: sanitizeCallbackURL(
        `${pathname ?? ''}${window.location.search}`,
      ),
    }).toString()}`;
    router.replace(target);
  }, [confined, pathname, router]);
}

function AppFrame({
  footer = null,
  externalAgentsEnabled = false,
  externalAgentComputersEnabled = false,
  reviewApprovalsUserId,
  recommendedConnectorsSession,
  children,
}: {
  footer?: ReactNode;
  externalAgentsEnabled?: boolean;
  externalAgentComputersEnabled?: boolean;
  reviewApprovalsUserId?: string;
  recommendedConnectorsSession?: RecommendedConnectorsSession;
  children: ReactNode;
}): JSX.Element {
  useEffect(() => {
    document.body.setAttribute('data-app-selection', '');
    return () => document.body.removeAttribute('data-app-selection');
  }, []);

  return (
    <Surface
      variant="app-pane"
      extent="dynamic-viewport"
      className="flex flex-col overflow-hidden"
      data-testid="remote-control-app-frame"
    >
      <WebStandingConditions />
      <div className="relative min-h-0 flex-1">
        <CanopyClientBoundary
          externalAgentsEnabled={externalAgentsEnabled}
          externalAgentComputersEnabled={externalAgentComputersEnabled}
          {...(reviewApprovalsUserId === undefined
            ? {}
            : { reviewApprovalsUserId })}
          {...(recommendedConnectorsSession === undefined
            ? {}
            : { recommendedConnectorsSession })}
        >
          {children}
        </CanopyClientBoundary>
      </div>
      {footer}
    </Surface>
  );
}

export function VisitorShell({
  layoutTier,
  children,
}: {
  layoutTier?: LayoutTier;
  children: ReactNode;
}): JSX.Element | null {
  const pathname = usePathname();
  const onChat = pathname === CHAT_PAGE;
  const onMarketplace = isGuestMarketplaceRoute(pathname);
  useGuestConfinement(!onChat && !onMarketplace, pathname);
  if (!onChat && !onMarketplace) return null;
  return (
    <GuestGateProvider isGuest>
      <AppFrame>
        <LayoutTierProvider tier={layoutTier}>
          <GuestSidebarProvider>{children}</GuestSidebarProvider>
        </LayoutTierProvider>
      </AppFrame>
    </GuestGateProvider>
  );
}

export function AppShell({
  user,
  layoutTier,
  brand,
  cloudEnabled,
  canopyOrgProjectsEnabled = false,
  organizations = [],
  directRemoteControlAvailable = false,
  directRemoteControlAccountKey,
  externalAgentsEnabled = false,
  externalAgentComputersEnabled = false,
  recommendedConnectorsSession,
  ledgerFeedEnabled = false,
  workflowsPageEnabled = false,
  botsLabsEnabled = false,
  sharedArtifactsEnabled = false,
  billing,
  children,
  hasMobileActivation,
  isGuest = false,
  firstScreen = null,
  dataChoicesPending = false,
}: AppShellProps): JSX.Element | null {
  const pathname = usePathname();
  const {
    dataChoicesPending: dataChoicesSheetShowing,
    setDataChoicesPending,
    dataChoicesSaved,
  } = useCookieConsent();
  const dataChoicesSheetDue =
    dataChoicesPending &&
    !dataChoicesSaved &&
    !isGuest &&
    !isDataChoicesSuppressedRoute(pathname);
  useLayoutEffect((): (() => void) | undefined => {
    if (!dataChoicesSheetDue) return undefined;
    setDataChoicesPending(true);
    return (): void => setDataChoicesPending(false);
  }, [dataChoicesSheetDue, setDataChoicesPending]);

  const guestOffMarketplace = isGuest && !isGuestMarketplaceRoute(pathname);
  useGuestConfinement(guestOffMarketplace, pathname);
  const hintScope = useMemo(
    () => createWebPlanModeHintScope(user.accountKey ?? user.email),
    [user.accountKey, user.email],
  );
  useEffect(() => hintScope.start(), [hintScope]);
  const starsBrandRepository = githubStarRepositoryFor(brand) !== null;
  const starScope = useMemo(
    () =>
      isGuest || !starsBrandRepository
        ? null
        : createWebGitHubStarPromptScope(user.accountKey ?? user.email),
    [isGuest, starsBrandRepository, user.accountKey, user.email],
  );
  useEffect(() => starScope?.start(), [starScope]);
  if (guestOffMarketplace) return null;

  const mobileAppPrompt =
    hasMobileActivation === undefined ||
    isGuest ||
    dataChoicesSheetShowing ? null : (
      <MobileAppInterstitial
        brandDisplayName={brand.displayName}
        mobileApps={brand.web.mobileApps}
        hasMobileActivation={hasMobileActivation}
      />
    );

  const signedInContent = (
    <SidebarDataProvider
      key={user.accountKey ?? user.email}
      account={user}
      billing={billing}
      canopyOrgProjectsEnabled={canopyOrgProjectsEnabled}
      organizations={organizations}
      directRemoteControlAvailable={directRemoteControlAvailable}
      directRemoteControlAccountKey={directRemoteControlAccountKey}
      cloudEnabled={cloudEnabled}
    >
      {children}
    </SidebarDataProvider>
  );
  const content = isGuest ? (
    <GuestSidebarProvider key={user.accountKey ?? user.email}>
      {children}
    </GuestSidebarProvider>
  ) : (
    <FirstScreenProvider payload={firstScreen} account={user}>
      {signedInContent}
    </FirstScreenProvider>
  );
  const externalAgentsEnabledForShell = !isGuest && externalAgentsEnabled;
  const dataChoicesSheet = dataChoicesSheetDue ? <DataChoicesSheet /> : null;

  return (
    <AppFrame
      footer={
        <>
          {dataChoicesSheet}
          {mobileAppPrompt}
        </>
      }
      {...(isGuest || !user.accountKey
        ? {}
        : { reviewApprovalsUserId: user.accountKey })}
      {...(isGuest || recommendedConnectorsSession === undefined
        ? {}
        : { recommendedConnectorsSession })}
      externalAgentsEnabled={externalAgentsEnabledForShell}
      externalAgentComputersEnabled={
        externalAgentsEnabledForShell && externalAgentComputersEnabled
      }
    >
      <ExternalAgentsNavProvider enabled={externalAgentsEnabledForShell}>
        <LedgerFeedNavProvider enabled={!isGuest && ledgerFeedEnabled}>
          <WorkflowsNavProvider enabled={!isGuest && workflowsPageEnabled}>
            <ArtifactsNavProvider enabled={!isGuest && sharedArtifactsEnabled}>
              <PlanModeHintProvider store={hintScope.store}>
                <GitHubStarPromptProvider store={starScope?.store ?? null}>
                  <LayoutTierProvider tier={layoutTier}>
                    <BotsLabsProvider enabled={!isGuest && botsLabsEnabled}>
                      {content}
                    </BotsLabsProvider>
                  </LayoutTierProvider>
                </GitHubStarPromptProvider>
              </PlanModeHintProvider>
            </ArtifactsNavProvider>
          </WorkflowsNavProvider>
        </LedgerFeedNavProvider>
      </ExternalAgentsNavProvider>
    </AppFrame>
  );
}
