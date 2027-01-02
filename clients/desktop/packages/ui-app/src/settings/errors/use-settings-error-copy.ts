'use client';

import { useMemo } from 'react';
import { useSettingsHost } from '../host/settings-host';
import {
  logSettingsError,
  settingsActionErrorCopy,
  settingsFailure,
  settingsLoadErrorCopy,
  type KnownSettingsError,
  type SettingsActionErrorOptions,
  type SettingsFailure,
} from './settings-error-copy';

export interface SettingsErrorCopy {
  loadFailure(
    error: unknown,
    known?: readonly KnownSettingsError[],
  ): SettingsFailure;
  actionFailure(
    error: unknown,
    options: SettingsActionErrorOptions,
  ): SettingsFailure;
}

export function useSettingsErrorCopy(scope: string): SettingsErrorCopy {
  const host = useSettingsHost();
  return useMemo((): SettingsErrorCopy => {
    const logger = host.logger(scope);
    const loadCopy = (
      error: unknown,
      known?: readonly KnownSettingsError[],
    ): string => {
      logSettingsError(logger, 'load', error);
      return settingsLoadErrorCopy(error, known);
    };
    const actionCopy = (
      error: unknown,
      options: SettingsActionErrorOptions,
    ): string => {
      logSettingsError(logger, options.action, error);
      return settingsActionErrorCopy(error, options);
    };
    return {
      loadFailure: (error, known): SettingsFailure =>
        settingsFailure(error, loadCopy(error, known)),
      actionFailure: (error, options): SettingsFailure =>
        settingsFailure(error, actionCopy(error, options)),
    };
  }, [host, scope]);
}
