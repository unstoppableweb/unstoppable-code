'use client';

import { createContext, useEffect, useState } from 'react';

export const PlaceholderVisibilityContext = createContext(true);

export const LOADING_PLACEHOLDER_DELAY_MS = 200;

export function useDelayedFlag(value: boolean, delayMs: number): boolean {
  const [delayedValue, setDelayedValue] = useState(false);

  useEffect(() => {
    if (!value) {
      return undefined;
    }

    const timeout = setTimeout(() => setDelayedValue(true), delayMs);
    return (): void => {
      clearTimeout(timeout);
      setDelayedValue(false);
    };
  }, [delayMs, value]);

  return value && delayedValue;
}

export const SLOW_LOAD_NOTE_DELAY_MS = 8_000;

export type LoadingPhase = 'idle' | 'pending' | 'skeleton' | 'slow';

export interface LoadingPhaseOptions {
  readonly delayMs?: number;
  readonly slowAfterMs?: number;
}

export function useLoadingPhase(
  loading: boolean,
  {
    delayMs = LOADING_PLACEHOLDER_DELAY_MS,
    slowAfterMs = SLOW_LOAD_NOTE_DELAY_MS,
  }: LoadingPhaseOptions = {},
): LoadingPhase {
  const skeleton = useDelayedFlag(loading, delayMs);
  const slow = useDelayedFlag(loading, slowAfterMs);
  if (!loading) return 'idle';
  if (slow) return 'slow';
  return skeleton ? 'skeleton' : 'pending';
}
