'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useSettingsRouter } from '../host/settings-host';
import {
  findKnownSettingsError,
  isSettingsAccessLost,
  type KnownSettingsError,
  type SettingsFailure,
} from './settings-error-copy';
import { useSettingsErrorCopy } from './use-settings-error-copy';

export function useSettingsAccessLostRefresh(): (error: unknown) => boolean {
  const router = useSettingsRouter();
  const routerRef = useRef(router);
  const refreshedRef = useRef(false);
  useEffect(() => {
    routerRef.current = router;
  }, [router]);
  return useCallback((error: unknown): boolean => {
    if (!isSettingsAccessLost(error)) return false;
    if (!refreshedRef.current) {
      refreshedRef.current = true;
      routerRef.current.refresh();
    }
    return true;
  }, []);
}

export function useSettingsLoadFailure(
  scope: string,
): (error: unknown, known?: readonly KnownSettingsError[]) => SettingsFailure {
  const errorCopy = useSettingsErrorCopy(scope);
  const refreshOnAccessLost = useSettingsAccessLostRefresh();
  return useCallback(
    (
      error: unknown,
      known?: readonly KnownSettingsError[],
    ): SettingsFailure => {
      const failure = errorCopy.loadFailure(error, known);
      if (findKnownSettingsError(error, known) === undefined)
        refreshOnAccessLost(error);
      return failure;
    },
    [errorCopy, refreshOnAccessLost],
  );
}
