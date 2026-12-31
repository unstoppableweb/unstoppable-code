'use client';

/**
 * When a Bot schedule repeats, picked from a preset (CAN-10489 slice 3,
 * CAN-10511): Every hour on the hour, Every day, Every weekday, Every week on
 * one day, at a time, or Custom, which shows the host's own cron field. The
 * cron text is the schedule and the presets are a view over it: each writes
 * through `cronForPreset`, and the preset shown is read back from the text
 * with `presetForCron`, so a saved schedule opens on its preset and any other
 * cron opens as Custom with its text unchanged. Presentational: the host
 * keeps the text and works out the next run.
 */
import { useState, type JSX, type ReactNode } from 'react';
import {
  FormField,
  Select,
  Stack,
  type SelectOption,
} from '@canopy/ui-shared/components';
import {
  cronForPreset,
  presetForCron,
  type SchedulePreset,
  type SchedulePresetKind,
} from '@canopy/ui-shared/lib/schedule-presets';
import { BOT_SCHEDULES_COPY } from '../bots-copy';

const COPY = BOT_SCHEDULES_COPY.picker;

const PRESET_OPTIONS: readonly SelectOption[] = [
  { value: 'hourly', label: COPY.hourly },
  { value: 'daily', label: COPY.daily },
  { value: 'weekdays', label: COPY.weekdays },
  { value: 'weekly', label: COPY.weekly },
  { value: 'custom', label: COPY.custom },
];

const DAY_OPTIONS: readonly SelectOption[] = COPY.days.map((label, day) => ({
  value: String(day),
  label,
}));

/** A new preset's time and day when the current one has none. */
const DEFAULT_TIME = { hour: 9, minute: 0 } as const;
const DEFAULT_DAY = 1;

function isPresetKind(value: string): value is SchedulePresetKind {
  return PRESET_OPTIONS.some((option) => option.value === value);
}

function pad(value: number): string {
  return value.toString().padStart(2, '0');
}

function timeOf(preset: SchedulePreset): { hour: number; minute: number } {
  switch (preset.kind) {
    case 'daily':
    case 'weekdays':
    case 'weekly':
      return { hour: preset.hour, minute: preset.minute };
    case 'hourly':
    case 'custom':
      return DEFAULT_TIME;
  }
}

/** A preset of `kind` that keeps the time and day it has in common. */
function presetOfKind(
  kind: Exclude<SchedulePresetKind, 'custom'>,
  current: SchedulePreset,
): SchedulePreset {
  const time = timeOf(current);
  switch (kind) {
    case 'hourly':
      return { kind };
    case 'daily':
    case 'weekdays':
      return { kind, ...time };
    case 'weekly':
      return {
        kind,
        day: current.kind === 'weekly' ? current.day : DEFAULT_DAY,
        ...time,
      };
  }
}

export interface BotSchedulePresetPickerProps {
  /** The schedule's five-field cron, as the host keeps it. */
  readonly expression: string;
  /** Writes a preset's cron; never called for Custom, which keeps the text. */
  readonly onExpressionChange: (expression: string) => void;
  /**
   * The host's time choices (`HH:MM`): every quarter hour plus `keep`, so a
   * saved time off the quarter hour stays selectable.
   */
  readonly timeOptions: (keep: string) => readonly SelectOption[];
  /**
   * Which zone the times are in, as the host knows it: the computer's,
   * named (`BOT_SCHEDULES_COPY.timeZone`), or the cloud's.
   */
  readonly timeZoneNote: string;
  /** The host's cron field (and its generator), shown for Custom. */
  readonly custom: ReactNode;
  readonly disabled?: boolean;
  readonly testIdPrefix?: string;
}

export function BotSchedulePresetPicker({
  expression,
  onExpressionChange,
  timeOptions,
  timeZoneNote,
  custom,
  disabled = false,
  testIdPrefix = 'bot-schedule-preset',
}: BotSchedulePresetPickerProps): JSX.Element {
  // Once Custom is picked, or typed in, it stays until a preset is, so a
  // cron typed through a shape a preset could show (`0 9 * * 1` on the way
  // to `0 9 * * 1,3`) isn't swapped for it mid-typing. Read from typing, not
  // from the first cron: a form can mount before its saved cron arrives.
  const [customChosen, setCustomChosen] = useState(false);
  const read = presetForCron(expression);
  const preset: SchedulePreset = customChosen
    ? { kind: 'custom', expression }
    : read;
  const write = (next: SchedulePreset): void => {
    const cron = cronForPreset(next);
    if (cron !== null && cron !== expression) onExpressionChange(cron);
  };
  const time = timeOf(preset);
  const timeValue = `${pad(time.hour)}:${pad(time.minute)}`;
  return (
    <Stack gap="tight" data-testid={testIdPrefix}>
      <FormField label={COPY.repeats}>
        {(control) => (
          <Select
            {...control}
            options={PRESET_OPTIONS}
            value={preset.kind}
            disabled={disabled}
            data-testid={`${testIdPrefix}-kind`}
            onValueChange={(next): void => {
              if (!isPresetKind(next) || next === preset.kind) return;
              setCustomChosen(next === 'custom');
              if (next !== 'custom') write(presetOfKind(next, read));
            }}
          />
        )}
      </FormField>
      {preset.kind === 'weekly' ? (
        <FormField label={COPY.day}>
          {(control) => (
            <Select
              {...control}
              options={DAY_OPTIONS}
              value={String(preset.day)}
              disabled={disabled}
              data-testid={`${testIdPrefix}-day`}
              onValueChange={(next): void =>
                write({ ...preset, day: Number(next) })
              }
            />
          )}
        </FormField>
      ) : null}
      {preset.kind === 'daily' ||
      preset.kind === 'weekdays' ||
      preset.kind === 'weekly' ? (
        <FormField label={COPY.time}>
          {(control) => (
            <Select
              {...control}
              options={timeOptions(timeValue)}
              value={timeValue}
              disabled={disabled}
              data-testid={`${testIdPrefix}-time`}
              onValueChange={(next): void => {
                const [hour = 0, minute = 0] = next.split(':').map(Number);
                write({ ...preset, hour, minute });
              }}
            />
          )}
        </FormField>
      ) : null}
      {preset.kind === 'custom' ? (
        // Typing anywhere in the host's cron field keeps Custom; the box
        // adds nothing to the layout.
        <div
          className="contents"
          data-testid={`${testIdPrefix}-custom`}
          onInput={(): void => setCustomChosen(true)}
        >
          {custom}
        </div>
      ) : null}
      <span
        className="text-xs fg-tertiary"
        data-testid={`${testIdPrefix}-time-zone`}
      >
        {timeZoneNote}
      </span>
    </Stack>
  );
}
