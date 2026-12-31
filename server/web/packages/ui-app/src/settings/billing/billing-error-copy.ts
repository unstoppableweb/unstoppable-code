'use client';

import { useMemo } from 'react';
import { BILLING_CARD_DECLINED_ERROR } from '@canopy/app-state/billing';
import {
  logSettingsError,
  settingsActionErrorCopy,
  settingsFailure,
  settingsLoadErrorCopy,
  type KnownSettingsError,
  type SettingsErrorCopy,
  type SettingsFailure,
} from '../errors';
import { useOptionalSettingsHost } from '../host/settings-host';

export const BILLING_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  { status: 402, copy: BILLING_CARD_DECLINED_ERROR },
];

export const ORG_BILLING_OWNER_ONLY_COPY =
  'Only organization owners can manage billing.';

export const ORG_BILLING_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  ...BILLING_KNOWN_ERRORS,
  { status: 403, copy: ORG_BILLING_OWNER_ONLY_COPY },
];

export function useBillingErrorCopy(scope: string): SettingsErrorCopy {
  const host = useOptionalSettingsHost();
  return useMemo((): SettingsErrorCopy => {
    const logger = host?.logger(scope) ?? null;
    return {
      loadFailure: (error, known): SettingsFailure => {
        if (logger !== null) logSettingsError(logger, 'load', error);
        return settingsFailure(error, settingsLoadErrorCopy(error, known));
      },
      actionFailure: (error, options): SettingsFailure => {
        if (logger !== null) logSettingsError(logger, options.action, error);
        return settingsFailure(error, settingsActionErrorCopy(error, options));
      },
    };
  }, [host, scope]);
}
