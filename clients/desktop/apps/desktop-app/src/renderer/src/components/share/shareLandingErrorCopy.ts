import type { DeepLinkResolveShareResponse } from '@canopy/desktop-shared/types';
import {
  shareLandingErrorCopy as sharedShareLandingErrorCopy,
  shareLandingRecoveryAction,
  shareLandingRecoveryActionLabel,
  shareUpdateRequiredCopy as sharedShareUpdateRequiredCopy,
  type ShareInstallEntity,
  type ShareLandingRecoveryAction,
} from '@canopy/ui-app/sharing/share-install-copy';
import { brandText } from '@/lib/brand';
import type { PublicShareLanding } from './usePublicShareLanding';

export type ShareLandingFailure = Extract<
  DeepLinkResolveShareResponse,
  { ok: false }
>['reason'];

export function shareLandingErrorCopy(
  reason: ShareLandingFailure,
  entity: ShareInstallEntity,
  organizationName?: string,
): string {
  return sharedShareLandingErrorCopy(
    reason,
    entity,
    {
      appName: brandText.appName,
      serverName: brandText.serverName,
    },
    organizationName,
  );
}

export function shareUpdateRequiredCopy(): string {
  return sharedShareUpdateRequiredCopy({
    appName: brandText.appName,
    serverName: brandText.serverName,
  });
}

function checkForAppUpdates(): void {
  void window.api.update.checkForUpdates().catch(() => {});
}

export interface ShareLandingRecovery {
  action: ShareLandingRecoveryAction;
  label: string;
  testId: string;
  onClick: () => void;
}

const RECOVERY_TEST_IDS: Readonly<Record<ShareLandingRecoveryAction, string>> =
  {
    'sign-in': 'deep-link-share-sign-in',
    'switch-account': 'deep-link-share-switch-account',
    retry: 'deep-link-share-retry',
    'check-for-updates': 'deep-link-share-update-app',
    'switch-organization': 'deep-link-share-switch-organization',
  };

export function shareLandingRecovery(
  reason: ShareLandingFailure,
  landing: Pick<
    PublicShareLanding,
    'retryResolve' | 'signIn' | 'switchAccount' | 'switchOrganization'
  >,
  options?: { onOpenAccountSurface?: () => void },
): ShareLandingRecovery | undefined {
  const action = shareLandingRecoveryAction(reason);
  if (action === null) return undefined;
  const onClick = ((): (() => void) => {
    switch (action) {
      case 'sign-in':
        return (): void => {
          options?.onOpenAccountSurface?.();
          landing.signIn();
        };
      case 'switch-account':
        return (): void => {
          options?.onOpenAccountSurface?.();
          landing.switchAccount();
        };
      case 'retry':
        return landing.retryResolve;
      case 'check-for-updates':
        return checkForAppUpdates;
      case 'switch-organization':
        return landing.switchOrganization;
    }
  })();
  return {
    action,
    label: shareLandingRecoveryActionLabel(action),
    testId: RECOVERY_TEST_IDS[action],
    onClick,
  };
}

export function shareUpdateRequiredRecovery(): ShareLandingRecovery {
  return {
    action: 'check-for-updates',
    label: shareLandingRecoveryActionLabel('check-for-updates'),
    testId: RECOVERY_TEST_IDS['check-for-updates'],
    onClick: checkForAppUpdates,
  };
}
