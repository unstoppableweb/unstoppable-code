import { useEffect, useState } from 'react';
import type { TelemetrySyncPausedReason } from '@canopy/desktop-shared/types';

export function useTelemetrySyncPausedReason(): TelemetrySyncPausedReason | null {
  const [reason, setReason] = useState<TelemetrySyncPausedReason | null>(null);

  useEffect(() => {
    let active = true;
    let received = false;
    const unsubscribe = window.api.telemetrySync.onStatusEvent((status) => {
      received = true;
      setReason(status.pausedReason ?? null);
    });
    void window.api.telemetrySync
      .getStatus()
      .then((initial) => {
        if (active && !received) setReason(initial.pausedReason ?? null);
      })
      .catch(() => undefined);
    return (): void => {
      active = false;
      unsubscribe();
    };
  }, []);

  return reason;
}
