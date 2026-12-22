'use client';

import { useId, type JSX } from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  defaultBotActiveHours,
  type BotActiveHours,
  type BotSuggestionsPerDay,
} from '@canopy/protocol/canopy-core';
import {
  DelayedLoadingPlaceholder,
  ErrorState,
  FormField,
  Notice,
  SettingsMultiSelect,
  SettingsSelect,
  Skeleton,
  ToggleSwitch,
  type SettingsMultiSelectOption,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { botSettingsFailureCopy } from '../BotSettingsDialog';
import { BOT_CHECK_IN_SETTINGS_COPY } from './bot-work-copy';
import {
  formatBotActiveDays,
  formatBotActiveHours,
  formatBotClockTime,
} from './bot-work-model';

const COPY = BOT_CHECK_IN_SETTINGS_COPY;

/** A Bot's check-in settings as the General tab shows them. */
export interface BotCheckInSettingsValue {
  readonly checkIns: boolean;
  readonly activeHours: BotActiveHours | null;
  readonly suggestionsPerDay: BotSuggestionsPerDay;
}

export interface BotCheckInSettingsProps {
  /** The stored values; null while they are read or couldn't be read. */
  readonly value: BotCheckInSettingsValue | null;
  readonly saving: boolean;
  /** Why the last save failed; the stored values are read again. */
  readonly failure: BotsWriteFailureReason | null;
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
  readonly onCheckInsChange: (enabled: boolean) => void;
  readonly onActiveHoursChange: (hours: BotActiveHours | null) => void;
  readonly onSuggestionsChange: (perDay: BotSuggestionsPerDay) => void;
  /** The host's locale for day names and times. */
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

/** Half-hour steps from midnight: `00:00` to `23:30`. */
const CLOCK_TIMES: readonly string[] = Array.from({ length: 48 }, (_, step) => {
  const hours = Math.floor(step / 2);
  return `${String(hours).padStart(2, '0')}:${step % 2 === 0 ? '00' : '30'}`;
});

/** Monday first, as the days read. */
const DAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

function failureCopy(reason: BotsWriteFailureReason): string {
  return reason === 'settings_unreadable'
    ? COPY.unreadable
    : botSettingsFailureCopy(reason);
}

function ActiveHoursRow({
  hours,
  disabled,
  busy,
  onChange,
  locale,
}: {
  readonly hours: BotActiveHours | null;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onChange: (hours: BotActiveHours | null) => void;
  readonly locale: string | undefined;
}): JSX.Element {
  const id = useId();
  // The trigger reads the hours as a sentence, as the row's summary.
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
    <FormField
      label={COPY.activeHours}
      id={id}
      description={COPY.activeHoursDescription}
      dataTestId="bot-settings-active-hours-field"
    >
      <div className="flex flex-col gap-2">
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
          busy={busy}
          data-testid="bot-settings-active-hours"
        />
        {hours === null ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <SettingsMultiSelect<string>
              aria-label={COPY.days}
              options={dayOptions}
              values={hours.days.map(String)}
              summary={(): string => formatBotActiveDays(hours.days, locale)}
              onValuesChange={(values): void => {
                const days = DAYS.filter((day) => values.includes(String(day)));
                // At least one day; no days at all is Any time's opposite.
                if (days.length > 0) onChange({ ...hours, days });
              }}
              disabled={disabled}
              data-testid="bot-settings-active-hours-days"
            />
            <SettingsSelect<string>
              aria-label={COPY.start}
              width="fit"
              options={timeOptions(
                CLOCK_TIMES.filter((time) => time < hours.end),
              )}
              value={hours.start}
              onValueChange={(start): void => {
                if (start !== hours.start) onChange({ ...hours, start });
              }}
              disabled={disabled}
              data-testid="bot-settings-active-hours-start"
            />
            <span className="text-s fg-secondary">{COPY.to}</span>
            <SettingsSelect<string>
              aria-label={COPY.end}
              width="fit"
              options={timeOptions(
                CLOCK_TIMES.filter((time) => time > hours.start),
              )}
              value={hours.end}
              onValueChange={(end): void => {
                if (end !== hours.end) onChange({ ...hours, end });
              }}
              disabled={disabled}
              data-testid="bot-settings-active-hours-end"
            />
          </div>
        )}
      </div>
    </FormField>
  );
}

/**
 * A Bot's Check-ins, Active hours and Suggestions on its settings General
 * tab, each with its one-line description. Each saves at once. Check-ins are off until the person
 * turns them on, here, on an item in the Work panel or from the chat's
 * card; the Bot can't turn them on.
 */
export function BotCheckInSettings({
  value,
  saving,
  failure,
  loadFailed,
  onRetry,
  onCheckInsChange,
  onActiveHoursChange,
  onSuggestionsChange,
  locale,
}: BotCheckInSettingsProps): JSX.Element {
  const checkInsId = useId();
  const suggestionsId = useId();
  if (value === null && !loadFailed) {
    return (
      <DelayedLoadingPlaceholder>
        <Skeleton
          loading
          label={COPY.loading}
          testId="bot-settings-check-ins-skeleton"
        >
          <FormField
            label={COPY.checkIns}
            id={checkInsId}
            description={COPY.checkInsDescription}
          >
            {(control) => (
              <ToggleSwitch
                id={control.id}
                label={COPY.checkIns}
                checked={false}
                disabled
                onChange={(): void => undefined}
              />
            )}
          </FormField>
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  }
  const disabled = value === null || saving;
  return (
    <div
      className="flex flex-col gap-4"
      data-testid="bot-settings-check-ins-group"
    >
      <FormField
        label={COPY.checkIns}
        id={checkInsId}
        description={COPY.checkInsDescription}
        dataTestId="bot-settings-check-ins-field"
      >
        {(control) => (
          <ToggleSwitch
            id={control.id}
            label={COPY.checkIns}
            checked={value?.checkIns === true}
            busy={saving}
            disabled={disabled}
            onChange={(next): void => {
              if (value !== null && next !== value.checkIns)
                onCheckInsChange(next);
            }}
            dataTestId="bot-settings-check-ins"
          />
        )}
      </FormField>
      {value === null ? null : (
        <ActiveHoursRow
          hours={value.activeHours}
          disabled={disabled}
          busy={saving}
          onChange={onActiveHoursChange}
          locale={locale}
        />
      )}
      <FormField
        label={COPY.suggestions}
        id={suggestionsId}
        description={COPY.suggestionsDescription}
        dataTestId="bot-settings-suggestions-field"
      >
        <SettingsSelect<string>
          id={suggestionsId}
          options={SUGGESTION_OPTIONS}
          value={value === null ? '' : String(value.suggestionsPerDay)}
          onValueChange={(next): void => {
            const choice = SUGGESTIONS.find(
              (option) => String(option.value) === next,
            );
            if (
              value !== null &&
              choice !== undefined &&
              choice.value !== value.suggestionsPerDay
            )
              onSuggestionsChange(choice.value);
          }}
          disabled={disabled}
          busy={saving}
          data-testid="bot-settings-suggestions"
        />
      </FormField>
      {failure === null ? null : (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid="bot-settings-check-ins-failure"
        >
          {failureCopy(failure)}
        </Notice>
      )}
      {loadFailed ? (
        <ErrorState
          space="panel"
          message={COPY.loadFailed}
          onRetry={onRetry}
          testId="bot-settings-check-ins-load-error"
          retryTestId="bot-settings-check-ins-retry"
        />
      ) : null}
    </div>
  );
}
