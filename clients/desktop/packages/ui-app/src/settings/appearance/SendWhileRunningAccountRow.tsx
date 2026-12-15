'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  resolveSendWhileRunningPreference,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import {
  accountSendWhileRunningForAccountSchema,
  accountSendWhileRunningUpdateSchema,
} from '@canopy/protocol/settings/account-send-while-running';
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
import {
  ACCOUNT_CHANGED_COPY,
  loadAccountRow,
  queueAccountRowSave,
  useAccountRowsReload,
} from './account-row-saves';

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
 * Account → Appearance → "When a turn is running" (CAN-7352): loads the
 * account's Steer or Queue choice with the Labs state once, when the page
 * mounts. `null` keeps the row hidden: while loading, when the load fails
 * (it is logged), or while the experiment is off. Saves go out one after
 * another, the newest pick shows while they run, and a failed save goes back
 * to the last saved choice, like chat detail. Labs state is read only here,
 * so a save never hides the row. Saves stay with the account the row loaded
 * and keep their order across remounts (`account-row-saves`).
 */
export function useSendWhileRunningAccountSetting(): SendWhileRunningAccountSetting | null {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const reload = useAccountRowsReload();
  const [account, setAccount] = useState<string | null>(null);
  const [steerByDefault, setSteerByDefault] = useState<boolean | null>(null);
  const [saved, setSaved] = useState<SendWhileRunning | null>(null);
  const [requested, setRequested] = useState<SendWhileRunning | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const loaded = await loadAccountRow('sendWhileRunning', async () => {
          const parsed = accountSendWhileRunningForAccountSchema.safeParse(
            await client.read('account.appearance.sendWhileRunning.read', {}),
          );
          if (!parsed.success)
            throw new Error('Invalid send-while-running response');
          return parsed.data;
        });
        if (!active || loaded === null) return;
        setAccount(loaded.account);
        setSaved(loaded.sendWhileRunning);
        setSteerByDefault(loaded.steerByDefault);
      } catch (caught: unknown) {
        // The row is Labs-only, so a failed load hides it rather than
        // showing a banner to accounts without the experiment.
        if (active) errorCopy.loadFailure(caught);
      }
    };
    void load();
    return (): void => {
      active = false;
    };
  }, [client, errorCopy, reload]);

  const onChange = useCallback(
    (next: SendWhileRunning): void => {
      if (account === null) return;
      setRequested(next);
      setError(null);
      queueAccountRowSave({
        key: 'sendWhileRunning',
        account,
        write: async () => {
          const parsed = accountSendWhileRunningUpdateSchema.safeParse(
            await client.write('account.appearance.sendWhileRunning.update', {
              sendWhileRunning: next,
              account,
            }),
          );
          if (!parsed.success)
            throw new Error('Invalid send-while-running response');
          return parsed.data.sendWhileRunning;
        },
        // Saves finish in order, so each success is what the account holds.
        onSaved: (choice) => {
          if (mounted.current) setSaved(choice);
        },
        onFailed: (caught) => {
          if (mounted.current)
            setError(
              errorCopy.actionFailure(caught, { action: 'save your choice' }),
            );
        },
        onRefused: () => {
          if (mounted.current) setError({ copy: ACCOUNT_CHANGED_COPY });
        },
        onSettled: () => setRequested(null),
      });
    },
    [account, client, errorCopy],
  );

  if (steerByDefault !== true) return null;
  const value = requested ?? saved;
  return {
    value,
    fallback: resolveSendWhileRunningPreference(null, steerByDefault),
    onChange,
    error,
  };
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
