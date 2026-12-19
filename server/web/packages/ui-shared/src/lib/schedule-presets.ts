/**
 * The schedule presets a Bot's schedules offer (CAN-10489): Every hour on
 * the hour, Every day, Every weekday, Every week on one day, or a Custom
 * cron. A view over the trigger Setup's presets (`cron-presets.ts`), so a
 * preset is read from a cron only when writing it back gives the same text
 * and anything else opens as Custom with its text unchanged. Pure; safe for
 * web and desktop.
 */
import type { BotSchedule } from '@canopy/protocol/bots/bot-schedules';
import { describeFiveFieldCron } from './cron-description';
import {
  readCronPreset,
  writeCronPreset,
  type CronPreset,
} from './cron-presets';

export type SchedulePreset =
  | { readonly kind: 'hourly' }
  | { readonly kind: 'daily'; readonly hour: number; readonly minute: number }
  | {
      readonly kind: 'weekdays';
      readonly hour: number;
      readonly minute: number;
    }
  | {
      readonly kind: 'weekly';
      /** 0 (Sunday) to 6. */
      readonly day: number;
      readonly hour: number;
      readonly minute: number;
    }
  | { readonly kind: 'custom'; readonly expression: string };

export type SchedulePresetKind = SchedulePreset['kind'];

const WEEKDAYS = [1, 2, 3, 4, 5] as const;

function asCronPreset(preset: SchedulePreset): CronPreset {
  switch (preset.kind) {
    case 'hourly':
      return { kind: 'hourly', minute: 0 };
    case 'daily':
      return preset;
    case 'weekdays':
      return {
        kind: 'weekly',
        days: WEEKDAYS,
        hour: preset.hour,
        minute: preset.minute,
      };
    case 'weekly':
      return {
        kind: 'weekly',
        days: [preset.day],
        hour: preset.hour,
        minute: preset.minute,
      };
    case 'custom':
      return preset;
  }
}

/** The cron text a preset writes, or null when its values are out of range. */
export function cronForPreset(preset: SchedulePreset): string | null {
  return writeCronPreset(asCronPreset(preset));
}

function isWeekdays(days: readonly number[]): boolean {
  return (
    days.length === WEEKDAYS.length &&
    WEEKDAYS.every((day, index) => days[index] === day)
  );
}

/**
 * The preset a stored cron opens on: one of the four when it writes the
 * same text back, otherwise Custom with the text as stored.
 */
export function presetForCron(expression: string): SchedulePreset {
  const read = readCronPreset(expression);
  switch (read.kind) {
    case 'hourly':
      if (read.minute === 0) return { kind: 'hourly' };
      break;
    case 'daily':
      return { kind: 'daily', hour: read.hour, minute: read.minute };
    case 'weekly': {
      const [day] = read.days;
      if (isWeekdays(read.days))
        return { kind: 'weekdays', hour: read.hour, minute: read.minute };
      if (read.days.length === 1 && day !== undefined)
        return { kind: 'weekly', day, hour: read.hour, minute: read.minute };
      break;
    }
    case 'monthly':
    case 'custom':
      break;
  }
  return { kind: 'custom', expression };
}

export type ScheduleDescription =
  | {
      readonly kind: 'cron';
      /** Null when the cron has no confident description. */
      readonly words: string | null;
      readonly expression: string;
      /** Show the cron itself: no words, or not one of the presets. */
      readonly showCron: boolean;
    }
  | { readonly kind: 'once'; readonly runAt: string }
  | { readonly kind: 'unknown' };

/** What a schedule row says about when it runs. */
export function describeSchedule(schedule: BotSchedule): ScheduleDescription {
  switch (schedule.kind) {
    case 'cron': {
      const words = describeFiveFieldCron(schedule.expression);
      return {
        kind: 'cron',
        words,
        expression: schedule.expression,
        showCron:
          words === null ||
          presetForCron(schedule.expression).kind === 'custom',
      };
    }
    case 'once':
      return { kind: 'once', runAt: schedule.runAt };
    case 'unknown':
      return { kind: 'unknown' };
  }
}
