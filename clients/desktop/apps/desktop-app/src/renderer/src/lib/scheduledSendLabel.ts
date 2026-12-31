const DAY_MS = 24 * 60 * 60 * 1000;

const WEEKDAY_HORIZON_DAYS = 6;

function startOfLocalDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

export function formatScheduledSendLabel(
  runAt: Date,
  now: Date = new Date(),
  locale?: string,
): string {
  const time = runAt.toLocaleTimeString(locale, {
    hour: 'numeric',
    minute: '2-digit',
  });
  const days = Math.round(
    (startOfLocalDay(runAt) - startOfLocalDay(now)) / DAY_MS,
  );
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Tomorrow ${time}`;
  if (days > 1 && days <= WEEKDAY_HORIZON_DAYS) {
    return `${runAt.toLocaleDateString(locale, { weekday: 'short' })} ${time}`;
  }
  const day = runAt.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    ...(runAt.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  return `${day}, ${time}`;
}

export function formatScheduledSendFullLabel(
  runAt: Date,
  locale?: string,
): string {
  return runAt.toLocaleString(locale, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatScheduledSendCompactLabel(
  runAt: Date,
  now: Date = new Date(),
  locale?: string,
): string {
  const days = Math.round(
    (startOfLocalDay(runAt) - startOfLocalDay(now)) / DAY_MS,
  );
  if (days === 0 || days === 1) {
    return runAt.toLocaleTimeString(locale, {
      hour: 'numeric',
      minute: '2-digit',
    });
  }
  if (days > 1 && days <= WEEKDAY_HORIZON_DAYS) {
    return runAt.toLocaleDateString(locale, { weekday: 'short' });
  }
  return runAt.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    ...(runAt.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}
