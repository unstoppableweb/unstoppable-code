import type { JSX } from 'react';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { useHostedSettingsAccount } from './desktop-settings-host-context';
import {
  clearHostedSettingsFailure,
  useHostedSettingsHostFailure,
} from './hosted-settings-host-failure';
import type { HostedSettingsLocation } from './hosted-settings-location';

export function HostedSettingsHostFailureNotice({
  location,
}: {
  readonly location: HostedSettingsLocation;
}): JSX.Element | null {
  const account = useHostedSettingsAccount();
  const failure = useHostedSettingsHostFailure(location, account);
  return (
    <DesktopErrorBanner
      errorSource="hosted-settings-host-failure"
      className=""
      error={failure?.error}
      {...(failure?.details === undefined ? {} : { details: failure.details })}
      testId="hosted-settings-host-failure"
      onDismiss={(): void => clearHostedSettingsFailure()}
    />
  );
}
