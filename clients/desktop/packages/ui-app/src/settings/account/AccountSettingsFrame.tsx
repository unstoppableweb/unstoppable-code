'use client';

import type { JSX, ReactNode } from 'react';
import { SettingsPageColumn } from '@canopy/ui-shared/components/settings/SettingsPageColumn';
import { SettingsPageNotice } from '../layout/settings-page-notice';
import { AccountPageHeader } from './account-page-header';

export function AccountSettingsFrame({
  children,
  before,
  after,
  titleHidden = false,
}: {
  children: ReactNode;
  before?: ReactNode;
  after?: ReactNode;
  titleHidden?: boolean;
}): JSX.Element {
  return (
    <SettingsPageColumn as="main">
      {before}
      <AccountPageHeader titleHidden={titleHidden} />
      <div
        className="flex w-full flex-1 flex-col gap-10"
        data-testid="account-settings-body"
      >
        <SettingsPageNotice />
        {children}
        {after}
      </div>
    </SettingsPageColumn>
  );
}
