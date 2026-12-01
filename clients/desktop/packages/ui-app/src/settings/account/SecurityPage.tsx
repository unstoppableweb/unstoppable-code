'use client';

import type { JSX } from 'react';
import type { SettingsPageProps } from '../pages/page-props';
import { AccountSettingsSections } from './account-settings-sections';
import { useAccountIdentityData } from './account-page-data';

/**
 * `/account/security`: the same Account page, opened at its Sign-in section.
 * Security merged into Account; this route stays for links, the agent
 * action's `security` destination and provider sign-in callbacks. Its own
 * data drives Sign-in; the Profile section reads the Account route's.
 */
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
