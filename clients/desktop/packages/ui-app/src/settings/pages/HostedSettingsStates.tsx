'use client';

import type { JSX, ReactNode } from 'react';
import type { SettingsErrorCode } from '@canopy/protocol/settings';
import { Button } from '@canopy/ui-shared/primitives/Button';
import {
  EmptyState,
  ErrorBanner,
} from '@canopy/ui-shared/primitives/StatusBlocks';
import {
  BuildingIcon,
  CautionIcon,
  PersonIcon,
  ProcessIcon,
  TimeFliesIcon,
  type AppIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { TRY_AGAIN_LABEL } from '@canopy/ui-shared/primitives/useRetry';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';

export const HOSTED_SETTINGS_COPY = {
  signedOut: 'Log in to manage your account and organizations.',
  expired: 'Your session ended. Log in again to continue.',
  offline: "Couldn't load these settings. Check your connection.",
  accessLost: 'You no longer have access to this organization.',
  unavailable: "These settings aren't available for your account.",
  unsupported: 'These settings need a newer server.',
  uncertain: "Couldn't confirm the change. Check again before trying again.",
  signIn: 'Log in',
  retry: 'Try again',
  organizations: 'Organizations',
  openOnWeb: 'Open on web',
} as const;

function StateFrame({
  testId,
  art,
  message,
  children,
}: {
  testId: string;
  art: AppIcon;
  message: string;
  children?: ReactNode;
}): JSX.Element {
  return (
    <SettingsPageColumn>
      <div data-testid={testId} role="status">
        <EmptyState
          art={art}
          title={message}
          titleWeight="normal"
          action={children}
        />
      </div>
    </SettingsPageColumn>
  );
}

export interface HostedSettingsErrorStateProps {
  readonly code: SettingsErrorCode | 'signed_out';
  readonly scope?: 'account' | 'organization';
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
  readonly onSignIn?: () => void;
  readonly signedOutMessage?: string;
  readonly onOpenOrganizations?: () => void;
  readonly onOpenOnWeb?: () => void;
}

export function HostedSettingsErrorState({
  code,
  scope = 'organization',
  onRetry,
  retrying = false,
  onSignIn,
  signedOutMessage,
  onOpenOrganizations,
  onOpenOnWeb,
}: HostedSettingsErrorStateProps): JSX.Element {
  switch (code) {
    case 'signed_out':
    case 'unauthenticated':
      return (
        <StateFrame
          testId="hosted-settings-signed-out"
          art={PersonIcon}
          message={signedOutMessage ?? HOSTED_SETTINGS_COPY.signedOut}
        >
          {onSignIn ? (
            <Button variant="secondary" size="compact" onClick={onSignIn}>
              {HOSTED_SETTINGS_COPY.signIn}
            </Button>
          ) : null}
        </StateFrame>
      );
    case 'expired':
      return (
        <StateFrame
          testId="hosted-settings-expired"
          art={TimeFliesIcon}
          message={HOSTED_SETTINGS_COPY.expired}
        >
          {onSignIn ? (
            <Button variant="secondary" size="compact" onClick={onSignIn}>
              {HOSTED_SETTINGS_COPY.signIn}
            </Button>
          ) : null}
        </StateFrame>
      );
    case 'forbidden':
    case 'not_found':
      if (scope === 'account')
        return (
          <StateFrame
            testId="hosted-settings-unavailable"
            art={CautionIcon}
            message={HOSTED_SETTINGS_COPY.unavailable}
          >
            {onRetry ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={retrying}
                onClick={onRetry}
              >
                {HOSTED_SETTINGS_COPY.retry}
              </Button>
            ) : null}
          </StateFrame>
        );
      return (
        <StateFrame
          testId="hosted-settings-access-lost"
          art={BuildingIcon}
          message={HOSTED_SETTINGS_COPY.accessLost}
        >
          {onOpenOrganizations ? (
            <Button
              variant="secondary"
              size="compact"
              onClick={onOpenOrganizations}
            >
              {HOSTED_SETTINGS_COPY.organizations}
            </Button>
          ) : null}
        </StateFrame>
      );
    case 'unsupported_server':
      return (
        <StateFrame
          testId="hosted-settings-unsupported"
          art={ProcessIcon}
          message={HOSTED_SETTINGS_COPY.unsupported}
        >
          {onOpenOnWeb ? (
            <Button variant="secondary" size="compact" onClick={onOpenOnWeb}>
              {HOSTED_SETTINGS_COPY.openOnWeb}
            </Button>
          ) : null}
        </StateFrame>
      );
    case 'uncertain':
      return (
        <StateFrame
          testId="hosted-settings-uncertain"
          art={CautionIcon}
          message={HOSTED_SETTINGS_COPY.uncertain}
        >
          {onRetry ? (
            <Button variant="secondary" size="compact" onClick={onRetry}>
              {HOSTED_SETTINGS_COPY.retry}
            </Button>
          ) : null}
        </StateFrame>
      );
    case 'offline':
    case 'invalid_response':
    case 'failed':
      return (
        <SettingsPageColumn>
          <div data-testid="hosted-settings-failed">
            <ErrorBanner
              errorSource="hosted-settings-load"
              displayErrorCode={
                code === 'offline' ? 'external.offline' : undefined
              }
              className=""
              error={HOSTED_SETTINGS_COPY.offline}
              onRetry={onRetry}
              retryLabel={TRY_AGAIN_LABEL}
              retrying={retrying}
            />
          </div>
        </SettingsPageColumn>
      );
  }
}
