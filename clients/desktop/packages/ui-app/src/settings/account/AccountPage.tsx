'use client';

import type { JSX } from 'react';
import type { SettingsPageProps } from '../pages/page-props';
import { AccountSettingsSections } from './account-settings-sections';
import { useAccountSignInData } from './account-page-data';

/**
 * `/account`: the Account page. Its Profile section comes from this route's
 * data (the session identity); its Sign-in section reads the Security
 * route's data, since the two used to be separate pages.
 */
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
