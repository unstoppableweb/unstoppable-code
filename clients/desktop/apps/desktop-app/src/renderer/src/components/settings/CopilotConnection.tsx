import type { JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import { CopilotConnectionRow } from '@canopy/ui-app/harness-setup';
import type { HarnessCopilotStatus } from '@canopy/protocol/remote-control/harness-setup';
import { DesktopHarnessSetupHost } from './DesktopHarnessSetupHost';
import { LabsBadge } from '@canopy/ui-shared/components';

interface CopilotConnectionProps {
  /** Copilot is still a Labs feature: its name takes the Labs badge. */
  readonly preview?: boolean;
  /**
   * The status the Providers page read to place this row. The row starts on
   * it, so it never opens empty and then fills in (Daniil, 2026-11-26).
   */
  readonly hostStatus?: HarnessCopilotStatus;
}

/**
 * The shared GitHub Copilot row (`@canopy/ui-app/harness-setup`), one
 * provider row inside the caller's group on Settings, Providers; nothing
 * while Copilot is unsupported on this computer.
 */
export function CopilotConnection({
  preview = false,
  hostStatus,
}: CopilotConnectionProps = {}): JSX.Element | null {
  const client = useOptionalCanopyClient()?.harnessSetup?.copilot;
  if (!client) return null;
  return (
    <DesktopHarnessSetupHost>
      <CopilotConnectionRow
        client={client}
        {...(hostStatus ? { hostStatus } : {})}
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
