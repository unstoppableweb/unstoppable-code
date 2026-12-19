import { useEffect, useState, type JSX } from 'react';
import { SidebarRailSkeleton } from '@canopy/ui-app';
import { DelayedLoadingPlaceholder } from '@canopy/ui-shared/components';
import { LOADING_PLACEHOLDER_DELAY_MS } from '@canopy/ui-shared/lib';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

/**
 * When the rail first started waiting, shared by every placeholder that
 * stands in for it: the lazy host's code loading, then the host waiting for
 * its first snapshot. One clock means the skeleton shows once, after one
 * delay, and never blinks off when the second placeholder takes over.
 */
let railWaitStartedAt: number | null = null;
let mountedPlaceholders = 0;

function remainingDelayMs(): number {
  const now = performance.now();
  railWaitStartedAt ??= now;
  return Math.max(0, LOADING_PLACEHOLDER_DELAY_MS - (now - railWaitStartedAt));
}

/**
 * The desktop rail before it can list anything: the Chats and Projects
 * skeleton, shown after the shared delay and holding its space until then.
 */
export function DesktopRailPlaceholder(): JSX.Element {
  const earlyAccess = useLabsExperimentEnabled('sidebar');
  // Latched at mount, as the placeholder's own delay is.
  const [delayMs] = useState(remainingDelayMs);
  useEffect(() => {
    mountedPlaceholders += 1;
    return (): void => {
      mountedPlaceholders -= 1;
      // The rail listed something: a later wait starts its own clock. The
      // frame lets the next placeholder of the same wait mount first.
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
