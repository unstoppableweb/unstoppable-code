'use client';

import type { JSX, ReactNode } from 'react';
import { useCanopyClient } from '@canopy/app-state';
import {
  SettingsRowsGroup,
  SettingsRowsSection,
} from '@canopy/ui-shared/components';
import { Notice } from '@canopy/ui-shared/primitives/Notice';
import { useSettingsSearchParams } from '../host';
import { ACCOUNT_DIGEST_OWNER } from '../digests/digest-api';
import { useDigestPreferences } from '../digests/digest-preferences-card';
import { WorkDigestRows } from './digest-preferences-section';
import {
  ArtifactShareEmailsRow,
  useArtifactShareEmailPreference,
} from '../ArtifactShareEmailsSetting';
import { InstallUpdateEmailsRow } from './install-update-emails-section';
import {
  useNotificationsDeviceSlots,
  type NotificationsDeviceParts,
} from './notifications-device-slots';
import { PushNotificationsRow } from './push-preferences-section';

/**
 * `/account/notifications`: where notifications reach the viewer, what they
 * are about, and the emails the product sends.
 *
 * - "Show notifications": the device's places (desktop: in the app and on
 *   this computer, from the host's {@link useNotificationsDeviceSlots}),
 *   then "On your phone", the account's push switch.
 * - The device's own sections, such as "Notify me about".
 * - "Email": the work digest, updates to installed items and artifacts
 *   shared with the viewer.
 *
 * Each row loads its own value. Without a host provider (web) the page shows
 * the account's rows only.
 */
// `account.notifications` page data is empty, so the page takes no props
// (it still satisfies the registry's `SettingsPageProps` component type).
export function NotificationsPage(): JSX.Element {
  // The unsubscribe endpoint redirects here with `?digestUnsubscribed=1` after
  // a confirmed opt-out. Without this the redirect landed on an unchanged page
  // and the user got no acknowledgement that anything happened.
  const params = useSettingsSearchParams();
  const unsubscribed = params.get('digestUnsubscribed') === '1';
  const installUpdatesNotice = installUpdatesUnsubscribedNotice(
    params.get('installUpdatesUnsubscribed'),
  );
  const deviceSlots = useNotificationsDeviceSlots();

  const renderSections = (
    device: NotificationsDeviceParts | null,
  ): ReactNode => (
    <>
      <SettingsRowsSection
        title="Show notifications"
        headingId="notifications-show-heading"
        dataTestId="notifications-show-section"
      >
        <SettingsRowsGroup>
          {device?.showRows}
          <PushNotificationsRow />
        </SettingsRowsGroup>
      </SettingsRowsSection>
      {device?.sections}
      <EmailNotificationsSection />
    </>
  );

  return (
    <div
      className="flex flex-col gap-10"
      data-testid="account-notifications-page"
    >
      {unsubscribed && (
        <Notice intent="neutral" data-testid="digest-unsubscribed-notice">
          You have been unsubscribed. You can turn work digests back on below at
          any time.
        </Notice>
      )}
      {installUpdatesNotice && (
        <Notice
          intent="neutral"
          data-testid="install-updates-unsubscribed-notice"
        >
          {installUpdatesNotice}
        </Notice>
      )}
      {deviceSlots === null ? (
        renderSections(null)
      ) : (
        <deviceSlots.DeviceNotifications>
          {renderSections}
        </deviceSlots.DeviceNotifications>
      )}
    </div>
  );
}

/**
 * The emails the product sends: the work digest (once its preferences load,
 * and only while digests exist for this viewer), updates to installed items
 * (when the host offers them) and artifacts shared with the viewer (once its
 * read says the setting exists, or the read failed). Nothing while none
 * shows.
 */
function EmailNotificationsSection(): JSX.Element | null {
  const digest = useDigestPreferences(ACCOUNT_DIGEST_OWNER);
  const installUpdatesShown =
    useCanopyClient().capabilities.installUpdateEmails === true;
  const artifactShare = useArtifactShareEmailPreference();
  // Nothing until the first read: with the flag off the read answers 404,
  // and drawing the row first would flash an unreleased feature.
  const digestShown = digest.available && !digest.loading;
  if (!digestShown && !installUpdatesShown && !artifactShare.shown) {
    return null;
  }
  return (
    <SettingsRowsSection
      title="Email"
      headingId="notifications-email-heading"
      dataTestId="notifications-email-section"
    >
      <SettingsRowsGroup>
        {digestShown ? <WorkDigestRows digest={digest} /> : null}
        <InstallUpdateEmailsRow />
        <ArtifactShareEmailsRow preference={artifactShare} />
      </SettingsRowsGroup>
    </SettingsRowsSection>
  );
}

function installUpdatesUnsubscribedNotice(scope: string | null): string | null {
  if (scope === 'item') {
    return "You won't get any more update emails about that item. Emails about your other installs keep coming.";
  }
  if (scope === 'all') {
    return "You've turned off update emails for things you installed. You can turn them back on below anytime.";
  }
  return null;
}
