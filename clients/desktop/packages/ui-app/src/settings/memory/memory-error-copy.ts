'use client';

import { useMemo } from 'react';
import {
  useSettingsAccessLostRefresh,
  useSettingsErrorCopy,
  type KnownSettingsError,
  type SettingsFailure,
} from '../errors';
import { MEMORY_RATE_LIMIT_MESSAGE } from './api';

export const MEMORY_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  { status: 429, copy: MEMORY_RATE_LIMIT_MESSAGE },
];

export interface MemoryErrorCopy {
  loadFailure(error: unknown): SettingsFailure;
  actionFailure(error: unknown, action: string): SettingsFailure;
}

export function useMemoryErrorCopy(): MemoryErrorCopy {
  const errorCopy = useSettingsErrorCopy('memory');
  const refreshOnAccessLost = useSettingsAccessLostRefresh();
  return useMemo(
    (): MemoryErrorCopy => ({
      loadFailure: (error): SettingsFailure => {
        refreshOnAccessLost(error);
        return errorCopy.loadFailure(error, MEMORY_KNOWN_ERRORS);
      },
      actionFailure: (error, action): SettingsFailure => {
        refreshOnAccessLost(error);
        return errorCopy.actionFailure(error, {
          action,
          known: MEMORY_KNOWN_ERRORS,
        });
      },
    }),
    [errorCopy, refreshOnAccessLost],
  );
}
