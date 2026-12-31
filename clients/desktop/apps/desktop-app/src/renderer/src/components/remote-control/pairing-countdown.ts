import { useEffect, useState } from 'react';

export function expiresInLabel(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `Expires in ${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export const SAMPLE_REMAINING_MS = 10 * 60_000;

const TICK_MARGIN_MS = 5;

function msUntilNextSecond(remainingMs: number): number {
  return (remainingMs % 1000 || 1000) + TICK_MARGIN_MS;
}

export function useRemainingMs(expiresAt: string | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === null) return undefined;
    const end = Date.parse(expiresAt);
    if (Number.isNaN(end)) return undefined;
    let timer: number | undefined;
    const tick = (): void => {
      const current = Date.now();
      setNow(current);
      const remaining = end - current;
      if (remaining <= 0) return;
      timer = window.setTimeout(tick, msUntilNextSecond(remaining));
    };
    tick();
    return (): void => window.clearTimeout(timer);
  }, [expiresAt]);
  if (expiresAt === null) return null;
  const end = Date.parse(expiresAt);
  return Number.isNaN(end) ? null : end - now;
}
