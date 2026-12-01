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

/**
 * Notifications without hosted settings: this computer's places and kinds,
 * the same rows the hosted Notifications page shows on desktop. The phone
 * and email rows are account settings, so they live only on the hosted page.
 */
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

      {/*
       * Cloud-account settings, unlike every local preference above, so this
       * sits last and renders nothing at all unless a connected account and
       * the digests flag both say the surface exists. It returns its own
       * page section. With hosted settings available, work digests live on
       * the hosted Notifications page instead.
       */}
      {!hostedSettingsAvailable && <CloudDigestSettings />}
    </SettingsPage>
  );
}
