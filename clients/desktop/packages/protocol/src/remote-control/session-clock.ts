import type { SessionClockReading } from './session';

export interface SessionClockBase extends SessionClockReading {
  at: number;
  wall: number;
}

export const CLOCK_BASE_DRIFT_MS = 2_000;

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
