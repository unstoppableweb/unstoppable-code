'use client';

import { useId, type JSX } from 'react';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  FieldError,
  SendWhileRunningControl,
} from '@canopy/ui-shared/components';
import { settingsActionErrorCopy } from '../errors';
import { ACCOUNT_CHANGED_COPY } from './account-row-saves';
import {
  sendWhileRunningAccountPicker,
  type SendWhileRunningAccountState,
} from './send-while-running-account-choice';

/**
 * The account's "When a turn is running" picker inside a composer's steer tip
 * (CAN-10289): the choice Account → Appearance shows, never a second one.
 * The composer passes the state it reads for its sends.
 */
export function SendWhileRunningAccountTipToggle({
  state,
  onChange,
}: {
  readonly state: SendWhileRunningAccountState;
  readonly onChange: (next: SendWhileRunning) => void;
}): JSX.Element {
  const errorId = useId();
  const { value, fallback } = sendWhileRunningAccountPicker(state);
  const failure = state.saveFailure;
  return (
    <>
      <SendWhileRunningControl
        value={value}
        fallback={fallback}
        disabled={!state.loaded}
        onChange={onChange}
      />
      {failure === null ? null : (
        <FieldError id={errorId} announce>
          {failure.kind === 'refused'
            ? ACCOUNT_CHANGED_COPY
            : settingsActionErrorCopy(failure.caught, {
                action: 'save your choice',
              })}
        </FieldError>
      )}
    </>
  );
}
