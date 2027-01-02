export function formatRelativeTime(
  timestamp: string | number | undefined,
  now: number = Date.now(),
): string {
  if (timestamp === undefined) {
    return 'just now';
  }
  const then =
    typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime();
  const diffMs = now - then;

  if (!Number.isFinite(then) || diffMs < 0) {
    return 'just now';
  }

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatCompactAge(
  timestamp: string | number,
  now: number,
): string {
  const then =
    typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime();
  const diffMs = now - then;
  if (!Number.isFinite(then) || diffMs < 60_000) return '1m';

  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}
