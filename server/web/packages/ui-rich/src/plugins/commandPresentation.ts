import type { SlashCommandOption } from '../types';

export const SLASH_RESULT_LIMIT = 8;
export const SLASH_GROUP_LIMIT = 5;

export interface SlashResultLimits {
  total?: number;
  perGroup?: number;
}

export interface LimitedSlashResults<T> {
  visible: T[];
  hiddenCount: number;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

export function limitSlashResults<T>(
  rows: readonly T[],
  groupKey: (row: T) => string,
  limits: SlashResultLimits = {},
): LimitedSlashResults<T> {
  const total = positiveLimit(limits.total, SLASH_RESULT_LIMIT);
  const perGroup = positiveLimit(limits.perGroup, SLASH_GROUP_LIMIT);
  const counts = new Map<string, number>();
  const visible: T[] = [];
  for (const row of rows) {
    if (visible.length >= total) break;
    const key = groupKey(row);
    const count = counts.get(key) ?? 0;
    if (count >= perGroup) continue;
    counts.set(key, count + 1);
    visible.push(row);
  }
  return { visible, hiddenCount: rows.length - visible.length };
}

export {
  groupContiguousRuns,
  type GroupRun as SlashGroupRun,
} from '@canopy/ui-shared/lib/group-runs';

export function slashCommandGroupKey(command: SlashCommandOption): string {
  return command.section === 'available'
    ? 'available'
    : `group:${command.menuGroup ?? ''}`;
}
