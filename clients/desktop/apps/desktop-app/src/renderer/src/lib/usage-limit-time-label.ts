export function formatUsageLimitTimeLabel(
  at: number | string | undefined,
): string | null {
  if (at === undefined || at === 0 || at === '') return null;
  const when = new Date(at);
  if (!Number.isFinite(when.getTime())) return null;
  const sameDay = when.toDateString() === new Date().toDateString();
  return sameDay
    ? when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : when.toLocaleString([], {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      });
}

export function formatUsageLimitCheckTimeLabel(
  at: number | string | undefined,
): string | null {
  if (at === undefined || at === 0 || at === '') return null;
  const when = new Date(at);
  if (!Number.isFinite(when.getTime())) return null;
  return when.toDateString() === new Date().toDateString()
    ? when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : when.toLocaleString([], {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
}
