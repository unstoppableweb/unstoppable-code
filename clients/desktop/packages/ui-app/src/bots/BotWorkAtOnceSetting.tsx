'use client';

import { useEffect, useId, useRef, type JSX } from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  DelayedLoadingPlaceholder,
  ErrorState,
  FormField,
  Notice,
  SettingsSelect,
  Skeleton,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { botSettingsFailureCopy } from './BotSettingsDialog';
import { BOT_WORK_AT_ONCE_COPY } from './bots-copy';

/** A Bot's Work at once (CAN-10100): 1, 2 or 3 tasks. */
export type BotWorkAtOnceValue = 1 | 2 | 3;

const CHOICES: readonly BotWorkAtOnceValue[] = [1, 2, 3];

const OPTIONS: readonly SettingsSelectOption<string>[] = CHOICES.map(
  (choice) => ({
    value: String(choice),
    label: choice === 1 ? '1 task' : `${choice} tasks`,
    testId: `bot-settings-work-at-once-${choice}`,
  }),
);

export interface BotWorkAtOnceSettingProps {
  /** The stored value; null while it is read or when it couldn't be read. */
  readonly value: BotWorkAtOnceValue | null;
  readonly saving: boolean;
  /** Why the last save failed; the stored value is read again. */
  readonly failure: BotsWriteFailureReason | null;
  /** The stored value couldn't be read; Try again reads it again. */
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
  readonly onChange: (value: BotWorkAtOnceValue) => void;
  /**
   * Scroll to the field and focus it once its value has loaded, again each
   * time this number changes: settings opened from a held task's Change
   * (CAN-10290).
   */
  readonly focusRequest?: number;
}

function failureCopy(reason: BotsWriteFailureReason): string {
  return reason === 'settings_unreadable'
    ? BOT_WORK_AT_ONCE_COPY.unreadable
    : botSettingsFailureCopy(reason);
}

/**
 * How many tasks a Bot works on at once. Main reads the saved value each
 * time the Bot starts a task; a lower value never stops running tasks.
 */
export function BotWorkAtOnceSetting({
  value,
  saving,
  failure,
  loadFailed,
  onRetry,
  onChange,
  focusRequest,
}: BotWorkAtOnceSettingProps): JSX.Element {
  const id = useId();
  const ready = value !== null;
  const focused = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      focusRequest === undefined ||
      !ready ||
      focused.current === focusRequest
    )
      return;
    focused.current = focusRequest;
    const field = document.getElementById(id);
    field?.scrollIntoView({ block: 'center' });
    field?.focus({ preventScroll: true });
  }, [focusRequest, ready, id]);
  if (value === null && !loadFailed) {
    // The read is on its way: the field itself, measured with a sample value.
    return (
      <DelayedLoadingPlaceholder>
        <Skeleton
          loading
          label={BOT_WORK_AT_ONCE_COPY.loading}
          testId="bot-settings-work-at-once-skeleton"
        >
          <FormField
            label={BOT_WORK_AT_ONCE_COPY.label}
            id={id}
            description={BOT_WORK_AT_ONCE_COPY.description}
          >
            <SettingsSelect<string>
              id={id}
              options={OPTIONS}
              value="1"
              onValueChange={(): void => undefined}
              disabled
            />
          </FormField>
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  }
  return (
    <FormField
      label={BOT_WORK_AT_ONCE_COPY.label}
      id={id}
      description={BOT_WORK_AT_ONCE_COPY.description}
      dataTestId="bot-settings-work-at-once-field"
    >
      <SettingsSelect<string>
        id={id}
        options={OPTIONS}
        value={value === null ? '' : String(value)}
        onValueChange={(next): void => {
          const choice = CHOICES.find((option) => String(option) === next);
          if (choice !== undefined && choice !== value) onChange(choice);
        }}
        disabled={value === null || saving}
        busy={saving}
        data-testid="bot-settings-work-at-once"
      />
      {failure === null ? null : (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid="bot-settings-work-at-once-failure"
        >
          {failureCopy(failure)}
        </Notice>
      )}
      {loadFailed ? (
        <ErrorState
          space="panel"
          message={BOT_WORK_AT_ONCE_COPY.loadFailed}
          onRetry={onRetry}
          testId="bot-settings-work-at-once-load-error"
          retryTestId="bot-settings-work-at-once-retry"
        />
      ) : null}
    </FormField>
  );
}
