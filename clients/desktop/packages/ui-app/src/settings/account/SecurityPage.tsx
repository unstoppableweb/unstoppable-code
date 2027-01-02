'use client';

import type { JSX } from 'react';
import type { SettingsPageProps } from '../pages/page-props';
import { AccountSettingsSections } from './account-settings-sections';
import { useAccountIdentityData } from './account-page-data';

export function SecurityPage({
  page,
}: SettingsPageProps<'account.security'>): JSX.Element {
  const identity = useAccountIdentityData(null);
  return (
    <AccountSettingsSections
      identity={identity}
      signIn={{ status: 'ready', data: page.data }}
      focus="sign-in"
    />
  );
}
