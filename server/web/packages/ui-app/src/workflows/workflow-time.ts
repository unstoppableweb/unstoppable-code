const DAY_MS = 86_400_000;

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function zonedDate(timestamp: number, timeZone: string): number {
  const parts = formatter('date-parts', 'en-US', timeZone, {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(timestamp);
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'));
}

function calendarDayOffset(
  timestamp: number,
  now: number,
  timeZone: string | undefined,
): number {
  if (timeZone === undefined) {
    return Math.round((startOfDay(timestamp) - startOfDay(now)) / DAY_MS);
  }
  return Math.round(
    (zonedDate(timestamp, timeZone) - zonedDate(now, timeZone)) / DAY_MS,
  );
}

function calendarYear(timestamp: number, timeZone: string | undefined): number {
  return timeZone === undefined
    ? new Date(timestamp).getFullYear()
    : new Date(zonedDate(timestamp, timeZone)).getUTCFullYear();
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(
  shape: string,
  locale: string | undefined,
  timeZone: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const zone = timeZone ?? `offset:${String(new Date().getTimezoneOffset())}`;
  const key = `${shape}|${locale ?? ''}|${zone}`;
  const known = formatters.get(key);
  if (known) return known;
  const built = new Intl.DateTimeFormat(
    locale,
    timeZone === undefined ? options : { ...options, timeZone },
  );
  formatters.set(key, built);
  return built;
}

function clockLabel(
  timestamp: number,
  locale?: string,
  timeZone?: string,
): string {
  return formatter('clock', locale, timeZone, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(timestamp);
}

function weekdayLabel(
  timestamp: number,
  style: 'short' | 'long',
  locale?: string,
  timeZone?: string,
): string {
  return formatter(`weekday-${style}`, locale, timeZone, {
    weekday: style,
  }).format(timestamp);
}

function monthDayLabel(
  timestamp: number,
  locale?: string,
  timeZone?: string,
): string {
  return formatter('month-day', locale, timeZone, {
    month: 'short',
    day: 'numeric',
  }).format(timestamp);
}

export function formatClockTime(
  hour: number,
  minute: number,
  locale?: string,
): string {
  return clockLabel(new Date(2000, 0, 15, hour, minute).getTime(), locale);
}

export function formatRunClock(timestamp: number, locale?: string): string {
  if (!Number.isFinite(timestamp)) return '';
  return clockLabel(timestamp, locale);
}

export function formatRunDay(
  timestamp: number,
  now: number,
  locale?: string,
): string {
  if (!Number.isFinite(timestamp)) return '';
  const offset = calendarDayOffset(timestamp, now, undefined);
  if (offset === 0) return 'Today';
  if (offset === -1) return 'Yesterday';
  return formatter('weekday-month-day', locale, undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(timestamp);
}

export function formatRunStarted(
  timestamp: number,
  now: number,
  locale?: string,
): string {
  if (!Number.isFinite(timestamp)) return '';
  const offset = calendarDayOffset(timestamp, now, undefined);
  const clock = clockLabel(timestamp, locale);
  if (offset === 0) return `Today ${clock}`;
  if (offset === -1) return `Yesterday ${clock}`;
  if (offset < -1 && offset > -7) {
    return `${weekdayLabel(timestamp, 'short', locale)} ${clock}`;
  }
  return monthDayLabel(timestamp, locale);
}

export function formatNextRun(
  timestamp: number,
  now: number,
  locale?: string,
  timeZone?: string,
): string {
  if (!Number.isFinite(timestamp)) return '';
  const offset = calendarDayOffset(timestamp, now, timeZone);
  const clock = clockLabel(timestamp, locale, timeZone);
  if (offset === 0) return `Today, ${clock}`;
  if (offset === 1) return `Tomorrow, ${clock}`;
  if (offset > 1 && offset < 7) {
    return `${weekdayLabel(timestamp, 'long', locale, timeZone)}, ${clock}`;
  }
  if (calendarYear(timestamp, timeZone) !== calendarYear(now, timeZone)) {
    const date = formatter('month-day-year', locale, timeZone, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(timestamp);
    return `${date}, ${clock}`;
  }
  return `${monthDayLabel(timestamp, locale, timeZone)}, ${clock}`;
}

export function formatOneTimeTrigger(
  timestamp: number,
  locale?: string,
  timeZone?: string,
): string {
  if (!Number.isFinite(timestamp)) return '';
  return `${monthDayLabel(timestamp, locale, timeZone)} at ${clockLabel(timestamp, locale, timeZone)}`;
}

export function formatRunDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '';
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return `${String(totalSeconds)}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 30) {
    return `${String(totalMinutes)}m ${String(seconds).padStart(2, '0')}s`;
  }
  if (totalMinutes < 60) return `${String(totalMinutes)}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours)}h ${String(minutes).padStart(2, '0')}m`;
}
