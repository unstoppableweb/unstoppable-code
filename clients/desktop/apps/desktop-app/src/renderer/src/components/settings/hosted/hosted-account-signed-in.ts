import { useContext } from 'react';
import { DesktopSettingsHostContext } from './desktop-settings-host-context';
import { useHostedSettingsClient } from './hosted-settings-availability';

export function useHostedAccountSignedIn(): boolean {
  const hostedClient = useHostedSettingsClient();
  const account = useContext(DesktopSettingsHostContext)?.account;
  return hostedClient !== null && account?.status === 'signed_in';
}
