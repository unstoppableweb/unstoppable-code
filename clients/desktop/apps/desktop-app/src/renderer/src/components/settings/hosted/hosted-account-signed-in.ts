import { useContext } from 'react';
import { DesktopSettingsHostContext } from './desktop-settings-host-context';
import { useHostedSettingsClient } from './hosted-settings-availability';

/**
 * Whether this window shows a signed-in account's hosted settings: the rows
 * of the account pages that read the account, and the sections of local pages
 * that do (Models › Model routing). False signed out, as a guest, while the
 * account is still being read and in a window with no hosted settings: the
 * account pages then show only this computer's rows.
 */
export function useHostedAccountSignedIn(): boolean {
  const hostedClient = useHostedSettingsClient();
  // Read without the throwing hook: a window with no hosted settings has no
  // provider.
  const account = useContext(DesktopSettingsHostContext)?.account;
  return hostedClient !== null && account?.status === 'signed_in';
}
