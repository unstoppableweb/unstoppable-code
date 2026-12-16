/**
 * The web app's scheduled jobs (CAN-7962): one checked-in list that the Helm
 * CronJobs are checked against (`pnpm run check:web-schedules`) and that the
 * self-host scheduler (`node dist/scheduler.js`) runs from. See
 * docs/web-scheduled-jobs.md.
 *
 * Data only, with no runtime imports beyond the hosted list, so the check
 * script and esbuild can load it. Every entry declares its public
 * availability:
 *
 * - `default`: the scheduler runs it with no extra configuration.
 * - `optional`: the scheduler runs it only when its feature is configured.
 * - `hosted`: the scheduler never runs it. Hosted entries live in
 *   `schedules.hosted.ts`, so a public export can drop that one file.
 *
 * A new Helm CronJob needs an entry here; the check prints a `hosted` example
 * for one that has none.
 */
import { HOSTED_SCHEDULES } from './schedules.hosted';

/** A configuration an `optional` job needs before the scheduler runs it. */
export type ScheduleFeature =
  | 'billing'
  | 'push'
  | 'digests'
  | 'slack'
  | 'linear-app'
  | 'transcript-storage';

export const SCHEDULE_FEATURES: readonly ScheduleFeature[] = [
  'billing',
  'push',
  'digests',
  'slack',
  'linear-app',
  'transcript-storage',
];

/**
 * What the CronJob runs: an internal route (the part after `/api/internal/`)
 * or a worker bundle (the file under `dist/`). `alternatePaths` are other
 * routes the same CronJob may call, chosen by a chart value.
 */
export type ScheduleTarget =
  | { kind: 'route'; path: string; alternatePaths?: readonly string[] }
  | { kind: 'worker'; bundle: string };

/** Bounds of a job that repeats a call until the work is drained. */
export interface ScheduleDrain {
  maxIterations: number;
  deadlineSeconds?: number;
}

interface ScheduleBase {
  /**
   * The rendered CronJob name without `canopy-web-`. It also gives the Helm
   * values key (camel case plus `Cron`) and the override setting
   * (`CANOPY_SCHEDULE_<ID>`, upper case with underscores).
   */
  id: string;
  /** Five-field cron expression, evaluated in `timeZone`. */
  schedule: string;
  /** IANA time zone. */
  timeZone: string;
  target: ScheduleTarget;
  /** The CronJob's `activeDeadlineSeconds`. */
  timeoutSeconds: number;
  /** Drain bounds; each job's loop lives in its runner (`jobs.ts`). */
  drain?: ScheduleDrain;
}

export type ScheduleEntry = ScheduleBase &
  (
    | { availability: 'default' }
    | { availability: 'optional'; requires: ScheduleFeature }
    | { availability: 'hosted' }
  );

/** The jobs a self-hosted instance may run. */
export const PUBLIC_SCHEDULES = [
  {
    id: 'auth-email',
    schedule: '* * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'email-auth/run-maintenance' },
    timeoutSeconds: 55,
    availability: 'default',
  },
  {
    id: 'external-agent-retention',
    schedule: '17 * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'external-agents/retention' },
    timeoutSeconds: 300,
    availability: 'default',
  },
  {
    id: 'organization-agent-notices',
    schedule: '2-59/5 * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'external-agents/organization-notices' },
    timeoutSeconds: 120,
    availability: 'default',
  },
  {
    id: 'turn-feedback-retention',
    schedule: '17 4 * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'feedback/run-turn-feedback-retention' },
    timeoutSeconds: 120,
    availability: 'default',
  },
  {
    id: 'mcp-connections-refresh',
    schedule: '3-59/5 * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'mcp-connections/refresh' },
    timeoutSeconds: 240,
    availability: 'default',
  },
  {
    id: 'org-project-seeding-refresh',
    schedule: '0 5 * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'org-projects/run-seeding-refresh' },
    timeoutSeconds: 3000,
    drain: { maxIterations: 50 },
    availability: 'default',
  },
  {
    id: 'shared-container-gc',
    schedule: '23 * * * *',
    timeZone: 'Etc/UTC',
    target: {
      kind: 'route',
      path: 'shared-containers/run-artifact-gc',
      alternatePaths: ['shared-containers/prune-owner-departure-notices'],
    },
    timeoutSeconds: 2700,
    drain: { maxIterations: 100, deadlineSeconds: 820 },
    availability: 'default',
  },
  {
    id: 'credit-expiry',
    schedule: '45 9 * * *',
    timeZone: 'America/New_York',
    target: { kind: 'route', path: 'billing/run-credit-expiry' },
    timeoutSeconds: 600,
    drain: { maxIterations: 50 },
    availability: 'optional',
    requires: 'billing',
  },
  {
    id: 'run-attention-sweep',
    schedule: '1-59/5 * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'push/run-attention-sweep' },
    timeoutSeconds: 120,
    availability: 'optional',
    requires: 'push',
  },
  {
    id: 'digest-fanout',
    // Helm builds this from `extraEnv.DIGEST_SEND_HOUR_UTC`, which both
    // overlays set to 13; the check compares the two.
    schedule: '0 13 * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'digests/run-fanout' },
    timeoutSeconds: 3600,
    drain: { maxIterations: 100, deadlineSeconds: 1080 },
    availability: 'optional',
    requires: 'digests',
  },
  {
    id: 'digest-recovery',
    schedule: '* * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'digests/run-recovery' },
    timeoutSeconds: 55,
    availability: 'optional',
    requires: 'digests',
  },
  {
    id: 'slack-event-sweep',
    schedule: '* * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'slack/events/sweep' },
    timeoutSeconds: 55,
    availability: 'optional',
    requires: 'slack',
  },
  {
    id: 'bot-trigger-sweep',
    schedule: '* * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'route', path: 'bot-triggers/sweep' },
    timeoutSeconds: 55,
    availability: 'optional',
    requires: 'linear-app',
  },
  {
    id: 'transcript-archive',
    schedule: '3 * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'worker', bundle: 'transcript-archiver.js' },
    timeoutSeconds: 180,
    availability: 'optional',
    requires: 'transcript-storage',
  },
  {
    id: 'transcript-export',
    schedule: '*/2 * * * *',
    timeZone: 'Etc/UTC',
    target: { kind: 'worker', bundle: 'transcript-export-worker.js' },
    timeoutSeconds: 3600,
    availability: 'optional',
    requires: 'transcript-storage',
  },
] as const satisfies readonly ScheduleEntry[];

/** The id of a job the self-host scheduler can run. */
export type PublicScheduleId = (typeof PUBLIC_SCHEDULES)[number]['id'];

/** Every scheduled job: the public ones, then the hosted ones. */
export const SCHEDULES: readonly ScheduleEntry[] = [
  ...PUBLIC_SCHEDULES,
  ...HOSTED_SCHEDULES,
];

/** `credit-expiry` → `CANOPY_SCHEDULE_CREDIT_EXPIRY`. */
export function scheduleOverrideName(id: string): string {
  return `CANOPY_SCHEDULE_${id.toUpperCase().replace(/-/g, '_')}`;
}

/** `credit-expiry` → `creditExpiryCron`, the job's Helm values key. */
export function scheduleValuesKey(id: string): string {
  return `${id.replace(/-([a-z0-9])/g, (_match: string, next: string) => next.toUpperCase())}Cron`;
}
