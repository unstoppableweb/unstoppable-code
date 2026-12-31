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
  readonly value: BotWorkAtOnceValue | null;
  readonly saving: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
  readonly onChange: (value: BotWorkAtOnceValue) => void;
  readonly focusRequest?: number;
}

function failureCopy(reason: BotsWriteFailureReason): string {
  return reason === 'settings_unreadable'
    ? BOT_WORK_AT_ONCE_COPY.unreadable
    : botSettingsFailureCopy(reason);
}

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
