'use client';

import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import {
  OrchestratorName,
  useOrchestratorName,
  useOrchestratorNameMask,
} from '@canopy/ui-app/orchestrator/OrchestratorName';
import type { JSX } from 'react';
import { MobileTopBarButton } from '@canopy/ui-shared/components';
import { AppAdvisorIcon, CloseIcon } from '@canopy/ui-shared/icons/AppIcons';

interface RemoteControlAppAdvisorConnectPromptProps {
  paired: boolean;
  onClose: () => void;
}

export function RemoteControlAppAdvisorConnectPrompt({
  paired,
  onClose,
}: RemoteControlAppAdvisorConnectPromptProps): JSX.Element {
  const orchestratorName = useOrchestratorName();
  const orchestratorNameMask = useOrchestratorNameMask();
  return (
    <Surface
      as="section"
      variant="tinted-panel"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="remote-control-app-advisor-overlay"
    >
      <Surface
        variant="section"
        boundary="bottom"
        extent="portal-touch-toolbar"
        padding="toolbar-compact"
        direction="row"
        gap="inline"
        className="shrink-0 items-center"
      >
        <AppAdvisorIcon size="sm" className="fg-secondary" />
        <span className="flex-1 text-s font-medium">
          <OrchestratorName />
        </span>
        <span className={`contents ${orchestratorNameMask}`}>
          <MobileTopBarButton
            onClick={onClose}
            aria-label={`Close ${orchestratorName}`}
            data-testid="remote-control-app-advisor-close"
          >
            <CloseIcon size={16} />
          </MobileTopBarButton>
        </span>
      </Surface>
      <div
        className="flex flex-col items-center gap-6 overflow-auto px-4 py-10"
        data-testid="remote-control-app-advisor-connect"
      >
        <p className="max-w-md text-center text-s fg-secondary">
          {paired ? (
            <>
              Update the desktop app to use <OrchestratorName /> here.
            </>
          ) : (
            <>
              <OrchestratorName /> runs on your desktop. Connect it from{' '}
              {REMOTE_CONTROL_LABEL} in the sidebar to get started.
            </>
          )}
        </p>
      </div>
    </Surface>
  );
}
