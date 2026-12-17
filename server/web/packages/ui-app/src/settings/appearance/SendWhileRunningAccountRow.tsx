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

/** The row's state while Labs "Steer by default" is on for the account. */
export interface SendWhileRunningAccountSetting {
  /** The saved choice, or the pick being saved; `null` while none is saved. */
  readonly value: SendWhileRunning | null;
  /** The choice that applies while none is saved. */
  readonly fallback: SendWhileRunning;
  readonly onChange: (next: SendWhileRunning) => void;
  readonly error: SettingsFailure | null;
}

/**
 * Account → Appearance → "When a turn is running" (CAN-7352): the account's
 * Steer or Queue choice with the Labs state, read when the page mounts.
 * `null` keeps the row hidden: while loading, when the load fails (it is
 * logged), or while the experiment is off. Saves go out one after another,
 * the newest pick shows while they run, and a failed save goes back to the
 * last saved choice, like chat detail. The state is the tab's one copy that a
 * composer's steer tip and its sends also read (CAN-10289); saves stay with
 * the account it was read for and keep their order across remounts
 * (`account-row-saves`).
 */
export function useSendWhileRunningAccountSetting(): SendWhileRunningAccountSetting | null {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  // The row is Labs-only, so a failed load hides it rather than showing a
  // banner to accounts without the experiment.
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

  if (state.steerByDefault !== true) return null;
  return { ...sendWhileRunningAccountPicker(state), onChange, error };
}

/**
 * The "When a turn is running" row in the Chats box, with the same shared
 * picker desktop shows under Settings → Models → Composer. Its subtitle
 * describes the choice that applies.
 */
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
