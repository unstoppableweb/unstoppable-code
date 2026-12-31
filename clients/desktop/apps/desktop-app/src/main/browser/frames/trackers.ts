import { randomUUID } from 'node:crypto';
import type { ControlHistory } from './model-types';

export {
  isolatedTrackerSource,
  mainWorldTrackerSource,
} from '@canopy/desktop-shared/browser/page-trackers';

export const TRACKER_WORLD_NAME = 'CanopyPageModelTracker';

export interface TrackerAnswer {
  early: boolean;
  statuses: ControlHistory[];
}

export interface TrackerSummary {
  early: boolean;
  remembers: boolean;
}

export function createTrackerKey(): string {
  return `__canopyPageModelTracker_${randomUUID().replace(/-/g, '')}`;
}

export function trackerCallDeclaration(key: string, count: number): string {
  const parameters = Array.from({ length: count }, (_, index) => `e${index}`);
  const list = parameters.join(', ');
  return `function(${list}) { const resolve = this[${JSON.stringify(key)}]; return typeof resolve === 'function' ? resolve(${list}) : undefined; }`;
}

const STATUS_BY_CHARACTER: Record<string, ControlHistory> = {
  '0': 'never',
  '1': 'was',
  '2': 'unknown',
};

export function decodeTrackerSummary(
  value: unknown,
): TrackerSummary | undefined {
  if (typeof value !== 'string' || value.length !== 2) return undefined;
  const flag = value[0];
  const remembers = value[1];
  if (
    (flag !== 'E' && flag !== 'L') ||
    (remembers !== '0' && remembers !== '1')
  )
    return undefined;
  return { early: flag === 'E', remembers: flag === 'E' && remembers === '1' };
}

export function decodeTrackerAnswer(
  value: unknown,
  count: number,
): TrackerAnswer | undefined {
  if (count === 0) return undefined;
  if (typeof value !== 'string' || value.length !== count + 1) return undefined;
  const flag = value[0];
  if (flag !== 'E' && flag !== 'L') return undefined;
  const statuses: ControlHistory[] = [];
  for (const character of value.slice(1)) {
    const status = STATUS_BY_CHARACTER[character];
    if (status === undefined) return undefined;
    statuses.push(flag === 'E' ? status : 'unknown');
  }
  return { early: flag === 'E', statuses };
}
