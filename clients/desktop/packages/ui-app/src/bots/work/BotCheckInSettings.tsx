'use client';

import { useId, type JSX } from 'react';
import {
  defaultBotActiveHours,
  type BotActiveHours,
  type BotSuggestionsPerDay,
} from '@canopy/protocol/canopy-core';
import {
  SettingsMultiSelect,
  SettingsRowsRow,
  SettingsSelect,
  ToggleSwitch,
  type SettingsMultiSelectOption,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { BOT_CHECK_IN_SETTINGS_COPY } from './bot-work-copy';
import {
  formatBotActiveDays,
  formatBotActiveHours,
  formatBotClockTime,
} from './bot-work-model';

const COPY = BOT_CHECK_IN_SETTINGS_COPY;

export interface BotCheckInSettingsValue {
  readonly checkIns: boolean;
  readonly activeHours: BotActiveHours | null;
  readonly suggestionsPerDay: BotSuggestionsPerDay;
}

export interface BotCheckInSettingsProps {
  readonly value: BotCheckInSettingsValue | null;
  readonly onChange: (value: BotCheckInSettingsValue) => void;
  readonly locale?: string;
}

const SUGGESTIONS: readonly {
  readonly value: BotSuggestionsPerDay;
  readonly label: string;
}[] = [
  { value: 0, label: COPY.suggestionsOff },
  { value: 1, label: COPY.suggestionsOne },
  { value: 3, label: COPY.suggestionsThree },
];

const SUGGESTION_OPTIONS: readonly SettingsSelectOption<string>[] =
  SUGGESTIONS.map((choice) => ({
    value: String(choice.value),
    label: choice.label,
    testId: `bot-settings-suggestions-${String(choice.value)}`,
  }));

const CLOCK_TIMES: readonly string[] = Array.from({ length: 48 }, (_, step) => {
  const hours = Math.floor(step / 2);
  return `${String(hours).padStart(2, '0')}:${step % 2 === 0 ? '00' : '30'}`;
});

const DAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

function ActiveHoursRows({
  hours,
  loading,
  disabled,
  onChange,
  locale,
}: {
  readonly hours: BotActiveHours | null;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly onChange: (hours: BotActiveHours | null) => void;
  readonly locale: string | undefined;
}): JSX.Element {
  const id = useId();
  const modeOptions: readonly SettingsSelectOption<'any' | 'hours'>[] = [
    {
      value: 'any',
      label: COPY.anyTime,
      testId: 'bot-settings-active-hours-any',
    },
    {
      value: 'hours',
      label: formatBotActiveHours(
        hours ?? defaultBotActiveHours(),
        locale,
      ).replace(/\.$/, ''),
      testId: 'bot-settings-active-hours-set',
    },
  ];
  const dayOptions: readonly SettingsMultiSelectOption<string>[] = DAYS.map(
    (day) => ({
      value: String(day),
      label: formatBotActiveDays([day], locale),
      testId: `bot-settings-active-hours-day-${String(day)}`,
    }),
  );
  const timeOptions = (
    times: readonly string[],
  ): readonly SettingsSelectOption<string>[] =>
    times.map((time) => ({
      value: time,
      label: formatBotClockTime(time, locale),
    }));
  return (
    <>
      <SettingsRowsRow
        label={COPY.activeHours}
        htmlFor={id}
        dataTestId="bot-settings-active-hours-field"
        controlLoading={loading}
        control={
          <SettingsSelect<'any' | 'hours'>
            id={id}
            width="wide"
            options={modeOptions}
            value={hours === null ? 'any' : 'hours'}
            onValueChange={(next): void => {
              if (next === 'any' && hours !== null) onChange(null);
              else if (next === 'hours' && hours === null)
                onChange(defaultBotActiveHours());
            }}
            disabled={disabled}
            data-testid="bot-settings-active-hours"
          />
        }
      />
      {hours === null ? null : (
        <>
          <SettingsRowsRow
            label={COPY.days}
            control={
              <div className="w-72 max-w-full">
                <SettingsMultiSelect<string>
                  fill
                  aria-label={COPY.days}
                  options={dayOptions}
                  values={hours.days.map(String)}
                  summary={(): string =>
                    formatBotActiveDays(hours.days, locale)
                  }
                  onValuesChange={(values): void => {
                    const days = DAYS.filter((day) =>
                      values.includes(String(day)),
                    );
                    if (days.length > 0) onChange({ ...hours, days });
                  }}
                  disabled={disabled}
                  data-testid="bot-settings-active-hours-days"
                />
              </div>
            }
          />
          <SettingsRowsRow
            label={COPY.times}
            control={
              <div className="flex w-72 max-w-full items-center gap-2">
                <span className="inline-flex min-w-0 flex-1">
                  <SettingsSelect<string>
                    aria-label={COPY.start}
                    width="fill"
                    options={timeOptions(
                      CLOCK_TIMES.filter((time) => time < hours.end),
                    )}
                    value={hours.start}
                    onValueChange={(start): void =>
                      onChange({ ...hours, start })
                    }
                    disabled={disabled}
                    data-testid="bot-settings-active-hours-start"
                  />
                </span>
                <span className="text-xs fg-secondary">{COPY.to}</span>
                <span className="inline-flex min-w-0 flex-1">
                  <SettingsSelect<string>
                    aria-label={COPY.end}
                    width="fill"
                    options={timeOptions(
                      CLOCK_TIMES.filter((time) => time > hours.start),
                    )}
                    value={hours.end}
                    onValueChange={(end): void => onChange({ ...hours, end })}
                    disabled={disabled}
                    data-testid="bot-settings-active-hours-end"
                  />
                </span>
              </div>
            }
          />
        </>
      )}
    </>
  );
}

export function BotCheckInSettings({
  value,
  onChange,
  locale,
}: BotCheckInSettingsProps): JSX.Element {
  const checkInsId = useId();
  const suggestionsId = useId();
  const off = value === null;
  return (
    <>
      <SettingsRowsRow
        label={COPY.checkIns}
        htmlFor={checkInsId}
        dataTestId="bot-settings-check-ins-field"
        controlLoading={value === null}
        control={
          <ToggleSwitch
            id={checkInsId}
            size="sm"
            label={COPY.checkIns}
            checked={value?.checkIns === true}
            disabled={off}
            onChange={(checkIns): void => {
              if (value !== null) onChange({ ...value, checkIns });
            }}
            dataTestId="bot-settings-check-ins"
          />
        }
      />
      <SettingsRowsRow
        label={COPY.suggestions}
        htmlFor={suggestionsId}
        dataTestId="bot-settings-suggestions-field"
        controlLoading={value === null}
        control={
          <SettingsSelect<string>
            id={suggestionsId}
            width="wide"
            options={SUGGESTION_OPTIONS}
            value={String(value?.suggestionsPerDay ?? 0)}
            onValueChange={(next): void => {
              const choice = SUGGESTIONS.find(
                (option) => String(option.value) === next,
              );
              if (value !== null && choice !== undefined)
                onChange({ ...value, suggestionsPerDay: choice.value });
            }}
            disabled={off}
            data-testid="bot-settings-suggestions"
          />
        }
      />
      <ActiveHoursRows
        hours={value?.activeHours ?? null}
        loading={value === null}
        disabled={off}
        onChange={(activeHours): void => {
          if (value !== null) onChange({ ...value, activeHours });
        }}
        locale={locale}
      />
    </>
  );
}
