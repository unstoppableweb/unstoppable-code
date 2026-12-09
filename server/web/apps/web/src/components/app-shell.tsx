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

/**
 * Loaded only while the account still owes its one-time data choices, so
 * other protected pages carry none of it. Client only: it seeds from the
 * browser's cookie-consent cookie, which the server render cannot match.
 */
const DataChoicesSheet = dynamic(
  () =>
    import('@/components/onboarding/data-choices-sheet').then(
      (module) => module.DataChoicesSheet,
    ),
  { ssr: false },
);

/** Auth handoff and gate pages finish their own flow first. */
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

/**
 * The signed-in principal, as the chrome needs it. Now that `TopNav` is gone
 * the only thing rendering a user in this shell is the sidebar's account menu,
 * so the type is that component's contract rather than a nav's.
 */
export type AppShellUser = AccountMenuUser;

export interface AppShellProps {
  user: AppShellUser;
  /**
   * The tier the server read from the request's user agent. It seeds the
   * hydration pass, so a phone gets the drawer frame (and a desktop the rail)
   * in the server HTML instead of snapping once `matchMedia` resolves.
   */
  layoutTier?: LayoutTier;
  brand: WebBrandRuntime;
  /**
   * Whether this deployment serves cloud agents (Agentic Core configured).
   * `/api/cloud/*` is gated by the same decision, so the lightweight sidebar
   * poll must use it.
   */
  cloudEnabled: boolean;
  /** Organization projects for a signed-in account, plus the viewer's memberships (CAN-2953). */
  canopyOrgProjectsEnabled?: boolean;
  organizations?: readonly WorkspaceContextOrganization[];
  /**
   * Account MCP connections for a signed-in account. Lets the Getting
   * started checklist sign a suggested tool in from the account, without a
   * paired desktop.
   */
  accountMcpEnabled?: boolean;
  /** Server-resolved visibility for the External agents account navigation. */
  externalAgentsEnabled?: boolean;
  /** Server-resolved: hosted agents can pair computers directly (CAN-5985). */
  externalAgentComputersEnabled?: boolean;
  recommendedConnectorsSession?: RecommendedConnectorsSession;
  /**
   * Resolved `canopy-ledger-enabled`: whether the rail serves the Feed row.
   * The Feed page and its read routes check the same flag themselves.
   */
  ledgerFeedEnabled?: boolean;
  /**
   * Resolved web Workflows page gate (CAN-6341): whether the rail's Workflows
   * row opens `/portal/workflows`. The page checks the same gate itself.
   */
  workflowsPageEnabled?: boolean;
  /** The account's Bots Labs choice (CAN-8318); the Portal's Bots section and list. */
  botsLabsEnabled?: boolean;
  /**
   * Whether the rail serves the Artifacts row (CAN-8227): a signed-in
   * account. The page checks the same account gate itself.
   */
  sharedArtifactsEnabled?: boolean;
  /**
   * Whether direct Remote Control over the device relay is on for this
   * account (CAN-5985), the only Remote Control route (CAN-5986). The rail
   * offers its Remote Control row while it is.
   */
  directRemoteControlAvailable?: boolean;
  /**
   * The account key the browser stores its direct Remote Control selection
   * under (the account's external ID), so routes off `/chat` know whether
   * the selected computer is controlled directly (CAN-5985).
   */
  directRemoteControlAccountKey?: string;
  /**
   * Server-resolved billing chrome, threaded to the account menu's AI Credits
   * row. `null` when the billing flag is off or the user is non-ACTIVE, in
   * which case the menu shows no AI Credits row.
   */
  billing: BillingChrome | null;
  children: ReactNode;
  /**
   * Whether this account already registered a mobile device. Suppresses the
   * mobile-app interstitial. `undefined` means the caller did not resolve the
   * activation signal, so the shell does not mount the prompt. Treating
   * unknown as "not activated" would reintroduce the promo for already-active
   * accounts on public/profile/subscribe shells and would alter `/share/*`,
   * which is explicitly out of scope for CAN-1939.
   */
  hasMobileActivation?: boolean;
  /**
   * Whether the signed-in principal is a browser guest (REG-2784). Guests are
   * confined to `/chat` and the public Marketplace; see the navigation guard
   * below for why this cannot be left to the server layout alone.
   */
  isGuest?: boolean;
  /**
   * The app-wide first-screen reads (rail rows, onboarding profile, Remote
   * Control session, chat selection) when they arrived in time for the server
   * render; `null` leaves them to the browser, as before.
   */
  firstScreen?: FirstScreenPayload | null;
  /**
   * The signed-in one-time "What you share" sheet is still due for this
   * account (`data-choices-v1` not recorded). Resolved on the server only for
   * ACTIVE non-guest users while Datadog RUM is configured; a failed read
   * resolves to `false` so it never blocks the layout.
   */
  dataChoicesPending?: boolean;
}

/**
 * The public Marketplace (CAN-2989), by the one predicate the proxy and the
 * protected-route gate also use. Admission is not authorization: every
 * account-scoped read and mutation behind these routes checks its own session.
 */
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

/** The full-viewport app frame every sidebar-bearing surface shares. */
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
  /** The signed-in session user; unset for guests (CAN-7162). */
  reviewApprovalsUserId?: string;
  recommendedConnectorsSession?: RecommendedConnectorsSession;
  children: ReactNode;
}): JSX.Element {
  // Scope body portals without a document-wide :has() lookup on each update.
  // Releasing the frame restores normal selection on public web pages.
  useEffect(() => {
    document.body.setAttribute('data-app-selection', '');
    return () => document.body.removeAttribute('data-app-selection');
  }, []);

  // A fixed-height, non-scrolling column so a child surface can fill the
  // region via `h-full` and pin a sticky composer to the true
  // viewport bottom. The height follows the DYNAMIC viewport (`100dvh`), not
  // `100vh`: on mobile browsers `100vh` tracks the large viewport, so the
  // frame would be taller than the visible area while browser chrome is
  // showing and the document would scroll.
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

/** Sessionless chat and Marketplace share one guest gate and navigation rail. */
export function VisitorShell({
  layoutTier,
  children,
}: {
  /**
   * The same first-paint seed `AppShell` takes. The rail is rendered by this
   * shell, so without it a phone visitor is served the desktop rail and only
   * gets the drawer once `matchMedia` resolves after hydration.
   */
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
        {/* No session, so no cloud chats to read yet (CAN-2989). */}
        <LayoutTierProvider tier={layoutTier}>
          <GuestSidebarProvider>{children}</GuestSidebarProvider>
        </LayoutTierProvider>
      </AppFrame>
    </GuestGateProvider>
  );
}

/**
 * The one signed-in chrome.
 *
 * There is no longer a "standard" (marketing top-nav) mode: every protected
 * route renders inside the same full-viewport app frame, with the `/chat`
 * workspace rail on the left and the route's page as right-hand content, URLs
 * unchanged. `TopNav`, the ambient glyph backdrop, and the site footer are gone
 * from signed-in surfaces — the public shell still carries all three, and the
 * rail carries the brand row and the account menu the nav used to own.
 *
 * This stays a client component, and the route decision stays a `usePathname()`
 * read, for the reason the predicates above document: a shared SERVER layout is
 * not re-rendered when navigating between its children, so a props- or
 * header-based chrome decision goes stale after the first client navigation.
 */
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
  // Hold the cookie banner back from hydration on, from the server's answer,
  // rather than once the sheet's chunk has loaded: a banner click in that gap
  // would be asked again by the sheet. Saving releases it for this document.
  useLayoutEffect((): (() => void) | undefined => {
    if (!dataChoicesSheetDue) return undefined;
    setDataChoicesPending(true);
    return (): void => setDataChoicesPending(false);
  }, [dataChoicesSheetDue, setDataChoicesPending]);

  // Guest confinement, CLIENT-NAVIGATION half (REG-2784).
  //
  // `(protected)/layout.tsx` redirects a guest off every surface but the
  // public Marketplace, but that only runs on a hard navigation: Next
  // preserves a shared server
  // layout across client-side navigation between its children — the same
  // staleness the chrome predicate above exists to work around. So a guest
  // rendered here could click through the account menu to `/account` and never
  // re-run the layout gate. This applies the same rule to the live pathname,
  // which is what makes "(protected) surfaces outside the public Marketplace
  // redirect guests to /login" hold on both navigation kinds.
  //
  // Surface confinement, not an authorization boundary — that is
  // `getCurrentSessionUser`'s `allowAnonymous` default-deny, which rejects
  // guests on every API that has not opted in, the cloud routes included
  // (CAN-6924), regardless of what renders.
  const guestOffMarketplace = isGuest && !isGuestMarketplaceRoute(pathname);
  useGuestConfinement(guestOffMarketplace, pathname);
  const hintScope = useMemo(
    () => createWebPlanModeHintScope(user.accountKey ?? user.email),
    [user.accountKey, user.email],
  );
  useEffect(() => hintScope.start(), [hintScope]);
  // The GitHub star prompt (CAN-5604): no store for guests or a brand
  // without a github.com source repository, so nothing counts or shows.
  const starsBrandRepository = githubStarRepositoryFor(brand) !== null;
  const starScope = useMemo(
    () =>
      isGuest || !starsBrandRepository
        ? null
        : createWebGitHubStarPromptScope(user.accountKey ?? user.email),
    [isGuest, starsBrandRepository, user.accountKey, user.email],
  );
  useEffect(() => starScope?.start(), [starScope]);
  // Render nothing rather than paint a surface the guest is being moved off.
  if (guestOffMarketplace) return null;

  // Rendered from the shared shell (rather than per page) so a phone visitor
  // sees it wherever they land. It is a non-blocking bottom sheet that renders
  // null on the server and on any non-mobile/ineligible visit, so mounting it
  // here is free.
  // Never for a guest: there is no account for the app to sign in to, and a
  // guest now reaches the Marketplace, where no route-level suppression
  // applies (CAN-2989).
  // Never alongside the data choices sheet: both pin to the bottom edge.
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

  // Every authenticated protected route shares one provider, data tier and
  // frame, around the reads the server made for its first screen.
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
  // Guests share the navigation-only rail without starting account data hooks.
  // No cloud leg: the cloud routes answer a guest as no session (CAN-6924),
  // so polling them only made refused requests every few seconds.
  // Keyed by identity so one guest's rows can never outlive a session change.
  // They get no first-screen reads: those are read for an account only.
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
  // A fixed overlay, outside the frame's in-flow footer: appearing and saving
  // must not resize the page region above it.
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
