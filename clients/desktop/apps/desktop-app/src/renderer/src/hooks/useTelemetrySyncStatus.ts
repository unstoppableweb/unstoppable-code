import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { TelemetrySyncStatus } from '@canopy/desktop-shared/types';

export function useTelemetrySyncStatus(): TelemetrySyncStatus | null {
  const [status, setStatus] = useState<TelemetrySyncStatus | null>(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    let active = true;
    let heardEvent = false;

    void window.api.telemetrySync
      .getStatus()
      .then((snapshot) => {
        if (active && !heardEvent) {
          setStatus(snapshot);
        }
      })
      .catch(reportClientAppError);

    const unsubscribe = window.api.telemetrySync.onStatusEvent((next) => {
      heardEvent = true;
      setStatus(next);
    });

    const interval = window.setInterval(() => {
      setTick((prev) => prev + 1);
    }, 30_000);

    return (): void => {
      active = false;
      unsubscribe();
      window.clearInterval(interval);
    };
  }, []);

  return status;
}
