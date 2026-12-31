/**
 * The schedule presets the trigger's Setup offers (CAN-7836 phase 07), as
 * five-field cron text in the automation grammar (minute hour day-of-month
 * month day-of-week; numeric tokens only). A preset is read from a cron
 * only when writing it back gives the same text, so every preset round
 * trips and anything else opens as Custom with its text unchanged. Pure;
 * safe for web and desktop.
 */
export type CronPreset =
  | { readonly kind: 'hourly'; readonly minute: number }
  | { readonly kind: 'daily'; readonly hour: number; readonly minute: number }
  | {
      readonly kind: 'weekly';
      /** 0 (Sunday) to 6, ascending, at least one. */
      readonly days: readonly number[];
      readonly hour: number;
      readonly minute: number;
    }
  | {
      readonly kind: 'monthly';
      /** 1 to 31. */
      readonly day: number;
      readonly hour: number;
      readonly minute: number;
    }
  | { readonly kind: 'custom'; readonly expression: string };

export type CronPresetKind = CronPreset['kind'];

const WEEKDAYS = [1, 2, 3, 4, 5] as const;

function inRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function dayField(days: readonly number[]): string {
  // Weekdays as the range the default schedule is written with.
  if (
    days.length === WEEKDAYS.length &&
    WEEKDAYS.every((day, index) => days[index] === day)
  )
    return '1-5';
  return days.join(',');
}

/** The cron text a preset writes, or null when its values are out of range. */
export function writeCronPreset(preset: CronPreset): string | null {
  switch (preset.kind) {
    case 'custom':
      return preset.expression;
    case 'hourly':
      return inRange(preset.minute, 0, 59)
        ? `${String(preset.minute)} * * * *`
        : null;
    case 'daily':
      return inRange(preset.minute, 0, 59) && inRange(preset.hour, 0, 23)
        ? `${String(preset.minute)} ${String(preset.hour)} * * *`
        : null;
    case 'weekly': {
      const days = [...new Set(preset.days)].sort((a, b) => a - b);
      if (
        days.length === 0 ||
        !days.every((day) => inRange(day, 0, 6)) ||
        !inRange(preset.minute, 0, 59) ||
        !inRange(preset.hour, 0, 23)
      )
        return null;
      return `${String(preset.minute)} ${String(preset.hour)} * * ${dayField(days)}`;
    }
    case 'monthly':
      return inRange(preset.minute, 0, 59) &&
        inRange(preset.hour, 0, 23) &&
        inRange(preset.day, 1, 31)
        ? `${String(preset.minute)} ${String(preset.hour)} ${String(preset.day)} * *`
        : null;
  }
}

function number(token: string): number | null {
  return /^\d{1,2}$/.test(token) ? Number(token) : null;
}

function candidate(expression: string): CronPreset | null {
  const fields = expression.split(' ');
  if (fields.length !== 5) return null;
  const [minuteText, hourText, dayText, monthText, weekText] = fields;
  if (
    minuteText === undefined ||
    hourText === undefined ||
    dayText === undefined ||
    monthText !== '*' ||
    weekText === undefined
  )
    return null;
  const minute = number(minuteText);
  if (minute === null) return null;
  if (hourText === '*')
    return dayText === '*' && weekText === '*'
      ? { kind: 'hourly', minute }
      : null;
  const hour = number(hourText);
  if (hour === null) return null;
  if (dayText === '*' && weekText === '*')
    return { kind: 'daily', hour, minute };
  if (dayText === '*') {
    const days =
      weekText === '1-5'
        ? [...WEEKDAYS]
        : weekText.split(',').map((part) => number(part));
    if (days.some((day) => day === null)) return null;
    return {
      kind: 'weekly',
      days: days.filter((day): day is number => day !== null),
      hour,
      minute,
    };
  }
  if (weekText !== '*') return null;
  const day = number(dayText);
  return day === null ? null : { kind: 'monthly', day, hour, minute };
}

/**
 * The preset a cron is, read only when the preset writes the same text
 * back; any other cron is Custom, kept as written.
 */
export function readCronPreset(expression: string): CronPreset {
  const read = candidate(expression);
  if (read !== null && writeCronPreset(read) === expression) return read;
  return { kind: 'custom', expression };
}
