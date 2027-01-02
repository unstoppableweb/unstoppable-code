import type { JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { OpenCodeConnectionRow } from '@canopy/ui-app/harness-setup';
import type { HarnessOpenCodeStatus } from '@canopy/protocol/remote-control/harness-setup';
import { DesktopHarnessSetupHost } from './DesktopHarnessSetupHost';
import { LabsBadge } from '@canopy/ui-shared/components';

interface OpenCodeConnectionProps {
  readonly preview?: boolean;
  readonly hostStatus?: HarnessOpenCodeStatus;
}

export function OpenCodeConnection({
  preview = false,
  hostStatus,
}: OpenCodeConnectionProps = {}): JSX.Element | null {
  const client = useOptionalCanopyClient()?.harnessSetup?.opencode;
  if (!client) return null;
  return (
    <DesktopHarnessSetupHost>
      <OpenCodeConnectionRow
        client={client}
        {...(hostStatus ? { hostStatus } : {})}
        onSignInClosed={(): void => {
          void window.api.opencodeConnection
            ?.listModels()
            .catch((reason: unknown) => {
              reportClientAppError(reason);
            });
        }}
        {...(preview
          ? {
              titleBadge: (
                <LabsBadge data-testid="settings-provider-labs-badge" />
              ),
            }
          : {})}
      />
    </DesktopHarnessSetupHost>
  );
}
