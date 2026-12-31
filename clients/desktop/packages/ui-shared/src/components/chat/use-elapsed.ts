import { useEffect, useState } from 'react';

const SECOND_MS = 1_000;

/**
 * A call's elapsed time: `m:ss`, then `h:mm:ss` past an hour. Negative
 * time (a clock that moved back) reads as zero.
 */
export function formatVoiceModeElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / SECOND_MS));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

/**
 * The time since `startedAt` (epoch ms), formatted by
 * {@link formatVoiceModeElapsed}, or null while it is null. A 1s interval
 * runs only while it is set, and each tick recomputes from `Date.now()`, so
 * the timer never drifts.
 */
export function useElapsed(startedAt: number | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), SECOND_MS);
    return (): void => window.clearInterval(id);
  }, [startedAt]);
  return startedAt === null ? null : formatVoiceModeElapsed(now - startedAt);
}
