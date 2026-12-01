'use client';

import type { JSX, ReactNode } from 'react';
import {
  INSTALL_UPDATE_EMAILS_TITLE,
  InstallUpdateEmailsSetting,
} from '../InstallUpdateEmailsSetting';
import { SettingsCard } from '@canopy/ui-shared/components/settings/SettingsCard';

function renderCardFrame(content: ReactNode): ReactNode {
  return (
    <SettingsCard
      title={INSTALL_UPDATE_EMAILS_TITLE}
      testId="account-install-update-emails"
    >
      {content}
    </SettingsCard>
  );
}

function renderBoxRow(content: ReactNode): ReactNode {
  return content;
}

/**
 * The shared "Updates to installed items" row (CAN-2334) as one row of the
 * Notifications page's Email box, after the work digest. Nothing unless the
 * host reports `installUpdateEmails`.
 */
export function InstallUpdateEmailsRow(): JSX.Element {
  return <InstallUpdateEmailsSetting renderFrame={renderBoxRow} />;
}

/**
 * The same row in its own card, for the web re-export that still names it.
 * The Notifications page shows {@link InstallUpdateEmailsRow} instead.
 */
export function InstallUpdateEmailsSection(): JSX.Element {
  return <InstallUpdateEmailsSetting renderFrame={renderCardFrame} />;
}
