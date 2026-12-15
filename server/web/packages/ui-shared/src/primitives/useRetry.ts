'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isPromiseLike } from '../lib/promise-like';

/** The one label of every retry control: a failed place, notice, or toast. */
export const TRY_AGAIN_LABEL = 'Try again';

/** A retry control's accessible busy label; the control shows only its spinner. */
export const TRYING_AGAIN_LABEL = 'Trying again…';

export interface RetryState {
  /** The latest retry this hook started has not settled yet. */
  readonly retrying: boolean;
  /**
   * Starts a retry. The capsule is disabled while one runs; a retry started
   * anyway (the host's own state moved on) takes over the spinner, and an
   * older run settling later no longer ends it.
   */
  readonly retry: () => void;
}

/**
 * Runs a failed load again and reports whether it is still running, so the
 * failed state can stay on screen with its Try again capsule spinning instead
 * of blanking to a loading state. The host keeps rendering its failure while
 * `retrying` is true and its own read is still loading, and replaces it once
 * that read settles: with the loaded content, or with the failure again.
 *
 * `run` owns its own failure: a rejection only ends the spinner, so the host's
 * error state is what reports it.
 */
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
    // Whether or not the host is on screen: one kept mounted and hidden (a
    // desktop Settings page) is shown again with this state, so a run that
    // settled meanwhile must not leave the capsule spinning.
    const settle = (): void => {
      if (latest.current === id) setRetrying(false);
    };
    Promise.resolve(result).then(settle, settle);
  }, []);

  return { retrying, retry };
}
