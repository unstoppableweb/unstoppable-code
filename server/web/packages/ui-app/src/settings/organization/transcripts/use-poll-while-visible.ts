'use client';

import { useEffect, useRef } from 'react';

/**
 * Calls `onTick` every `intervalMs` while `active` is true and the document
 * is visible. The first tick comes one interval after `active` turns true,
 * since the caller has just loaded. A hidden document skips ticks; becoming
 * visible again ticks once and restarts the interval. Registers nothing while
 * `active` is false.
 */
export function usePollWhileVisible(
  active: boolean,
  onTick: () => void,
  intervalMs: number,
): void {
  const onTickRef = useRef(onTick);
  onTickRef.current = onTick;

  useEffect(() => {
    if (!active) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const schedule = (): void => {
      if (disposed || document.hidden) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (disposed || document.hidden) return;
        onTickRef.current();
        schedule();
      }, intervalMs);
    };
    const visibilityChanged = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (!document.hidden && !disposed) {
        onTickRef.current();
        schedule();
      }
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    schedule();
    return (): void => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [active, intervalMs]);
}
