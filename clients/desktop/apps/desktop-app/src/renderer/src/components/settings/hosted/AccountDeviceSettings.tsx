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

export type HostedAccountPageState =
  | 'loading'
  | 'signed_out'
  | 'error'
  | 'unavailable'
  | 'ready';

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

function AccountPageDeviceSettings({
  page,
  hostState,
}: {
  readonly page: AccountSettingsPage;
  readonly hostState: HostedAccountPageState;
}): JSX.Element | null {
  const inHostedPage = useDeviceRowInHostedPage('account');
  if (inHostedPage || hostState === 'loading') return null;
  const signInNeeded = hostState === 'signed_out';
  return (
    <DeviceSettingsRegion page={page}>
      <SettingsSection
        ariaLabel="Log in"
        dataTestId="account-device-card-cloud-account"
      >
        <CanopyCloudAccountSection
          presentation="switch-account"
          signInNeeded={signInNeeded}
          standalone
        />
      </SettingsSection>
    </DeviceSettingsRegion>
  );
}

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
  const catalog = usePersonalCatalog({ readList: false });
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
  readonly page: AccountSettingsPage;
  readonly hostState: HostedAccountPageState;
}

export function AccountDeviceSettings({
  page,
  hostState,
}: AccountDeviceSettingsProps): JSX.Element | null {
  switch (page) {
    case 'account':
    case 'security':
      return <AccountPageDeviceSettings page={page} hostState={hostState} />;
    case 'profile':
      return <ProfilePageDeviceSettings hostState={hostState} />;
    case 'notifications':
      return <NotificationsPageDeviceSettings />;
    case 'git':
      return <GitPageDeviceSettings hostState={hostState} />;
    case 'integrations':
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
