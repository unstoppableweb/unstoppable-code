'use client';

import { useEffect, useId, useRef, type JSX } from 'react';
import {
  SettingsRowsRow,
  SettingsSelect,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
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
  readonly onChange: (value: BotWorkAtOnceValue) => void;
  readonly focusRequest?: number;
}

export function BotWorkAtOnceSetting({
  value,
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
  return (
    <SettingsRowsRow
      label={BOT_WORK_AT_ONCE_COPY.label}
      htmlFor={id}
      dataTestId="bot-settings-work-at-once-field"
      controlLoading={!ready}
      control={
        <SettingsSelect<string>
          id={id}
          width="wide"
          options={OPTIONS}
          value={String(value ?? 1)}
          onValueChange={(next): void => {
            const choice = CHOICES.find((option) => String(option) === next);
            if (choice !== undefined && choice !== value) onChange(choice);
          }}
          disabled={!ready}
          data-testid="bot-settings-work-at-once"
        />
      }
    />
  );
}
