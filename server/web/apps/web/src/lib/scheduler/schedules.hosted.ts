/**
 * Scheduled jobs that run only on the hosted deployment. The public source
 * ships none, so the self-host scheduler registers only the jobs in
 * `schedules.ts`.
 */
import type { ScheduleEntry } from './schedules';

export const HOSTED_SCHEDULES: readonly ScheduleEntry[] = [];
