'use client';

import { useCallback, useEffect, useState, type JSX } from 'react';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  ErrorBanner,
  SEND_WHILE_RUNNING_COPY,
  SEND_WHILE_RUNNING_LABEL,
  SendWhileRunningControl,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy } from '../errors';
import type { SettingsFailure } from '../errors';
import { ACCOUNT_CHANGED_COPY } from './account-row-saves';
import {
  pickSendWhileRunningAccountChoice,
  sendWhileRunningAccountPicker,
  useSendWhileRunningAccountState,
} from './send-while-running-account-choice';

const ERROR_SCOPE = 'settings.account.appearance';

export interface SendWhileRunningAccountSetting {
  readonly value: SendWhileRunning | null;
  readonly fallback: SendWhileRunning;
  readonly onChange: (next: SendWhileRunning) => void;
  readonly error: SettingsFailure | null;
}

export function useSendWhileRunningAccountSetting(): SendWhileRunningAccountSetting | null {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const onLoadFailure = useCallback(
    (caught: unknown): void => {
      errorCopy.loadFailure(caught);
    },
    [errorCopy],
  );
  const state = useSendWhileRunningAccountState(client, { onLoadFailure });
  const [error, setError] = useState<SettingsFailure | null>(null);
  const failure = state.saveFailure;
  useEffect(() => {
    if (failure === null) setError(null);
    else if (failure.kind === 'refused')
      setError({ copy: ACCOUNT_CHANGED_COPY });
    else
      setError(
        errorCopy.actionFailure(failure.caught, { action: 'save your choice' }),
      );
  }, [failure, errorCopy]);
  const onChange = useCallback(
    (next: SendWhileRunning): void =>
      pickSendWhileRunningAccountChoice(client, next),
    [client],
  );

  if (state.account === null) return null;
  return { ...sendWhileRunningAccountPicker(state), onChange, error };
}

export function SendWhileRunningAccountRow({
  setting,
}: {
  readonly setting: SendWhileRunningAccountSetting;
}): JSX.Element {
  const applied = setting.value ?? setting.fallback;
  return (
    <SettingsRowsRow
      label={SEND_WHILE_RUNNING_LABEL}
      description={SEND_WHILE_RUNNING_COPY[applied].description}
      dataTestId="settings-send-while-running-row"
      control={
        <SendWhileRunningControl
          value={setting.value}
          fallback={setting.fallback}
          onChange={setting.onChange}
        />
      }
    >
      {setting.error !== null && (
        <ErrorBanner
          errorSource="send-while-running-account-row-save"
          className=""
          error={setting.error.copy}
          details={setting.error.details}
        />
      )}
    </SettingsRowsRow>
  );
}
