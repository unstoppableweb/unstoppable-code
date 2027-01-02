import type {
  TelemetryCardUnit,
  TelemetryCostBucket,
  TelemetryImpactBucket,
  TelemetryTimeGranularity,
  TelemetryTokenBucket,
} from '@canopy/protocol/telemetry';
import { compactNumber, formatUsd } from '@canopy/ui-shared/lib';

export { compactNumber, formatUsd };

export const SERIES_PALETTE: readonly string[] = [
  '#6366f1',
  '#22c55e',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#a855f7',
  '#ef4444',
  '#14b8a6',
  '#eab308',
  '#3b82f6',
];

export function seriesColor(index: number): string {
  return SERIES_PALETTE[index % SERIES_PALETTE.length];
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return compactNumber(value, 1);
}

export function formatCount(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return Math.round(value).toLocaleString('en-US');
}

export function formatRate(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return value.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0s';
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${totalSeconds % 60}s`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function formatPercent(numerator: number, denominator: number): string {
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator === 0
  ) {
    return '—';
  }
  return `${Math.round((numerator / denominator) * 100)}%`;
}

export function formatCardValue(
  value: number,
  unit: TelemetryCardUnit,
): string {
  switch (unit) {
    case 'currency':
      return formatUsd(value);
    case 'tokens':
      return formatTokens(value);
    case 'count':
      return formatCount(value);
    default:
      return formatCount(value);
  }
}

export type TrendDirection = 'up' | 'down' | 'flat';

export interface TrendResult {
  deltaPct: number | null;
  direction: TrendDirection;
  label: string;
}

export function computeTrend(
  current: number,
  previous: number | null,
): TrendResult {
  if (previous === null || !Number.isFinite(previous)) {
    return { deltaPct: null, direction: 'flat', label: '—' };
  }
  if (previous === 0) {
    if (current === 0) {
      return { deltaPct: 0, direction: 'flat', label: '0%' };
    }
    return { deltaPct: null, direction: 'up', label: 'New' };
  }
  const deltaPct = ((current - previous) / Math.abs(previous)) * 100;
  const direction: TrendDirection =
    deltaPct > 0.05 ? 'up' : deltaPct < -0.05 ? 'down' : 'flat';
  const sign = deltaPct > 0 ? '+' : '';
  return { deltaPct, direction, label: `${sign}${deltaPct.toFixed(1)}%` };
}

export interface PivotedSeries {
  rows: Array<Record<string, number | string>>;
  keys: string[];
}

export interface BucketGrid {
  startIso: string;
  endIso: string;
  granularity: TelemetryTimeGranularity;
}

const STEP_MS_BY_GRANULARITY: Record<TelemetryTimeGranularity, number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

export function expectedBucketStarts(
  grid: BucketGrid,
  anchorIso: string,
): string[] {
  const step = STEP_MS_BY_GRANULARITY[grid.granularity];
  const startMs = new Date(grid.startIso).getTime();
  const endMs = new Date(grid.endIso).getTime();
  const anchorMs = new Date(anchorIso).getTime();
  if (
    !Number.isFinite(step) ||
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    !Number.isFinite(anchorMs)
  ) {
    return [];
  }
  const offset = (((startMs - anchorMs) % step) + step) % step;
  const first = startMs - offset;
  const starts: string[] = [];
  for (let ms = first; ms < endMs; ms += step) {
    starts.push(new Date(ms).toISOString());
  }
  return starts;
}

export function pivotBuckets<T extends { bucketStartIso: string; key: string }>(
  buckets: readonly T[],
  valueOf: (bucket: T) => number,
  grid?: BucketGrid,
): PivotedSeries {
  const rowByBucket = new Map<string, Record<string, number | string>>();
  const keys: string[] = [];
  const orderedBuckets: string[] = [];

  for (const bucket of buckets) {
    if (!keys.includes(bucket.key)) {
      keys.push(bucket.key);
    }
    let row = rowByBucket.get(bucket.bucketStartIso);
    if (!row) {
      row = { bucket: bucket.bucketStartIso };
      rowByBucket.set(bucket.bucketStartIso, row);
      orderedBuckets.push(bucket.bucketStartIso);
    }
    const existing = row[bucket.key];
    const prior = typeof existing === 'number' ? existing : 0;
    row[bucket.key] = prior + valueOf(bucket);
  }

  if (grid && orderedBuckets.length > 0) {
    const anchorIso = orderedBuckets[0];
    for (const iso of expectedBucketStarts(grid, anchorIso)) {
      if (!rowByBucket.has(iso)) {
        rowByBucket.set(iso, { bucket: iso });
        orderedBuckets.push(iso);
      }
    }
  }

  const rows = orderedBuckets
    .sort((a, b) => a.localeCompare(b))
    .map((bucketStartIso) => {
      const row = rowByBucket.get(bucketStartIso) ?? { bucket: bucketStartIso };
      for (const key of keys) {
        if (typeof row[key] !== 'number') {
          row[key] = 0;
        }
      }
      return row;
    });

  return { rows, keys };
}

export function tokenBucketTotal(bucket: TelemetryTokenBucket): number {
  return (
    bucket.inputTokens +
    bucket.outputTokens +
    bucket.cacheReadInputTokens +
    bucket.cacheCreationInputTokens
  );
}

export function costBucketTotal(bucket: TelemetryCostBucket): number {
  return bucket.totalCostUsd;
}

export function impactBucketTotal(bucket: TelemetryImpactBucket): number {
  return bucket.impactScore;
}

export function formatImpact(value: number): string {
  return Number.isFinite(value) ? compactNumber(value, 1) : '0';
}

export function formatBucketTick(
  iso: string,
  granularity: 'hour' | 'day' | 'week',
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  if (granularity === 'hour') {
    return date.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      timeZone: 'UTC',
    });
  }
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}
