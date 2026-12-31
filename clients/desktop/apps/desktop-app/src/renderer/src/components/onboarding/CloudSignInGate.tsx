import { Surface } from '@canopy/ui-shared/components';
import type { JSX } from 'react';
import { usesNativeWindowFrame } from '@canopy/desktop-shared/platform-capabilities';
import { localPlatform } from '@/lib/local-platform';
import { BrandLogo } from '@/components/BrandLogo';
import { CloudAuthPanel } from '@/components/auth/CloudAuthPanel';
import type { CanopyCloudConnectSuccess } from '@/components/auth/useCanopyCloudAuth';
import {
  didGuestMergeFail,
  showGuestMergeFailureToast,
} from '@/components/auth/guestMergeFailure';
import { brandText } from '@/lib/brand';
import { Heading } from '@canopy/ui-shared/components';

export interface CloudSignInGateProps {
  onConnected: () => void;
}

export function CloudSignInGate({
  onConnected,
}: CloudSignInGateProps): JSX.Element {
  const handleConnectSuccess = (result: CanopyCloudConnectSuccess): void => {
    if (didGuestMergeFail(result)) showGuestMergeFailureToast();
    onConnected();
  };

  return (
    <Surface
      variant="startup-pane"
      extent="viewport"
      className="flex w-full flex-col items-center justify-center overflow-hidden"
      data-testid="cloud-sign-in-gate"
    >
      {!usesNativeWindowFrame(localPlatform()) && (
        <div className="electron-drag h-10 shrink-0 w-full" />
      )}
      <div className="flex flex-1 w-full items-center justify-center overflow-y-auto px-6 pb-10">
        <div className="w-full max-w-sm flex flex-col items-center gap-8">
          <div className="flex flex-col items-center gap-4 text-center">
            <BrandLogo size={72} className="select-none fg-accent" />
            <div className="flex flex-col items-center gap-2">
              <Heading level={1} variant="page">
                Welcome to {brandText.appName}
              </Heading>
              <p className="text-s fg-secondary">
                Connect your account to start building.
              </p>
            </div>
          </div>
          <Surface
            variant="base"
            corner="20"
            padding="roomy"
            className="w-full"
          >
            <CloudAuthPanel
              layout="splash"
              onConnectSuccess={handleConnectSuccess}
              onReadyToContinue={onConnected}
            />
          </Surface>
        </div>
      </div>
    </Surface>
  );
}
