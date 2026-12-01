import type { JSX } from 'react';
import { ProfileRoutingBacktestSection } from '@canopy/ui-app/settings/account/profile-routing-backtest-section';
import { SettingsSection } from '../SettingsLayout';
import { useHostedAccountSignedIn } from './hosted-account-signed-in';

/**
 * Settings › Models › Model routing: what automatic model routing would have
 * saved over the signed-in person's own chats. The estimate reads the
 * account, so the section shows only to someone signed in: signed out, as a
 * guest or while the account is still being read, there is no account to
 * estimate for, and asking the server would only fail ("Couldn't load
 * this."). It is not a sign-in prompt either; the Models page works without
 * an account.
 */
export function DesktopModelRoutingSection(): JSX.Element | null {
  const signedIn = useHostedAccountSignedIn();
  if (!signedIn) return null;
  return (
    <SettingsSection title="Model routing">
      <ProfileRoutingBacktestSection variant="inset" />
    </SettingsSection>
  );
}
