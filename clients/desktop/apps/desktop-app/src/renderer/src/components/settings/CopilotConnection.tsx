import type { JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  CopilotConnectionRow,
  type CopilotRowActivity,
} from '@canopy/ui-app/harness-setup';
import type { HarnessCopilotStatus } from '@canopy/protocol/remote-control/harness-setup';
import { useNavigationStore } from '@/stores/navigationStore';
import { DesktopHarnessSetupHost } from './DesktopHarnessSetupHost';
import { LabsBadge } from '@canopy/ui-shared/components';

interface CopilotConnectionProps {
  readonly preview?: boolean;
  readonly hostStatus?: HarnessCopilotStatus;
  readonly onActivity?: (activity: CopilotRowActivity) => void;
}

export function CopilotConnection({
  preview = false,
  hostStatus,
  onActivity,
}: CopilotConnectionProps = {}): JSX.Element | null {
  const client = useOptionalCanopyClient()?.harnessSetup?.copilot;
  const startConnect = useNavigationStore(
    (state) => state.settingsConnectCopilot,
  );
  const consumeConnect = useNavigationStore(
    (state) => state.consumeSettingsConnectCopilot,
  );
  if (!client) return null;
  return (
    <DesktopHarnessSetupHost>
      <CopilotConnectionRow
        client={client}
        startConnect={startConnect}
        onConnectStarted={consumeConnect}
        {...(onActivity ? { onActivity } : {})}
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
