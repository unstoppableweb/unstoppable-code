import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { LinuxPackageStatus } from '@canopy/desktop-shared/types';

const REFRESH_INTERVAL_MS = 60_000;

/** Presentation only: after pacman is confirmed, losing observation does not hide the block. */
export function useLinuxPackageStatus(): LinuxPackageStatus | null {
  const [status, setStatus] = useState<LinuxPackageStatus | null>(null);
  useEffect(() => {
    if (window.localPlatform !== 'linux') return;

    const api = window.api.update;
    let disposed = false;
    let requestNumber = 0;
    let latestApplied = 0;
    const refresh = async (): Promise<void> => {
      const request = ++requestNumber;
      try {
        const result = await api.getLinuxPackageStatus();
        if (disposed || request < latestApplied) return;
        latestApplied = request;
        // Refresh the clock even when the response repeats the same status.
        setStatus((previous) => {
          const next = result.state === 'pacman' ? result.status : previous;
          return next && { ...next };
        });
      } catch (error: unknown) {
        if (disposed || request < latestApplied) return;
        reportClientAppError(error);
        // Keep the observation, but redraw its age even when this read failed.
        setStatus((previous) => previous && { ...previous });
      }
    };
    const read = (): void => {
      void refresh();
    };
    const unsubscribe = api.onUpdateEvent(read);
    const interval = window.setInterval(read, REFRESH_INTERVAL_MS);
    read();
    return (): void => {
      disposed = true;
      window.clearInterval(interval);
      unsubscribe();
    };
  }, []);
  return status;
}
