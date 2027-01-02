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

function openAccountSignIn(): void {
  useNavigationStore
    .getState()
    .openAccountOrganizationSettings({ scope: 'account', page: 'account' });
}

const SIGNED_OUT_MESSAGES: Partial<
  Readonly<Record<AccountSettingsPage, string>>
> = {
  profile: 'Log in to set up your public profile.',
  integrations: 'Log in to connect your messaging apps and add webhooks.',
  billing: 'Log in to see your credits, payment methods and invoices.',
  digests: 'Log in to choose the digests you get.',
};

const SIGNED_OUT_DEVICE_PAGES: ReadonlySet<AccountSettingsPage> =
  new Set<AccountSettingsPage>(['account', 'security', 'notifications', 'git']);

type AccountScopeShellState =
  | 'loading'
  | 'signed_out'
  | 'error'
  | 'unavailable'
  | 'ready';

function AccountScopeShell({
  route,
  state,
  titleHidden = false,
  children,
}: {
  readonly route: AccountSettingsRoute;
  readonly state: AccountScopeShellState;
  readonly titleHidden?: boolean;
  readonly children?: ReactNode;
}): JSX.Element {
  const pageKey = hostedSettingsPageKey(route);
  return (
    <div
      key={pageKey}
      className={`flex min-h-full flex-col ${replayBlockClassFor(
        HOSTED_SETTINGS_PAGE_REPLAY_PRIVACY[pageKey],
      )}`}
      data-testid={
        state === 'ready' ? 'hosted-settings-content' : 'hosted-settings-frame'
      }
      data-hosted-settings-state={state === 'ready' ? undefined : state}
      data-hosted-settings-page={pageKey}
    >
      <DesktopAccountDeviceSlotsProvider>
        <DesktopGitDeviceSlotsProvider>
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

function HostedRouteLoading({
  route,
}: {
  readonly route: SettingsRoute;
}): JSX.Element {
  return (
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
        onSignIn={
          blockingError.code === 'expired' ? retry : startHostedSettingsSignIn
        }
        onOpenOrganizations={openOrganizations}
        onOpenOnWeb={openOnWeb}
      />
    );
  const loading = bootstrap.data === null || redirect !== null;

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
    const unavailable =
      bootstrap.data !== null &&
      accountRoute.page === 'git' &&
      bootstrap.data.account.gitEnabled !== true;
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

  if (errorState !== null)
    return (
      <>
        <HostedSettingsHostFailureNotice location={location} />
        {errorState}
      </>
    );
  if (loading) return <HostedRouteLoading route={route} />;
  return (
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
