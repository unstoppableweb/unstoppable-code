import { useEffect, useMemo, useRef, type JSX, type ReactNode } from 'react';
import {
  useSettingsBootstrap,
  useSettingsStoreApi,
} from '@canopy/app-state/settings';
import {
  replayBlockClassFor,
  HOSTED_SETTINGS_PAGE_REPLAY_PRIVACY,
} from '@canopy/desktop-instrumentation/posthog-replay-surfaces';
import { hostedSettingsPageKey } from '@canopy/desktop-instrumentation/posthog-routes';
import {
  settingsRouteToPath,
  type AccountSettingsPage,
  type AccountSettingsRoute,
  type SettingsErrorCode,
  type SettingsRoute,
} from '@canopy/protocol/settings';
import {
  AccountSettingsFrame,
  HostedSettingsErrorState,
  HostedSettingsPage,
  HostedSettingsPageContent,
  HostedSettingsRouteLoading,
  preloadOrganizationTabPages,
  SettingsPageNoticeProvider,
} from '@canopy/ui-app/settings/pages';
import { organizationVisibleTabsFromBootstrap } from '@canopy/ui-app/settings/navigation';
import { lazyLoadErrorBoundaryHost } from '@/lib/desktop-error-boundary-host';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';
import { useNavigationStore } from '@/stores/navigationStore';
// Imported here, inside the hosted content chunk, so the device sections
// load with hosted pages rather than with the overlay.
import { AccountDeviceSettings } from './AccountDeviceSettings';
import { DesktopAccountDeviceSlotsProvider } from './DesktopAccountDeviceSlots';
import { GitHubDeviceSection } from '../GitHubDeviceSection';
import { DesktopGitDeviceSlotsProvider } from './DesktopGitDeviceSlots';
import { DesktopNotificationsDeviceSlotsProvider } from './DesktopNotificationsDeviceSlots';
import { DeviceAiGatewayPage } from './DeviceAiGatewayPage';
import { HostedSettingsHostFailureNotice } from './HostedSettingsHostFailureNotice';
import { useHostedSettingsAccount } from './desktop-settings-host-context';
import {
  hostedSettingsRouteKey,
  type HostedSettingsLocation,
} from './hosted-settings-location';
import {
  hostedSettingsOrganizationId,
  hostedSettingsRedirect,
} from './hosted-settings-model';
import { startHostedSettingsSignIn } from './hosted-settings-sign-in';

/**
 * Bootstrap failures that end the hosted session or rule the server out:
 * cached content is removed rather than left on screen behind them. An
 * identity mismatch between the bootstrap viewer and the desktop account is
 * reported by main as `expired`.
 */
const BLOCKING_BOOTSTRAP_CODES: ReadonlySet<SettingsErrorCode> =
  new Set<SettingsErrorCode>([
    'expired',
    'unauthenticated',
    'unsupported_server',
  ]);

function openOrganizations(): void {
  useNavigationStore
    .getState()
    .openAccountOrganizationSettings({ scope: 'organizations' });
}

/**
 * Signed out, the hosted Account page is the sign-in, so the signed-out
 * state's Sign in goes there and never leaves the app.
 */
function openAccountSignIn(): void {
  useNavigationStore
    .getState()
    .openAccountOrganizationSettings({ scope: 'account', page: 'account' });
}

/**
 * What signing in gives on an account page, for its signed-out state. A page
 * without a line of its own says the account-wide one.
 */
const SIGNED_OUT_MESSAGES: Partial<
  Readonly<Record<AccountSettingsPage, string>>
> = {
  profile: 'Log in to set up your public profile.',
  integrations: 'Log in to connect your messaging apps and add webhooks.',
  billing: 'Log in to see your credits, payment methods and invoices.',
  digests: 'Log in to choose the digests you get.',
};

/**
 * Account pages whose device sections always render, so signed out they show
 * only those sections: the Account page is then the sign-in itself, and
 * Notifications and Git keep this computer's own rows. The rest keep the
 * signed-out state and nothing under it.
 */
const SIGNED_OUT_DEVICE_PAGES: ReadonlySet<AccountSettingsPage> =
  new Set<AccountSettingsPage>([
    'account',
    // The Account page opened at Sign-in: the same sign-in row leads it.
    'security',
    'notifications',
    'git',
  ]);

type AccountScopeShellState =
  | 'loading'
  | 'signed_out'
  | 'error'
  | 'unavailable'
  | 'ready';

/**
 * An account page in every state: the account frame with this computer's
 * sections after it, around the host state or the shared page. One frame
 * stays mounted from loading to ready (or failed), so the header never moves.
 * The replay-classified wrapper encloses the frame in every state, so the
 * device sections are classified with the page they sit on. The wrapper's
 * test id names whether the shared page is showing.
 */
function AccountScopeShell({
  route,
  state,
  titleHidden = false,
  children,
}: {
  readonly route: AccountSettingsRoute;
  readonly state: AccountScopeShellState;
  /**
   * The page is its signed-out state alone: no visible title over it, so the
   * state sits where the Account page's sign-in does (Daniil, 2026-11-26).
   */
  readonly titleHidden?: boolean;
  readonly children?: ReactNode;
}): JSX.Element {
  const pageKey = hostedSettingsPageKey(route);
  return (
    <div
      key={pageKey}
      // A flex column at least as tall as the scroller, so the frame's column
      // can stretch under the header.
      className={`flex min-h-full flex-col ${replayBlockClassFor(
        HOSTED_SETTINGS_PAGE_REPLAY_PRIVACY[pageKey],
      )}`}
      data-testid={
        state === 'ready' ? 'hosted-settings-content' : 'hosted-settings-frame'
      }
      data-hosted-settings-state={state === 'ready' ? undefined : state}
      data-hosted-settings-page={pageKey}
    >
      {/* This computer's rows inside the shared pages (Switch account,
          Personal projects, the usage limit choice); the region after the
          page shows them while the page does not. */}
      <DesktopAccountDeviceSlotsProvider>
        {/* Git: GitHub on this computer, above GitHub in the cloud. */}
        <DesktopGitDeviceSlotsProvider>
          {/* Notifications: this computer's places and sounds in the
              shared page's rows. */}
          <DesktopNotificationsDeviceSlotsProvider>
            <AccountSettingsFrame
              titleHidden={titleHidden}
              after={
                <AccountDeviceSettings page={route.page} hostState={state} />
              }
            >
              {children}
            </AccountSettingsFrame>
          </DesktopNotificationsDeviceSlotsProvider>
        </DesktopGitDeviceSlotsProvider>
      </DesktopAccountDeviceSlotsProvider>
    </div>
  );
}

/**
 * An account page's loading body. Git leads with GitHub on this computer,
 * which needs no account, in the place the loaded page gives it (through
 * `DesktopGitDeviceSlots`), so nothing moves when the page arrives.
 */
function AccountRouteLoading({
  route,
}: {
  readonly route: AccountSettingsRoute;
}): JSX.Element {
  if (route.page !== 'git') return <HostedSettingsRouteLoading route={route} />;
  return (
    <div className="flex flex-col gap-10">
      <GitHubDeviceSection />
      <HostedSettingsRouteLoading route={route} />
    </div>
  );
}

/**
 * The frame around a non-account hosted page, keyed by the page it shows so
 * the replay classification mounts with the content it classifies. The
 * shared page passes the route it shows: while it holds the previous tab in
 * place, the frame is still that tab's.
 */
function renderHostedPageFrame(
  route: SettingsRoute,
  content: ReactNode,
): ReactNode {
  const pageKey = hostedSettingsPageKey(route);
  return (
    <div
      key={pageKey}
      className={`flex min-h-full flex-col ${replayBlockClassFor(
        HOSTED_SETTINGS_PAGE_REPLAY_PRIVACY[pageKey],
      )}`}
      data-testid="hosted-settings-content"
      data-hosted-settings-page={pageKey}
    >
      {content}
    </div>
  );
}

/**
 * A non-account route before its bootstrap is known: the route's loading
 * skeleton. An organization tab already draws its organization header and
 * page header where the page will, so nothing moves when the page arrives.
 */
function HostedRouteLoading({
  route,
}: {
  readonly route: SettingsRoute;
}): JSX.Element {
  return (
    // The same flex column as the page's frame, so the column sits where it
    // will once the page loads.
    <div className="flex min-h-full flex-col">
      <HostedSettingsRouteLoading route={route} />
    </div>
  );
}

function SignedInHostedSettingsContent({
  location,
}: {
  readonly location: HostedSettingsLocation;
}): JSX.Element {
  const store = useSettingsStoreApi();
  const route = location.route;
  const organizationId = hostedSettingsOrganizationId(route);
  const bootstrap = useSettingsBootstrap(organizationId);
  const redirect =
    bootstrap.status === 'ready' && bootstrap.data !== null
      ? hostedSettingsRedirect(location, bootstrap.data)
      : null;

  const redirectRef = useRef(redirect);
  redirectRef.current = redirect;
  const redirectKey =
    redirect === null
      ? null
      : `${hostedSettingsRouteKey(redirect.route)}#${redirect.notice ?? ''}`;
  useEffect(() => {
    const target = redirectRef.current;
    if (target === null) return;
    useNavigationStore
      .getState()
      .openAccountOrganizationSettings(target.route, {
        replace: true,
        ...(target.notice === undefined ? {} : { notice: target.notice }),
      });
  }, [redirectKey]);

  const retry = (): void => {
    const state = store.getState();
    void state.loadBootstrap(organizationId, { force: true });
    void state.loadPage(route, { force: true });
  };
  const openOnWeb = (): void =>
    openAuthenticatedCloudPage(settingsRouteToPath(route));

  const accountRoute = route.scope === 'account' ? route : null;
  const recovery = {
    onSignIn: startHostedSettingsSignIn,
    onOpenOrganizations: openOrganizations,
    onOpenOnWeb: openOnWeb,
  };
  // Shown inside the page, below its header (the Organizations list after a
  // lost-access redirect, or a failed host action), so the header keeps its
  // place.
  // The host failure shows in every state, the lost-access one included, so
  // a sign-in started from that recovery still reports its failure.
  const notice =
    location.notice === 'access-lost' ? (
      <>
        <HostedSettingsHostFailureNotice location={location} />
        <HostedSettingsErrorState code="forbidden" />
      </>
    ) : (
      <HostedSettingsHostFailureNotice location={location} />
    );

  const error = bootstrap.status === 'error' ? bootstrap.error : null;
  const blockingError =
    error !== null &&
    (bootstrap.data === null || BLOCKING_BOOTSTRAP_CODES.has(error.code))
      ? error
      : null;
  const errorState =
    blockingError === null ? null : (
      <HostedSettingsErrorState
        code={blockingError.code}
        onRetry={retry}
        // An ended hosted session re-mints on the next explicit action; a
        // missing credential needs a real sign-in.
        onSignIn={
          blockingError.code === 'expired' ? retry : startHostedSettingsSignIn
        }
        onOpenOrganizations={openOrganizations}
        onOpenOnWeb={openOnWeb}
      />
    );
  const loading = bootstrap.data === null || redirect !== null;

  // Entering an organization loads the chunks behind its tabs, so moving
  // between them waits only on page data.
  const bootstrapOrganization =
    bootstrap.data?.organization?.id === organizationId
      ? bootstrap.data.organization
      : undefined;
  const organizationTabs = useMemo(
    () =>
      bootstrapOrganization === undefined
        ? undefined
        : organizationVisibleTabsFromBootstrap(bootstrapOrganization),
    [bootstrapOrganization],
  );
  useEffect(() => {
    if (organizationId === null || organizationTabs === undefined) return;
    preloadOrganizationTabPages(organizationId, organizationTabs);
  }, [organizationId, organizationTabs]);

  if (accountRoute !== null) {
    // Git is always in the desktop rail for this computer's GitHub sign-in
    // and Git settings. Where the server doesn't offer GitHub for cloud work
    // (or predates the Git page), the shared page would report lost access,
    // so only the device sections show.
    const unavailable =
      bootstrap.data !== null &&
      accountRoute.page === 'git' &&
      bootstrap.data.account.gitEnabled !== true;
    // The server refused this computer's sign-in: the Account page's
    // sign-in row is then the one Sign in, the same as signed out, instead
    // of a second prompt above it.
    const serverSignedOut =
      blockingError?.code === 'unauthenticated' &&
      (accountRoute.page === 'account' || accountRoute.page === 'security');
    const state: AccountScopeShellState = serverSignedOut
      ? 'signed_out'
      : errorState !== null
        ? 'error'
        : loading
          ? 'loading'
          : unavailable
            ? 'unavailable'
            : 'ready';
    return (
      <SettingsPageNoticeProvider notice={notice}>
        <AccountScopeShell route={accountRoute} state={state}>
          {state === 'error' ? (
            errorState
          ) : state === 'loading' ? (
            <AccountRouteLoading route={accountRoute} />
          ) : state === 'ready' ? (
            <HostedSettingsPageContent
              route={route}
              errorBoundaryHost={lazyLoadErrorBoundaryHost}
              recovery={recovery}
            />
          ) : null}
        </AccountScopeShell>
      </SettingsPageNoticeProvider>
    );
  }

  // A sign-in started from the blocking error keeps its failure beside it.
  if (errorState !== null)
    return (
      <>
        <HostedSettingsHostFailureNotice location={location} />
        {errorState}
      </>
    );
  if (loading) return <HostedRouteLoading route={route} />;
  return (
    // Not keyed by page: the shared page keys `renderHostedPageFrame` by the
    // page it shows, and stays mounted across tabs so it can hold the
    // previous tab while the next one loads.
    <SettingsPageNoticeProvider notice={notice}>
      <HostedSettingsPage
        route={route}
        errorBoundaryHost={lazyLoadErrorBoundaryHost}
        recovery={recovery}
        renderFrame={renderHostedPageFrame}
      />
    </SettingsPageNoticeProvider>
  );
}

export interface HostedSettingsContentProps {
  readonly location: HostedSettingsLocation;
}

/**
 * The hosted destination's content area: the host state while the account
 * or bootstrap is unknown or failed, otherwise the shared page for the route.
 * Account pages render one account frame in every state, with this
 * computer's sections after it, so those work signed out and while hosted
 * data loads or fails. Local settings panels never depend on it.
 */
export function HostedSettingsContent({
  location,
}: HostedSettingsContentProps): JSX.Element {
  const account = useHostedSettingsAccount();
  const route = location.route;
  if (account.status === 'loading') {
    if (route.scope !== 'account') return <HostedRouteLoading route={route} />;
    return (
      <AccountScopeShell route={route} state="loading">
        <AccountRouteLoading route={route} />
      </AccountScopeShell>
    );
  }
  if (account.status === 'signed_out') {
    if (route.scope !== 'account')
      return (
        <HostedSettingsErrorState
          code="signed_out"
          onSignIn={openAccountSignIn}
        />
      );
    // Where this computer's sections fill the page, they lead it with no
    // sign-in prompt (the Account page is the sign-in). Pages with nothing
    // on this computer say what signing in gives there, and their Sign in
    // opens the Account page.
    // Signed out, the AI gateway page sets up this device's own gateway.
    const deviceGateway = route.page === 'ai-gateway';
    const deviceSections = SIGNED_OUT_DEVICE_PAGES.has(route.page);
    return (
      <AccountScopeShell
        route={route}
        state="signed_out"
        titleHidden={!deviceGateway && !deviceSections}
      >
        {deviceGateway ? (
          <DeviceAiGatewayPage />
        ) : deviceSections ? null : (
          <HostedSettingsErrorState
            code="signed_out"
            onSignIn={openAccountSignIn}
            signedOutMessage={SIGNED_OUT_MESSAGES[route.page]}
          />
        )}
      </AccountScopeShell>
    );
  }
  return <SignedInHostedSettingsContent location={location} />;
}
