'use client';

/**
 * Shared cadence for the signed-in chrome's background polls.
 *
 * `SidebarDataProvider` is mounted on EVERY protected route, not just `/chat`
 * and `/portal/plugins/*`, and it runs three polls (the paired-desktop session,
 * the desktop overview state, the cloud workspace/model reads). That made the
 * two properties below load-bearing rather than nice-to-have:
 *
 * SETTLE-CHAINED, never wall-clock. The next request is scheduled only once the
 * current one settles, so a slow endpoint holds exactly one pending request
 * instead of stacking one per tick, and two responses can never resolve out of
 * order.
 *
 * PAUSED WHILE THE TAB IS HIDDEN. Without this a backgrounded tab keeps polling
 * for as long as it stays open, refreshing a rail nobody can see. While hidden
 * the chain stops entirely — no request AND no timer — and `visibilitychange`
 * restarts it. Coming back to the foreground refreshes IMMEDIATELY rather than
 * waiting out the remainder of a tick, so the first thing the returning user
 * sees is current rather than however stale the tab went.
 *
 * The FIRST request is deliberately unconditional, even when the document is
 * already hidden: a tab opened in the background still needs its one bootstrap,
 * or a `loading` flag waiting on it never clears.
 */

export interface VisibilityAwarePoll {
  /** Issue the first request now and keep the chain running. */
  start: () => void;
  /** Tear down the pending timer and the visibility listener. */
  stop: () => void;
}

/**
 * @param runOnce Issues one request and resolves once its outcome has been
 *   committed. It must not reject — settle-chaining treats both outcomes
 *   identically — but a rejection is tolerated and simply schedules the next
 *   tick.
 * @param intervalMs Delay between one request SETTLING and the next starting.
 */
export function createVisibilityAwarePoll(
  runOnce: () => Promise<void>,
  intervalMs: number,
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
    timer = window.setTimeout(tick, intervalMs);
  };

  const settled = (): void => {
    inFlight = false;
    if (stopped) return;
    // Re-checked, because the tab can go hidden WHILE a request is in flight.
    // Scheduling anyway would leave a live timer in a backgrounded tab, and
    // worse: `handleVisibilityChange` bails on `timer !== null`, so the
    // return-to-foreground refresh would wait out a full interval instead of
    // catching up immediately. Returning here leaves nothing pending, which is
    // exactly the state that handler resumes from.
    if (document.visibilityState === 'hidden') return;
    scheduleNext();
  };

  const runNow = (): void => {
    // `inFlight` is what makes the visibility handler safe to call at any
    // moment: without it, becoming visible mid-request would issue a second
    // one alongside the first.
    if (stopped || inFlight) return;
    inFlight = true;
    void runOnce().then(settled, settled);
  };

  function tick(): void {
    // Cleared BEFORE the hidden check: the handler below resumes only when
    // nothing is pending, so a fired-but-stale timer id would wedge the chain
    // off for the rest of the tab's life.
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
