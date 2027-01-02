import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { RunningGlyph, Tooltip } from '@canopy/ui-shared/components';
import { OPERATIONAL_STATUS_COLORS } from '@canopy/ui-shared/lib/operational-status-colors';
import { AppAdvisorIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';

export function AppAdvisorMinimizedBubble({
  running,
}: {
  readonly running: boolean;
}): JSX.Element | null {
  const minimized = useAppAdvisorStore((s) => s.minimized && !s.open);
  const openDialog = useAppAdvisorStore((s) => s.openDialog);
  const openLabel = `Open ${useOrchestratorName()}`;
  if (!minimized) return null;
  return (
    <div
      className={`fixed bottom-4 right-4 z-drawer flex ${REPLAY_MASK_CLASS}`}
      data-canopy-browser-native-overlay="false"
    >
      <Tooltip
        label={<span className={REPLAY_MASK_CLASS}>{openLabel}</span>}
        placement="left"
      >
        <Button
          variant="secondary"
          size="lg"
          iconOnly
          aria-label={running ? `${openLabel}: thinking` : openLabel}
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
