import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { RunningGlyph, Tooltip } from '@canopy/ui-shared/components';
import { OPERATIONAL_STATUS_COLORS } from '@canopy/ui-shared/lib/operational-status-colors';
import { AppAdvisorIcon } from '@canopy/ui-shared/icons/AppIcons';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';

export function AppAdvisorMinimizedBubble({
  running,
}: {
  readonly running: boolean;
}): JSX.Element | null {
  const minimized = useAppAdvisorStore((s) => s.minimized && !s.open);
  const openDialog = useAppAdvisorStore((s) => s.openDialog);
  if (!minimized) return null;
  return (
    <div
      className="fixed bottom-4 right-4 z-drawer flex"
      data-canopy-browser-native-overlay="false"
    >
      <Tooltip label={`Open ${ORCHESTRATOR_LABEL}`} placement="left">
        <Button
          variant="secondary"
          size="lg"
          iconOnly
          aria-label={
            running
              ? `Open ${ORCHESTRATOR_LABEL}: thinking`
              : `Open ${ORCHESTRATOR_LABEL}`
          }
          data-testid="app-advisor-minimized-bubble"
          onClick={openDialog}
        >
          <span
            className={`flex ${
              running ? OPERATIONAL_STATUS_COLORS.active.foreground : ''
            }`}
          >
            <RunningGlyph running={running}>
              <OrchestratorGlyph
                size="sm"
                running={running}
                fallback={<AppAdvisorIcon size={20} aria-hidden="true" />}
              />
            </RunningGlyph>
          </span>
        </Button>
      </Tooltip>
    </div>
  );
}
