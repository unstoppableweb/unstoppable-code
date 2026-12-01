import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { TelemetrySyncStatus } from '@canopy/desktop-shared/types';

/**
 * Subscribe to the main-process `TelemetrySyncService` status bridge.
 *
 * Returns the latest {@link TelemetrySyncStatus} snapshot (null until the first
 * load resolves). The status event only fires on state changes, so a lightweight
 * ~30s ticker is also run to keep any rendered relative-time label
 * (e.g. "Synced 5m ago") fresh between events.
 */
export function useTelemetrySyncStatus(): TelemetrySyncStatus | null {
  const [status, setStatus] = useState<TelemetrySyncStatus | null>(null);
  // Bumped on an interval so consumers re-render and refresh relative-time
  // labels even when no new status event has arrived.
  const [, setTick] = useState(0);

  useEffect(() => {
    let active = true;
    // Whether this run of the effect has heard a status event. Scoped to the
    // run, not to the state: a kept Settings page is hidden with `<Activity>`,
    // which ends the subscription and keeps the state, so the status held
    // from before the hide may have missed any number of events.
    let heardEvent = false;

    void window.api.telemetrySync
      .getStatus()
      .then((snapshot) => {
        // The snapshot resolves asynchronously while `onStatusEvent` is
        // registered synchronously below. An event of this run that arrived
        // first is newer and must not be clobbered by it. Otherwise the
        // snapshot replaces whatever an earlier run left behind.
        if (active && !heardEvent) {
          setStatus(snapshot);
        }
      })
      // The status keeps what it has; the next status event corrects it.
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
