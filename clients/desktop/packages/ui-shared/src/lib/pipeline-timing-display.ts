export const TIMING_NOT_AVAILABLE = 'Not available';

const TIMESTAMP_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
};

let cachedTimestampFormatter: Intl.DateTimeFormat | null = null;
function timestampFormatter(): Intl.DateTimeFormat {
  cachedTimestampFormatter ??= new Intl.DateTimeFormat(
    undefined,
    TIMESTAMP_FORMAT_OPTIONS,
  );
  return cachedTimestampFormatter;
}

export function parseIsoToEpoch(iso: string | undefined): number | null {
  if (!iso) {
    return null;
  }

  const timestamp = Date.parse(iso);
  return Number.isNaN(timestamp) ? null : timestamp;
}

export function formatTimingTimestamp(iso: string | undefined): string {
  const timestamp = parseIsoToEpoch(iso);
  if (timestamp === null) {
    return TIMING_NOT_AVAILABLE;
  }

  return timestampFormatter().format(new Date(timestamp));
}

export interface PipelineElapsedOptions {
  startedAt?: string;
  completedAt?: string;
  pausedAt?: string;
  pausedMs?: number;
  nowMs: number;
  fallbackToNow?: boolean;
}

export function getElapsedMs({
  startedAt,
  completedAt,
  pausedAt,
  pausedMs = 0,
  nowMs,
  fallbackToNow = true,
}: PipelineElapsedOptions): number | null {
  const startedAtMs = parseIsoToEpoch(startedAt);
  if (startedAtMs === null) {
    return null;
  }

  const completedAtMs = parseIsoToEpoch(completedAt);
  const pausedAtMs = parseIsoToEpoch(pausedAt);
  const stoppedAtMs =
    completedAtMs !== null && pausedAtMs !== null
      ? Math.min(completedAtMs, pausedAtMs)
      : (completedAtMs ?? pausedAtMs);
  const endMs = stoppedAtMs ?? (fallbackToNow ? Math.floor(nowMs) : null);

  if (endMs === null || endMs < startedAtMs) {
    return null;
  }

  return Math.max(0, endMs - startedAtMs - Math.max(0, pausedMs));
}

export function formatElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return TIMING_NOT_AVAILABLE;
  }

  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    return `${String(totalSeconds)}s`;
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0
      ? `${String(totalMinutes)}m ${String(seconds)}s`
      : `${String(totalMinutes)}m`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (seconds > 0) {
    return `${String(hours)}h ${String(minutes)}m ${String(seconds)}s`;
  }
  if (minutes > 0) {
    return `${String(hours)}h ${String(minutes)}m`;
  }
  return `${String(hours)}h`;
}
