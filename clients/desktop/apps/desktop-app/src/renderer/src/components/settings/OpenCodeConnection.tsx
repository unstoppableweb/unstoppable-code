import type { JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { OpenCodeConnectionRow } from '@canopy/ui-app/harness-setup';
import type { HarnessOpenCodeStatus } from '@canopy/protocol/remote-control/harness-setup';
import { DesktopHarnessSetupHost } from './DesktopHarnessSetupHost';
import { LabsBadge } from '@canopy/ui-shared/components';

interface OpenCodeConnectionProps {
  /** OpenCode is still a Labs feature: its name takes the Labs badge. */
  readonly preview?: boolean;
  /**
   * The status the Providers page read to place this row. The row starts on
   * it, so it never opens empty and then fills in (Daniil, 2026-11-26).
   */
  readonly hostStatus?: HarnessOpenCodeStatus;
}

/**
 * The shared OpenCode row (`@canopy/ui-app/harness-setup`), one provider row
 * inside the caller's group on Settings, Providers. Closing its provider
 * sign-in reloads OpenCode's models on this computer.
 */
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
