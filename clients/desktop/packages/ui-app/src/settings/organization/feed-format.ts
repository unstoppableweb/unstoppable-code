import type { FeedActor } from '@canopy/protocol';
import { formatRelativeTime as formatSharedRelativeTime } from '@canopy/ui-shared/lib';

export function formatRelativeTime(iso: string): string {
  return Number.isNaN(Date.parse(iso)) ? iso : formatSharedRelativeTime(iso);
}

export function formatActor(actor: FeedActor): string {
  const name = actor.displayName?.trim();
  return name && name.length > 0 ? name : 'A teammate';
}

export function formatCostUsd(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value === 0) {
    return '$0.00';
  }
  const digits = value < 1 ? 4 : 2;
  return `$${value.toFixed(digits)}`;
}

export function formatTokens(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value < 1000) {
    return `${value}`;
  }
  if (value < 1_000_000) {
    return `${(value / 1000).toFixed(1)}k`;
  }
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function formatDurationMs(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const totalSec = Math.round(value / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) {
    return sec === 0 ? `${min}m` : `${min}m ${sec}s`;
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin === 0 ? `${hr}h` : `${hr}h ${remMin}m`;
}
