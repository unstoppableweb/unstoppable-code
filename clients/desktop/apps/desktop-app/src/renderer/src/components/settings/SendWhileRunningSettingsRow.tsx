import { type JSX, useCallback, useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  ErrorBanner,
  SEND_WHILE_RUNNING_COPY,
  SEND_WHILE_RUNNING_LABEL,
  SendWhileRunningControl,
} from '@canopy/ui-shared/components';
import {
  ensureSendWhileRunningSubscription,
  useSendWhileRunningPreference,
  useSendWhileRunningStore,
} from '@/stores/sendWhileRunningStore';
import { SettingsRow } from './SettingsLayout';

const SAVE_ERROR_MESSAGE = 'Could not save this setting. Try again.';

/**
 * Models → Composer → "When a turn is running": whether a message sent while
 * a turn runs steers it or waits in the queue, for every chat on this
 * computer. Until a choice is saved, the picker shows the one Labs → "Steer
 * by default" implies, and picking either choice saves it. Built like
 * Appearance → "Chat detail": saves are optimistic and roll back to the last
 * saved choice if they fail. ChatTab shows the row only while that
 * experiment is on.
 */
export function SendWhileRunningSettingsRow(): JSX.Element {
  const choice = useSendWhileRunningPreference();
  const saved = useSendWhileRunningStore((state) => state.saved);
  const hydrated = useSendWhileRunningStore((state) => state.hydrated);
  const setChoice = useSendWhileRunningStore((state) => state.setChoice);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    ensureSendWhileRunningSubscription();
  }, []);

  const handleChange = useCallback(
    (next: SendWhileRunning): void => {
      setSaveError(null);
      void setChoice(next).catch((error: unknown) => {
        reportClientAppError(error);
        setSaveError(SAVE_ERROR_MESSAGE);
      });
    },
    [setChoice],
  );

  return (
    <SettingsRow
      label={SEND_WHILE_RUNNING_LABEL}
      description={
        hydrated ? SEND_WHILE_RUNNING_COPY[choice].description : undefined
      }
      dataTestId="settings-send-while-running-row"
      control={
        <SendWhileRunningControl
          value={saved ?? null}
          fallback={choice}
          disabled={!hydrated}
          onChange={handleChange}
        />
      }
    >
      <ErrorBanner
        errorSource="send-while-running-settings-row-save"
        error={saveError}
        className=""
      />
    </SettingsRow>
  );
}
