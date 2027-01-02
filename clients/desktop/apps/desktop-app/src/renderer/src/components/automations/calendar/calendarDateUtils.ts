export const WEEK_START_DAY = 0;

export interface DateWindow {
  start: Date;
  end: Date;
}

export function startOfDay(date: Date): Date {
  const result = new Date(date.getTime());
  result.setHours(0, 0, 0, 0);
  return result;
}

export function addDays(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setDate(result.getDate() + days);
  return result;
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate();
}

export function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const dayOfMonth = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() + months);
  result.setDate(
    Math.min(dayOfMonth, daysInMonth(result.getFullYear(), result.getMonth())),
  );
  return result;
}

export function startOfWeek(date: Date): Date {
  const start = startOfDay(date);
  const diff = (start.getDay() - WEEK_START_DAY + 7) % 7;
  return addDays(start, -diff);
}

export function startOfMonth(date: Date): Date {
  const result = startOfDay(date);
  result.setDate(1);
  return result;
}

export function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function isToday(date: Date, reference: Date): boolean {
  return isSameDay(date, reference);
}

export function dayWindow(anchor: Date): DateWindow {
  const start = startOfDay(anchor);
  return { start, end: addDays(start, 1) };
}

export function weekWindow(anchor: Date): DateWindow {
  const start = startOfWeek(anchor);
  return { start, end: addDays(start, 7) };
}

export function monthGridWindow(anchor: Date): DateWindow {
  const start = startOfWeek(startOfMonth(anchor));
  return { start, end: addDays(start, 42) };
}

export function scheduleWindow(anchor: Date): DateWindow {
  const start = startOfDay(anchor);
  return { start, end: addDays(start, 30) };
}

export function monthGridDays(anchor: Date): Date[] {
  const { start } = monthGridWindow(anchor);
  const days: Date[] = [];
  for (let index = 0; index < 42; index += 1) {
    days.push(addDays(start, index));
  }
  return days;
}

const DAY_TITLE_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'long',
  day: 'numeric',
  year: 'numeric',
};

const MONTH_TITLE_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'long',
  year: 'numeric',
};

const SHORT_MONTH_OPTIONS: Intl.DateTimeFormatOptions = { month: 'short' };

export function formatDayTitle(anchor: Date): string {
  return startOfDay(anchor).toLocaleDateString(undefined, DAY_TITLE_OPTIONS);
}

export function formatMonthTitle(anchor: Date): string {
  return startOfMonth(anchor).toLocaleDateString(
    undefined,
    MONTH_TITLE_OPTIONS,
  );
}

function formatRangeTitle(start: Date, endInclusive: Date): string {
  const startMonth = start.toLocaleDateString(undefined, SHORT_MONTH_OPTIONS);
  const endMonth = endInclusive.toLocaleDateString(
    undefined,
    SHORT_MONTH_OPTIONS,
  );
  const sameYear = start.getFullYear() === endInclusive.getFullYear();
  const sameMonth = sameYear && start.getMonth() === endInclusive.getMonth();
  if (sameMonth) {
    return `${startMonth} ${start.getDate()} – ${endInclusive.getDate()}, ${endInclusive.getFullYear()}`;
  }
  if (sameYear) {
    return `${startMonth} ${start.getDate()} – ${endMonth} ${endInclusive.getDate()}, ${endInclusive.getFullYear()}`;
  }
  return `${startMonth} ${start.getDate()}, ${start.getFullYear()} – ${endMonth} ${endInclusive.getDate()}, ${endInclusive.getFullYear()}`;
}

export function formatWeekTitle(anchor: Date): string {
  const start = startOfWeek(anchor);
  return formatRangeTitle(start, addDays(start, 6));
}

export function formatScheduleTitle(anchor: Date): string {
  const start = startOfDay(anchor);
  return formatRangeTitle(start, addDays(start, 29));
}
