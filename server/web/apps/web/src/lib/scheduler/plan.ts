/**
 * Which scheduled jobs the self-host scheduler runs, and when (CAN-7962).
 * Pure: it reads only its arguments. See docs/web-scheduled-jobs.md.
 *
 * - `hosted` entries never register; `default` entries do; `optional`
 *   entries register only when their feature is configured.
 * - `CANOPY_SCHEDULE_<JOB_ID>` (the id in upper case, `-` as `_`, matched
 *   exactly as written) overrides a job's schedule: `off` in any letter case,
 *   or a five-field cron expression in the job's own time zone. Values are
 *   trimmed, and an empty value is unset whatever its name.
 * - An invalid value, and any non-empty `CANOPY_SCHEDULE_*` setting that names
 *   no public job (a hosted id included), is an error. Every error is
 *   reported together, naming the setting and never its value.
 * - A schedule for an optional job whose feature is not configured does not
 *   register it; the plan warns instead.
 */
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

/** A job the scheduler runs. */
export interface PlannedJob {
  id: string;
  /** The job's override setting, `CANOPY_SCHEDULE_<JOB_ID>`. */
  setting: string;
  schedule: string;
  timeZone: string;
  timeoutSeconds: number;
  drain: ScheduleDrain | null;
  /** Whether the schedule is the manifest's or the override setting's. */
  source: 'default' | 'override';
}

/** A public job the scheduler does not run, and why. */
export interface SkippedJob {
  id: string;
  setting: string;
  reason: 'off' | 'feature_not_configured';
  /** The feature an optional job is waiting for, else null. */
  feature: ScheduleFeature | null;
}

/** A schedule set for an optional job whose feature is not configured. */
export interface SchedulePlanWarning {
  setting: string;
  job: string;
  feature: ScheduleFeature;
}

/** A setting that stops the scheduler. `reason` never quotes the value. */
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

/**
 * Why `expression` is not a usable schedule in `timeZone`, or null. A valid
 * schedule has five fields, the automation cron grammar, and an upcoming
 * slot in the zone. The message never quotes the expression.
 */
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

/** The plan for `entries` under `env` and the configured `features`. */
export function resolveSchedulePlan(
  entries: readonly ScheduleEntry[],
  env: EnvSource,
  features: ScheduleFeatures,
  now: Date = new Date(),
): SchedulePlanResult {
  // Read by iterating the keys: the names are exact and never computed.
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
