'use client';

import type { JSX } from 'react';
import type { SettingsPageProps } from '../pages/page-props';
import { AccountSettingsSections } from './account-settings-sections';
import { useAccountSignInData } from './account-page-data';

export function AccountPage({
  page,
}: SettingsPageProps<'account.account'>): JSX.Element {
  const signIn = useAccountSignInData(null);
  return (
    <AccountSettingsSections
      identity={{ status: 'ready', data: page.data }}
      signIn={signIn}
    />
  );
}
