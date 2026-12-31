import { automationCronExpressionError } from '@canopy/protocol/automations';
import type { EnvSource } from '@/lib/config/env';
import { nextCronSlot } from '@/lib/web-core/pipeline-schedule-clock';
import type { ScheduleFeatures } from './features';
import {
  scheduleOverrideName,
  type ScheduleDrain,
  type ScheduleEntry,
  type ScheduleFeature,
} from './schedules';

export const SCHEDULE_SETTING_PREFIX = 'CANOPY_SCHEDULE_';

export interface PlannedJob {
  id: string;
  setting: string;
  schedule: string;
  timeZone: string;
  timeoutSeconds: number;
  drain: ScheduleDrain | null;
  source: 'default' | 'override';
}

export interface SkippedJob {
  id: string;
  setting: string;
  reason: 'off' | 'feature_not_configured';
  feature: ScheduleFeature | null;
}

export interface SchedulePlanWarning {
  setting: string;
  job: string;
  feature: ScheduleFeature;
}

export interface SchedulePlanError {
  setting: string;
  reason: string;
}

export interface SchedulePlan {
  jobs: readonly PlannedJob[];
  skipped: readonly SkippedJob[];
  warnings: readonly SchedulePlanWarning[];
}

export type SchedulePlanResult =
  | { ok: true; plan: SchedulePlan }
  | { ok: false; errors: readonly SchedulePlanError[] };

export function scheduleExpressionError(
  expression: string,
  timeZone: string,
  now: Date = new Date(),
): string | null {
  if (expression.trim().split(/\s+/).filter(Boolean).length !== 5) {
    return 'must be off or a cron expression with five fields';
  }
  if (automationCronExpressionError(expression) !== null) {
    return 'is not a valid cron expression';
  }
  if (!isTimeZone(timeZone))
    return 'belongs to a job whose time zone is invalid';
  if (nextCronSlot(expression.trim(), timeZone, now) === null) {
    return 'never matches a time in its job time zone';
  }
  return null;
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function resolveSchedulePlan(
  entries: readonly ScheduleEntry[],
  env: EnvSource,
  features: ScheduleFeatures,
  now: Date = new Date(),
): SchedulePlanResult {
  const settings = new Map<string, string>();
  for (const [name, raw] of Object.entries(env)) {
    if (!name.startsWith(SCHEDULE_SETTING_PREFIX)) continue;
    const value = raw?.trim() ?? '';
    if (value !== '') settings.set(name, value);
  }

  const runnable = entries.filter((entry) => entry.availability !== 'hosted');
  const known = new Set(
    runnable.map((entry) => scheduleOverrideName(entry.id)),
  );
  const errors: SchedulePlanError[] = [];
  for (const name of settings.keys()) {
    if (!known.has(name)) {
      errors.push({
        setting: name,
        reason: 'names no job the scheduler runs',
      });
    }
  }

  const jobs: PlannedJob[] = [];
  const skipped: SkippedJob[] = [];
  const warnings: SchedulePlanWarning[] = [];
  for (const entry of runnable) {
    const setting = scheduleOverrideName(entry.id);
    const feature = entry.availability === 'optional' ? entry.requires : null;
    const configured = feature === null || features[feature];
    const value = settings.get(setting);
    if (value !== undefined && value.toLowerCase() === 'off') {
      skipped.push({ id: entry.id, setting, reason: 'off', feature });
      continue;
    }
    if (value !== undefined) {
      const problem = scheduleExpressionError(value, entry.timeZone, now);
      if (problem !== null) {
        errors.push({ setting, reason: problem });
        continue;
      }
    }
    if (!configured) {
      skipped.push({
        id: entry.id,
        setting,
        reason: 'feature_not_configured',
        feature,
      });
      if (value !== undefined && feature !== null) {
        warnings.push({ setting, job: entry.id, feature });
      }
      continue;
    }
    jobs.push({
      id: entry.id,
      setting,
      schedule: value ?? entry.schedule,
      timeZone: entry.timeZone,
      timeoutSeconds: entry.timeoutSeconds,
      drain: entry.drain ?? null,
      source: value === undefined ? 'default' : 'override',
    });
  }

  if (errors.length > 0) {
    errors.sort((left, right) =>
      left.setting < right.setting ? -1 : left.setting > right.setting ? 1 : 0,
    );
    return { ok: false, errors };
  }
  return { ok: true, plan: { jobs, skipped, warnings } };
}
