'use client';

import type { JSX, ReactNode } from 'react';
import {
  DelayedLoadingPlaceholder,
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
import {
  InstallUpdateEmailsPreferenceRow,
  useInstallUpdateEmailPreference,
} from '../InstallUpdateEmailsSetting';
import {
  EmailNotificationsSectionFrame,
  EmailRowsSkeleton,
  useKnownEmailRows,
} from './notifications-page-skeleton';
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
 * The emails the product sends: the work digest (while digests exist for
 * this viewer), updates to installed items (when the host offers them) and
 * artifacts shared with the viewer (once its read says the setting exists,
 * or the read failed). Until every read has answered, one skeleton of the
 * rows known to show (as the route skeleton draws them), so the rows arrive
 * together; nothing while no row is known, and nothing once none shows.
 */
function EmailNotificationsSection(): JSX.Element | null {
  const digest = useDigestPreferences(ACCOUNT_DIGEST_OWNER);
  const installUpdates = useInstallUpdateEmailPreference();
  const artifactShare = useArtifactShareEmailPreference();
  const known = useKnownEmailRows();
  // With the flag off the digest read answers 404 and its rows never show.
  const digestShown = digest.available && !digest.loading;
  const loading =
    (digest.available && digest.loading) ||
    (installUpdates.offered && installUpdates.state.kind === 'loading') ||
    artifactShare.loading;
  if (loading) {
    // A row shows here once its read has said so, or when a signal known
    // before the read says it will.
    const digestRows = digestShown || (digest.available && known.digest);
    if (!digestRows && !installUpdates.offered && !artifactShare.shown) {
      return null;
    }
    return (
      <EmailNotificationsSectionFrame>
        <DelayedLoadingPlaceholder>
          <EmailRowsSkeleton
            digest={digestRows}
            installUpdates={installUpdates.offered}
            artifactShare={artifactShare.shown}
          />
        </DelayedLoadingPlaceholder>
      </EmailNotificationsSectionFrame>
    );
  }
  if (!digestShown && !installUpdates.offered && !artifactShare.shown) {
    return null;
  }
  return (
    <EmailNotificationsSectionFrame>
      <SettingsRowsGroup>
        {digestShown ? <WorkDigestRows digest={digest} /> : null}
        <InstallUpdateEmailsPreferenceRow preference={installUpdates} />
        <ArtifactShareEmailsRow preference={artifactShare} />
      </SettingsRowsGroup>
    </EmailNotificationsSectionFrame>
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
