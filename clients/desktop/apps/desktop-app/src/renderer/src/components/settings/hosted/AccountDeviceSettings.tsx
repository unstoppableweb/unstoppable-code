import type { JSX, ReactNode } from 'react';
import type { AccountSettingsPage } from '@canopy/protocol/settings';
import { usePersonalCatalog } from '@canopy/ui-app/settings/account/personal-catalog-card';
import { ProviderAuthPanel } from '@/components/auth/ProviderAuthPanel';
import { CanopyCloudAccountSection } from '../CanopyCloudAccountSection';
import { LinearKeyRow } from '../LinearKeyRow';
import {
  NotifyAboutSection,
  PromotionalNotificationsSection,
  ShowNotificationsDeviceRows,
} from '../NotificationDeviceSections';
import { useNotificationSettings } from '../notification-settings';
import { SettingsGroup, SettingsSection } from '../SettingsLayout';
import {
  DesktopPersonalProjectsSwitch,
  useDeviceRowInHostedPage,
} from './DesktopAccountDeviceSlots';
import { useGitHubRowsInHostedPage } from './DesktopIntegrationsDeviceSlots';
import { useNotificationRowsInHostedPage } from './DesktopNotificationsDeviceSlots';

/** Where the hosted account page above the device sections stands. */
export type HostedAccountPageState =
  | 'loading'
  | 'signed_out'
  | 'error'
  | 'unavailable'
  | 'ready';

/**
 * Desktop-only sections under a hosted account page (rendered through the
 * shared frame's `after` region). They hold what is stored on this computer
 * rather than in the account: this computer's cloud sign-in, notification
 * preferences (only while the shared page is not showing them itself),
 * GitHub sign-in, Linear key and personal-catalog choice.
 *
 * No section is headed "On this computer": that heading said where a
 * setting is stored, not what it does, and signed out it sat over the
 * page's only content. Each section is named by its own rows, and the
 * region keeps the name for assistive technology.
 *
 * The sections read and write through `window.api` only, never the hosted
 * settings client or store, so they work signed out and while hosted data
 * loads or fails. One exception: turning Personal projects off also asks
 * the web to remove the list, which only the hosted client can do; when
 * that fails, the row says so. They render as shared `SettingsCard`
 * sections, the same grouped rows as the hosted sections above them, so they
 * read as more of the page rather than a second card style.
 */

function DeviceSettingsRegion({
  page,
  children,
}: {
  page: AccountSettingsPage;
  children: ReactNode;
}): JSX.Element {
  return (
    <section
      aria-label="On this computer"
      className="flex flex-col gap-10"
      data-testid={`account-device-settings-${page}`}
    >
      {children}
    </section>
  );
}

/**
 * This computer's sign-in. The shared Account page shows it as the last row
 * of its Profile section (`DesktopAccountDeviceSlots`); until that page shows
 * (signed out, failed), it shows here on its own, so signing in never
 * needs the account. While the page loads it waits for its place there, as
 * Public profile's row does: shown here, the skeleton would push it down and
 * the page would then move it up.
 */
function AccountPageDeviceSettings({
  page,
  hostState,
}: {
  readonly page: AccountSettingsPage;
  readonly hostState: HostedAccountPageState;
}): JSX.Element | null {
  const inHostedPage = useDeviceRowInHostedPage('account');
  if (inHostedPage || hostState === 'loading') return null;
  // The page above is signed out, so this row asks to sign in.
  const signInNeeded = hostState === 'signed_out';
  return (
    <DeviceSettingsRegion page={page}>
      <SettingsSection
        ariaLabel="Log in"
        dataTestId="account-device-card-cloud-account"
      >
        {/* Signed out this is the page: the centered sign-in. Otherwise the
            row, in its own box. */}
        <CanopyCloudAccountSection
          presentation="switch-account"
          signInNeeded={signInNeeded}
          standalone
        />
      </SettingsSection>
    </DeviceSettingsRegion>
  );
}

/**
 * This computer's Personal projects switch, on its own while the shared
 * Public profile page failed to show it among the account's rows. Signed out
 * there is nothing to share the list with, so the page is its sign-in state
 * alone; while the page loads, the row waits for its place in it. It is the
 * same switch as in the shared page: turning it off removes the list from
 * the web too.
 */
function ProfilePageDeviceSettings({
  hostState,
}: {
  readonly hostState: HostedAccountPageState;
}): JSX.Element | null {
  const inHostedPage = useDeviceRowInHostedPage('profile');
  if (inHostedPage || hostState === 'signed_out' || hostState === 'loading')
    return null;
  return <ProfilePageDeviceRow />;
}

function ProfilePageDeviceRow(): JSX.Element | null {
  // The removal only: the page that reads the list is the one that failed,
  // and this row shows no count.
  const catalog = usePersonalCatalog({ readList: false });
  // Nothing at all, not even the heading, while the catalog is hidden.
  return (
    <DesktopPersonalProjectsSwitch
      removeFromWeb={catalog.removeFromWeb}
      removeFailure={catalog.removeError}
      renderFrame={(row) => (
        <DeviceSettingsRegion page="profile">
          <SettingsSection
            ariaLabel="Personal projects"
            dataTestId="personal-catalog-settings"
          >
            <SettingsGroup>{row}</SettingsGroup>
          </SettingsSection>
        </DeviceSettingsRegion>
      )}
    />
  );
}

/**
 * This computer's notification rows. The shared Notifications page places
 * them among the account's rows once it shows (see
 * `DesktopNotificationsDeviceSlots`); until then (signed out, loading,
 * failed) they show here on their own, under the same headings.
 */
function NotificationsPageDeviceSettings(): JSX.Element | null {
  const inHostedPage = useNotificationRowsInHostedPage();
  return inHostedPage ? null : <NotificationsDeviceRegion />;
}

function NotificationsDeviceRegion(): JSX.Element {
  const settings = useNotificationSettings();
  return (
    <DeviceSettingsRegion page="notifications">
      <SettingsSection
        title="Show notifications"
        headingId="notifications-device-show-heading"
        dataTestId="account-device-card-notifications"
      >
        <SettingsGroup>
          <ShowNotificationsDeviceRows settings={settings} />
        </SettingsGroup>
      </SettingsSection>
      <NotifyAboutSection settings={settings} />
      <PromotionalNotificationsSection settings={settings} />
    </DeviceSettingsRegion>
  );
}

/**
 * This computer's Connections rows: the GitHub sign-in, on its own only while
 * the shared page is not showing it in its GitHub card (see
 * `DesktopIntegrationsDeviceSlots`) and the Linear key. Listening for a
 * messaging channel has no switch here: its only control is the channel
 * row's Turn on in Messaging apps (CAN-9004).
 *
 * The turn-off fallback this page once showed when the Slack rows were
 * absent is gone by design (CAN-9002 design review). A person can still stop
 * Slack starting work in each state where the rows are absent:
 * - the web's Slack gate is off, or Slack isn't configured: the mention
 *   resolver refuses every mention (`not_enabled`, `slack_unavailable`);
 * - this computer is signed out: its relay and every hosted session belong
 *   to the signed-in account, so none reaches it;
 * - the page failed to load: turning off Remote access's "Allow your other
 *   devices to control this computer" (`ALLOW_INCOMING_LABEL`) ends every
 *   hosted session on this computer, Slack's included.
 */
function IntegrationsPageDeviceSettings(): JSX.Element {
  const githubInHostedPage = useGitHubRowsInHostedPage();
  return (
    <DeviceSettingsRegion page="integrations">
      {githubInHostedPage ? null : (
        <SettingsSection
          ariaLabel="GitHub"
          dataTestId="account-device-card-github"
        >
          <SettingsGroup>
            <ProviderAuthPanel provider="github" layout="card" />
          </SettingsGroup>
        </SettingsSection>
      )}
      <SettingsSection
        ariaLabel="Linear"
        dataTestId="account-device-card-linear"
      >
        <SettingsGroup>
          <LinearKeyRow />
        </SettingsGroup>
      </SettingsSection>
    </DeviceSettingsRegion>
  );
}

export interface AccountDeviceSettingsProps {
  /** The hosted account page the sections sit under. */
  readonly page: AccountSettingsPage;
  /** Where the hosted page above stands. */
  readonly hostState: HostedAccountPageState;
}

/**
 * This computer's settings for a hosted account page, or `null` for pages
 * without device content (Digests, Billing, whose device row needs the
 * shared page, and their detail
 * routes, and Labs, Plugins and MCP servers, which desktop shows in its own
 * sections).
 */
export function AccountDeviceSettings({
  page,
  hostState,
}: AccountDeviceSettingsProps): JSX.Element | null {
  switch (page) {
    case 'account':
    case 'security':
      // Security is the Account page opened at Sign-in.
      return <AccountPageDeviceSettings page={page} hostState={hostState} />;
    case 'profile':
      return <ProfilePageDeviceSettings hostState={hostState} />;
    case 'notifications':
      return <NotificationsPageDeviceSettings />;
    case 'integrations':
      return <IntegrationsPageDeviceSettings />;
    case 'digests':
    case 'model-providers':
    case 'cloud-chats':
    case 'ai-gateway':
    case 'billing':
    case 'plugins':
    case 'mcp':
    case 'delegation':
    case 'labs':
    case 'appearance':
      return null;
  }
}
