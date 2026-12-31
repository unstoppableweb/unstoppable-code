'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isPromiseLike } from '../lib/promise-like';

export const TRY_AGAIN_LABEL = 'Try again';

export const TRYING_AGAIN_LABEL = 'Trying again…';

export interface RetryState {
  readonly retrying: boolean;
  readonly retry: () => void;
}

export function useRetry(run: () => unknown): RetryState {
  const [retrying, setRetrying] = useState(false);
  const latest = useRef(0);
  const runRef = useRef(run);
  useEffect(() => {
    runRef.current = run;
  });

  const retry = useCallback((): void => {
    const id = ++latest.current;
    let result: unknown;
    try {
      result = runRef.current();
    } catch {
      setRetrying(false);
      return;
    }
    if (!isPromiseLike(result)) {
      setRetrying(false);
      return;
    }
    setRetrying(true);
    const settle = (): void => {
      if (latest.current === id) setRetrying(false);
    };
    Promise.resolve(result).then(settle, settle);
  }, []);

  return { retrying, retry };
}
