import { type JSX, useCallback, useEffect, useId } from 'react';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  ErrorBanner,
  FieldError,
  SEND_WHILE_RUNNING_COPY,
  SEND_WHILE_RUNNING_LABEL,
  SendWhileRunningControl,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import {
  ensureSendWhileRunningSubscription,
  useSendWhileRunningPreference,
  useSendWhileRunningStore,
} from '@/stores/sendWhileRunningStore';
import { SettingsRow } from './SettingsLayout';
import { rowLoadFailure } from './stored-preference-reads';

const SAVE_ERROR_MESSAGE = 'Could not save this setting. Try again.';

interface SendWhileRunningSetting {
  /** The choice that applies: saved, else the one Labs implies. */
  readonly choice: SendWhileRunning;
  readonly saved: SendWhileRunning | undefined;
  readonly hydrated: boolean;
  readonly onChange: (next: SendWhileRunning) => void;
  readonly saveError: string | null;
  /** The first read failed: the row says so and takes no change. */
  readonly loadFailure: SettingsRowFailure | null;
}

/**
 * This computer's "When a turn is running" choice, for every place that
 * offers its picker: the Settings row and the composer's steer tip
 * (CAN-7355). Saves are optimistic; the store reads each one back and owns
 * what shows, including its failure (CAN-9825).
 */
function useSendWhileRunningSetting(): SendWhileRunningSetting {
  const choice = useSendWhileRunningPreference();
  const saved = useSendWhileRunningStore((state) => state.saved);
  const hydrated = useSendWhileRunningStore((state) => state.hydrated);
  const setChoice = useSendWhileRunningStore((state) => state.setChoice);
  const saveFailed = useSendWhileRunningStore((state) => state.saveFailed);
  const load = useSendWhileRunningStore((state) => state.loadFailure);
  const retrying = useSendWhileRunningStore((state) => state.retrying);
  const retryLoad = useSendWhileRunningStore((state) => state.retryLoad);

  useEffect(() => {
    ensureSendWhileRunningSubscription();
  }, []);

  const onChange = useCallback(
    (next: SendWhileRunning): void => {
      void setChoice(next);
    },
    [setChoice],
  );
  return {
    choice,
    saved,
    hydrated,
    onChange,
    saveError: saveFailed ? SAVE_ERROR_MESSAGE : null,
    loadFailure:
      load === null
        ? null
        : rowLoadFailure(
            load,
            { run: retryLoad, running: retrying },
            'send-while-running-settings-row-load',
          ),
  };
}

/**
 * Models → Composer → "When a turn is running": whether a message sent while
 * a turn runs steers it or waits in the queue, for every chat on this
 * computer. Until a choice is saved, the picker shows the one Labs → "Steer
 * by default" implies, and picking either choice saves it. Saves are
 * optimistic, and what shows is what main stores when read back. If the
 * choice can't be read, the row says so and offers Try again. ChatTab shows
 * the row only while that experiment is on.
 */
export function SendWhileRunningSettingsRow(): JSX.Element {
  const { choice, saved, hydrated, onChange, saveError, loadFailure } =
    useSendWhileRunningSetting();

  return (
    <SettingsRow
      label={SEND_WHILE_RUNNING_LABEL}
      description={
        loadFailure !== null ? (
          <SettingsRowFailureText failure={loadFailure} />
        ) : hydrated ? (
          SEND_WHILE_RUNNING_COPY[choice].description
        ) : undefined
      }
      dataTestId="settings-send-while-running-row"
      control={
        // With no choice read, no choice is drawn: one would pass for the
        // saved one.
        loadFailure !== null ? (
          <SettingsRowFailureActions failure={loadFailure} />
        ) : (
          <SendWhileRunningControl
            value={saved ?? null}
            fallback={choice}
            disabled={!hydrated}
            onChange={onChange}
          />
        )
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

/**
 * The same picker inside the composer's steer tip (CAN-7355): the setting
 * this row saves, never a second one.
 */
export function SendWhileRunningTipToggle(): JSX.Element {
  const { choice, saved, hydrated, onChange, saveError } =
    useSendWhileRunningSetting();
  const errorId = useId();
  return (
    <>
      <SendWhileRunningControl
        value={saved ?? null}
        fallback={choice}
        disabled={!hydrated}
        onChange={onChange}
      />
      {saveError === null ? null : (
        <FieldError id={errorId} announce>
          {saveError}
        </FieldError>
      )}
    </>
  );
}
