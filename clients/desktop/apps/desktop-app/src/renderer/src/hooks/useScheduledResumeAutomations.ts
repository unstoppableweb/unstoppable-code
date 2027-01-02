import { useEffect } from 'react';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { useAutomationsStore } from '@/stores/automationsStore';

const NO_ACTIVITIES: readonly ScheduledActivity[] = [];

export interface ScheduledResumeAutomations {
  readonly activities: readonly ScheduledActivity[];
  readonly settled: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly retry: () => void;
}

let bridgeConsumers = 0;
let releaseBridge: (() => void) | null = null;

export function acquireAutomationsBridge(): () => void {
  bridgeConsumers += 1;
  if (bridgeConsumers === 1) {
    releaseBridge = useAutomationsStore.getState().subscribeBridge();
  }
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    bridgeConsumers -= 1;
    if (bridgeConsumers === 0) {
      const release = releaseBridge;
      releaseBridge = null;
      release?.();
    }
  };
}

function retryScheduledResumeAutomations(): void {
  const store = useAutomationsStore.getState();
  if ((!store.hydrated || store.error !== null) && !store.loading) {
    void store.hydrate();
  }
}

export function useScheduledResumeAutomations(
  active: boolean,
): ScheduledResumeAutomations {
  const activities = useAutomationsStore((s) =>
    active ? s.activities : NO_ACTIVITIES,
  );
  const settled = useAutomationsStore(
    (s) => active && s.hydrated && s.error === null,
  );
  const loading = useAutomationsStore((s) => active && s.loading);
  const error = useAutomationsStore((s) => (active ? s.error : null));

  useEffect(() => {
    if (!active) return;
    const release = acquireAutomationsBridge();
    retryScheduledResumeAutomations();
    return release;
  }, [active]);

  return {
    activities,
    settled,
    loading,
    error,
    retry: retryScheduledResumeAutomations,
  };
}
