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

export function NotificationsPage(): JSX.Element {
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

function EmailNotificationsSection(): JSX.Element | null {
  const digest = useDigestPreferences(ACCOUNT_DIGEST_OWNER);
  const installUpdates = useInstallUpdateEmailPreference();
  const artifactShare = useArtifactShareEmailPreference();
  const known = useKnownEmailRows();
  const digestShown = digest.available && !digest.loading;
  const loading =
    (digest.available && digest.loading) ||
    (installUpdates.offered && installUpdates.state.kind === 'loading') ||
    artifactShare.loading;
  if (loading) {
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
