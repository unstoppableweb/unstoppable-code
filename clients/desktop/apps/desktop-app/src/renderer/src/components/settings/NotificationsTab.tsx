import type { JSX } from 'react';
import { CloudDigestSettings } from './CloudDigestSettings';
import { useHostedSettingsAvailable } from './hosted/hosted-settings-availability';
import { useNotificationSettings } from './notification-settings';
import {
  NotifyAboutSection,
  PromotionalNotificationsSection,
  ShowNotificationsDeviceRows,
} from './NotificationDeviceSections';
import {
  SettingsGroup,
  SettingsPage,
  SettingsLoading,
  SettingsSection,
} from './SettingsLayout';

export function NotificationsTab(): JSX.Element {
  const settings = useNotificationSettings();
  const hostedSettingsAvailable = useHostedSettingsAvailable();

  if (!settings.loaded) {
    return (
      <SettingsPage title="Notifications">
        <SettingsLoading />
      </SettingsPage>
    );
  }

  return (
    <SettingsPage title="Notifications" dataTestId="settings-tab-notifications">
      <SettingsSection
        title="Show notifications"
        headingId="notifications-local-show-heading"
      >
        <SettingsGroup>
          <ShowNotificationsDeviceRows settings={settings} />
        </SettingsGroup>
      </SettingsSection>

      <NotifyAboutSection settings={settings} />

      <PromotionalNotificationsSection settings={settings} />

      {!hostedSettingsAvailable && <CloudDigestSettings />}
    </SettingsPage>
  );
}
