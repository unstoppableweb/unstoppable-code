import type { SessionClockReading } from '@canopy/protocol/remote-control';

/**
 * The host's session clock as a controller tracks it (CAN-4182, CAN-8398 4a):
 * a reading, the clock's generation, and this device's monotonic and wall
 * clocks when it arrived, so an expiry needs no agreement between wall clocks.
 *
 * shortcut: the desktop window keeps its own copy of this math in
 * apps/desktop-app/src/main/remote-control/client/host-connection.ts:620-760;
 * move it onto these functions in the PR right after CAN-8398 4a.
 */
export interface SessionClockBase extends SessionClockReading {
  /** This device's monotonic clock when the reading arrived. */
  at: number;
  /** This device's wall clock then, to tell when its monotonic clock paused. */
  wall: number;
}

/** Wall and monotonic clocks apart by more than this since a base mean a sleep. */
export const CLOCK_BASE_DRIFT_MS = 2_000;

/**
 * An expiry `budgetMs` from now on the host's session clock: the reading plus
 * the time since. This device's monotonic clock pauses while it sleeps, so a
 * base the wall clock has moved away from is stale: undefined, and the
 * caller reads the clock again.
 */
export function expiryOnHostClock(
  base: SessionClockBase,
  budgetMs: number,
  now: { monotonic: number; wall: number },
): { generation: number; at: number } | undefined {
  const elapsed = now.monotonic - base.at;
  if (Math.abs(now.wall - base.wall - elapsed) > CLOCK_BASE_DRIFT_MS)
    return undefined;
  return { generation: base.generation, at: base.reading + elapsed + budgetMs };
}
