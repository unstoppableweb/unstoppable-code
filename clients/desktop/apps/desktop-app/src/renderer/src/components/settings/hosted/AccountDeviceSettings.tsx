import type { JSX, ReactNode } from 'react';
import type { AccountSettingsPage } from '@canopy/protocol/settings';
import { usePersonalCatalog } from '@canopy/ui-app/settings/account/personal-catalog-card';
import { CanopyCloudAccountSection } from '../CanopyCloudAccountSection';
import { GitHubDeviceSection } from '../GitHubDeviceSection';
import { GitSettingsSections } from '../GitTab';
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
import { useGitHubRowsInHostedPage } from './DesktopGitDeviceSlots';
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
 * GitHub sign-in and Git settings, and personal-catalog choice.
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
 * This computer's Git rows: GitHub on this computer, here only while the
 * shared Git page is not showing it above GitHub in the cloud (see
 * `DesktopGitDeviceSlots`), then this computer's Git settings. They
 * show in every state, signed out included, since none of them needs the
 * account. While the page loads, the loading body shows the sign-in in its
 * place on the page (`AccountRouteLoading`), so it isn't shown here too.
 */
function GitPageDeviceSettings({
  hostState,
}: {
  readonly hostState: HostedAccountPageState;
}): JSX.Element {
  const githubInHostedPage = useGitHubRowsInHostedPage();
  return (
    <DeviceSettingsRegion page="git">
      {githubInHostedPage || hostState === 'loading' ? null : (
        <GitHubDeviceSection />
      )}
      <GitSettingsSections />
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
 * without device content (Connections, Digests, Billing, whose device row
 * needs the shared page, and their detail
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
    case 'git':
      return <GitPageDeviceSettings hostState={hostState} />;
    case 'integrations':
    // Connections has no rows of this computer's. Listening for a messaging
    // channel has no switch: its only control is the channel row's Turn on
    // in Messaging apps (CAN-9004). The turn-off fallback once shown while
    // the Slack rows were absent is gone by design (CAN-9002 design review):
    // with the web's Slack gate off or Slack unconfigured the mention
    // resolver refuses every mention; signed out, no hosted session reaches
    // this computer; and if the page fails to load, turning off Remote
    // access's "Allow your other devices to control this computer"
    // (`ALLOW_INCOMING_LABEL`) ends every hosted session, Slack's included.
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
