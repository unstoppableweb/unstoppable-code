import { useEffect, useState, type JSX } from 'react';
import { SidebarRailSkeleton } from '@canopy/ui-app';
import { DelayedLoadingPlaceholder } from '@canopy/ui-shared/components';
import { LOADING_PLACEHOLDER_DELAY_MS } from '@canopy/ui-shared/lib';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

let railWaitStartedAt: number | null = null;
let mountedPlaceholders = 0;

function remainingDelayMs(): number {
  const now = performance.now();
  railWaitStartedAt ??= now;
  return Math.max(0, LOADING_PLACEHOLDER_DELAY_MS - (now - railWaitStartedAt));
}

export function DesktopRailPlaceholder(): JSX.Element {
  const earlyAccess = useLabsExperimentEnabled('sidebar');
  const [delayMs] = useState(remainingDelayMs);
  useEffect(() => {
    mountedPlaceholders += 1;
    return (): void => {
      mountedPlaceholders -= 1;
      requestAnimationFrame(() => {
        if (mountedPlaceholders === 0) railWaitStartedAt = null;
      });
    };
  }, []);
  return (
    <div className="group/section min-h-px" data-testid="sidebar-section-code">
      <DelayedLoadingPlaceholder
        delayMs={delayMs}
        slowNote="Still loading projects…"
      >
        <SidebarRailSkeleton
          testId="sidebar-section-code-loading"
          rowStatusPlacement={earlyAccess ? 'leading' : 'trailing'}
        />
      </DelayedLoadingPlaceholder>
    </div>
  );
}
