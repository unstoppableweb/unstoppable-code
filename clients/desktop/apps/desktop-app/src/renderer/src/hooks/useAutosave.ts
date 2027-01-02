import { useCallback, useEffect, useRef, useState } from 'react';
import type { SettingsSaveState } from '@canopy/ui-shared/components';

export const AUTOSAVE_SAVED_HOLD_MS = 2400;

export const AUTOSAVE_DELAY_MS = 600;

export interface UseAutosaveOptions {
  readonly pending: string | null;
  readonly enabled?: boolean;
  readonly delayMs?: number;
  readonly save: () => Promise<void>;
}

export interface AutosaveResult {
  readonly state: SettingsSaveState;
  readonly error: string | null;
  readonly flush: () => Promise<boolean>;
}

export function useAutosave({
  pending,
  enabled = true,
  delayMs = AUTOSAVE_DELAY_MS,
  save,
}: UseAutosaveOptions): AutosaveResult {
  const [state, setState] = useState<SettingsSaveState>('idle');
  const [error, setError] = useState<string | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const timerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const rerunRef = useRef(false);
  const mountedRef = useRef(true);
  const writtenRef = useRef<string | null>(null);
  if (pending === null) writtenRef.current = null;

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
      }
    };
  }, []);

  const run = useCallback((): Promise<boolean> => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (inFlightRef.current) {
      rerunRef.current = true;
      return inFlightRef.current;
    }
    const writing = pendingRef.current;
    if (writing === null || writing === writtenRef.current) {
      return Promise.resolve(true);
    }
    if (!enabledRef.current) return Promise.resolve(false);
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    setState('saving');
    setError(null);
    const write = (async (): Promise<boolean> => {
      let failed = false;
      try {
        await saveRef.current();
      } catch (cause) {
        failed = true;
        if (mountedRef.current) {
          setState('error');
          setError(
            cause instanceof Error && cause.message
              ? cause.message
              : 'Couldn’t save this change.',
          );
        }
      } finally {
        inFlightRef.current = null;
      }
      if (!failed) writtenRef.current = writing;
      if (!mountedRef.current) return !failed;
      if (rerunRef.current) {
        rerunRef.current = false;
        if (pendingRef.current !== null && enabledRef.current) {
          return run();
        }
      }
      if (failed) return false;
      setState('saved');
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null;
        setState((current) => (current === 'saved' ? 'idle' : current));
      }, AUTOSAVE_SAVED_HOLD_MS);
      return true;
    })();
    inFlightRef.current = write;
    return write;
  }, []);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (pending === null || !enabled) return;
    if (inFlightRef.current) {
      rerunRef.current = true;
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void run();
    }, delayMs);
  }, [delayMs, enabled, pending, run]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current && !(await inFlightRef.current)) return false;
    return run();
  }, [run]);

  return { state, error, flush };
}

export function combineSaveStates(
  states: readonly SettingsSaveState[],
): SettingsSaveState {
  if (states.includes('saving')) return 'saving';
  if (states.includes('error')) return 'error';
  if (states.includes('saved')) return 'saved';
  return 'idle';
}
