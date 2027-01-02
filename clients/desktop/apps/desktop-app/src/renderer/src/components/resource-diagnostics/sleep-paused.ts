import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isWakeLockSupportedPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { WakeLockState } from '@canopy/desktop-shared/types';
import { pt } from '@/lib/platform-text';

export function useSleepPausedHolderCount(): number {
  const [state, setState] = useState<WakeLockState | null>(null);

  useEffect(() => {
    if (!isWakeLockSupportedPlatform(window.platform)) return;

    let mounted = true;
    let changed = false;
    const unsubscribe = window.api.onWakeLockStateChanged((next) => {
      changed = true;
      setState(next);
    });
    void window.api
      .getWakeLockState()
      .then((initial) => {
        if (mounted && !changed) setState(initial);
      })
      .catch(reportClientAppError);

    return (): void => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  return state?.active && state.enabled ? Math.max(0, state.holderCount) : 0;
}

export function sleepPausedHolders(count: number): string {
  return count === 1
    ? '1 active agent or workflow'
    : `${count} active agents or workflows`;
}

export function sleepPausedExplanation(count: number): string {
  const device = pt({ default: 'device', darwin: 'Mac', win32: 'PC' });
  return `Sleep paused: ${sleepPausedHolders(count)}. Your ${device} can still lock and turn off the display.`;
}
