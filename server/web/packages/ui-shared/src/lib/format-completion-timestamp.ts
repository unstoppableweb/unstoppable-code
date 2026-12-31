const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

const weekdayFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
});

const monthDayFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
});

const monthDayYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

export function formatCompletionTimestamp(
  timestamp: number,
  nowMs: number = Date.now(),
): string {
  const diffMs = nowMs - timestamp;
  if (!Number.isFinite(timestamp) || diffMs < 0) {
    return 'just now';
  }

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return 'just now';

  const minutes = Math.floor(seconds / 60);
  if (minutes < 11) return `${minutes}m ago`;

  return formatClockTimestamp(timestamp, nowMs);
}

export function formatClockTimestamp(
  timestamp: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(timestamp)) return '';
  const then = new Date(timestamp);
  const now = new Date(nowMs);
  const startOfDay = (d: Date): number =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(now) - startOfDay(then)) / 86_400_000);

  if (dayDiff <= 0) {
    return timeFormatter.format(timestamp);
  }

  if (dayDiff <= 6) {
    return `${weekdayFormatter.format(timestamp)}, ${timeFormatter.format(timestamp)}`;
  }

  const dateFormatter =
    then.getFullYear() === now.getFullYear()
      ? monthDayFormatter
      : monthDayYearFormatter;
  return `${dateFormatter.format(timestamp)}, ${timeFormatter.format(timestamp)}`;
}

const fullFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export function completionStampTooltip(
  timestamp: number,
  modelLabel?: string,
  nowMs: number = Date.now(),
): string | undefined {
  const label = formatCompletionTimestamp(timestamp, nowMs);
  const showsDate = label.includes(monthDayFormatter.format(timestamp));
  const parts = [
    ...(showsDate ? [] : [fullFormatter.format(timestamp)]),
    ...(modelLabel === undefined ? [] : [modelLabel]),
  ];
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
