'use client';

export interface VisibilityAwarePoll {
  start: () => void;
  stop: () => void;
}

export function createVisibilityAwarePoll(
  runOnce: () => Promise<void>,
  interval: number | (() => number),
): VisibilityAwarePoll {
  let timer: number | null = null;
  let inFlight = false;
  let stopped = false;

  const clearPending = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleNext = (): void => {
    clearPending();
    timer = window.setTimeout(
      tick,
      typeof interval === 'function' ? interval() : interval,
    );
  };

  const settled = (): void => {
    inFlight = false;
    if (stopped) return;
    if (document.visibilityState === 'hidden') return;
    scheduleNext();
  };

  const runNow = (): void => {
    if (stopped || inFlight) return;
    inFlight = true;
    void runOnce().then(settled, settled);
  };

  function tick(): void {
    timer = null;
    if (stopped) return;
    if (document.visibilityState === 'hidden') return;
    runNow();
  }

  const handleVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      clearPending();
      return;
    }
    if (timer === null) runNow();
  };

  return {
    start(): void {
      document.addEventListener('visibilitychange', handleVisibilityChange);
      runNow();
    },
    stop(): void {
      stopped = true;
      clearPending();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    },
  };
}
