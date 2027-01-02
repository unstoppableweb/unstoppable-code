import { performance } from 'node:perf_hooks';

export function startArrivalPoller(
  capture,
  { intervalMs = 25, now = () => performance.now() } = {},
) {
  let seen = capture.snapshot().counts.received;
  const arrivals = [];
  const tick = () => {
    const received = capture.snapshot().counts.received;
    const at = now();
    while (seen < received) {
      seen += 1;
      arrivals.push({ index: arrivals.length + 1, atMs: at });
    }
  };
  const timer = setInterval(tick, intervalMs);
  return {
    arrivals: () => arrivals.map((entry) => ({ ...entry })),
    flush: tick,
    stop() {
      clearInterval(timer);
      tick();
    },
    resolutionMs: intervalMs,
  };
}
