import { useCallback, useEffect, useRef } from 'react';

export interface LoginEnded {
  readonly start: () => void;
  readonly end: (reason: string) => void;
}

export function useLoginEnded({
  pending,
  reason,
  onLoginEnded,
}: {
  readonly pending: boolean;
  readonly reason: string | null | undefined;
  readonly onLoginEnded: ((reason: string) => void) | undefined;
}): LoginEnded {
  const phase = useRef<'idle' | 'started' | 'running'>('idle');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const start = useCallback((): void => {
    phase.current = 'started';
  }, []);
  const end = useCallback(
    (why: string): void => {
      phase.current = 'idle';
      if (mounted.current) onLoginEnded?.(why);
    },
    [onLoginEnded],
  );
  useEffect(() => {
    if (pending) {
      if (phase.current === 'started') phase.current = 'running';
    } else if (phase.current === 'running' && reason) end(reason);
  }, [end, pending, reason]);
  return { start, end };
}
