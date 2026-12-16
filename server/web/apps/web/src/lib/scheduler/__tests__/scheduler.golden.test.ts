/**
 * @jest-environment node
 */
// The self-host scheduler (CAN-7962): the manifest's rules, the optional
// features, the plan an environment resolves to, the runner's timing, overlap
// and lock rules, and the drain loops of the jobs that repeat a call. See
// docs/web-scheduled-jobs.md.
import { requiredSettings } from '@/lib/config/env';
import {
  resolveScheduleFeatures,
  type ScheduleFeatureProbes,
} from '../features';
import {
  drainJob,
  SCHEDULED_JOBS,
  type DrainPassResult,
  type ScheduledJobContext,
  type ScheduledJobLoader,
  type ScheduledJobOutcome,
  type ScheduledJobRunner,
} from '../jobs';
import {
  resolveSchedulePlan,
  scheduleExpressionError,
  type PlannedJob,
  type SchedulePlan,
  type SchedulePlanResult,
} from '../plan';
import {
  createScheduler,
  type SchedulerLockAttempt,
  type SchedulerLockPort,
  type SchedulerLogger,
} from '../runner';
import {
  PUBLIC_SCHEDULES,
  SCHEDULE_FEATURES,
  SCHEDULES,
  scheduleOverrideName,
  type ScheduleEntry,
  type ScheduleFeature,
} from '../schedules';
import { HOSTED_SCHEDULES } from '../schedules.hosted';

jest.mock('@/lib/billing/credit-expiry-service', () => ({
  runCreditExpirySweep: jest.fn(),
}));
jest.mock('@/lib/digests/fanout-service', () => ({
  runDigestFanout: jest.fn(),
}));
jest.mock('@/lib/tracked-workspaces/organization-project-refresh', () => ({
  runOrganizationProjectRefresh: jest.fn(),
}));
jest.mock('@/lib/shared-containers/artifact-gc-service', () => ({
  runSharedContainerArtifactGc: jest.fn(),
}));
jest.mock('@/lib/shared-containers/owner-departure-service', () => ({
  pruneExpiredOwnerDepartureNotices: jest.fn(),
}));

const KEY_V1 = Buffer.alloc(32, 1).toString('base64');

/** The self-host profile with only its required settings. */
const SELFHOST_MINIMUM: Record<string, string> = {
  CANOPY_WEB_PROFILE: 'selfhost',
  DATABASE_URL: 'postgresql://canopy:sentinel-db-pass@db:5432/canopy',
  BETTER_AUTH_SECRET: 'sentinel-auth-secret',
  BETTER_AUTH_URL: 'https://canopy.example.org',
  AUTH_PASSWORD_PEPPER: 'sentinel-pepper',
  SECRET_ENCRYPTION_KEY_V1: KEY_V1,
};

/** The jobs a self-host install runs with no extra configuration. */
const DEFAULT_JOBS = [
  'auth-email',
  'external-agent-retention',
  'organization-agent-notices',
  'turn-feedback-retention',
  'mcp-connections-refresh',
  'org-project-seeding-refresh',
  'shared-container-gc',
];

const NO_FEATURES: Record<ScheduleFeature, boolean> = {
  billing: false,
  push: false,
  digests: false,
  slack: false,
  'linear-app': false,
  'transcript-storage': false,
};

const OFF_PROBES: ScheduleFeatureProbes = {
  isStripeConfigured: () => false,
  isCreditExpiryDisabled: () => false,
  isPushConfigured: () => false,
  readDigestJobPublisherConfig: () => ({
    enabled: false,
    projectId: '',
    topicName: '',
  }),
  isTranscriptExportStorageConfigured: () => false,
};

function plan(result: SchedulePlanResult): SchedulePlan {
  if (!result.ok) {
    throw new Error(
      `expected a plan, got errors: ${result.errors.map((error) => error.setting).join(', ')}`,
    );
  }
  return result.plan;
}

function ids(jobs: readonly { id: string }[]): string[] {
  return jobs.map((job) => job.id).sort();
}

const publicIds = (): string[] =>
  SCHEDULES.filter((entry) => entry.availability !== 'hosted')
    .map((entry) => entry.id)
    .sort();

describe('the manifest', () => {
  it('gives every entry an availability and a known feature', () => {
    for (const entry of SCHEDULES) {
      expect(['default', 'optional', 'hosted']).toContain(entry.availability);
      if (entry.availability === 'optional') {
        expect(SCHEDULE_FEATURES).toContain(entry.requires);
      }
    }
  });

  it('keeps ids and override names unique and kebab-case', () => {
    const all = SCHEDULES.map((entry) => entry.id);
    expect(new Set(all).size).toBe(all.length);
    for (const id of all) expect(id).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    const names = all.map(scheduleOverrideName);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names)
      expect(name).toMatch(/^CANOPY_SCHEDULE_[A-Z][A-Z0-9_]*$/);
  });

  it('keeps hosted entries in the hosted file and nowhere else', () => {
    for (const entry of HOSTED_SCHEDULES)
      expect(entry.availability).toBe('hosted');
    for (const entry of PUBLIC_SCHEDULES)
      expect(entry.availability).not.toBe('hosted');
    expect(SCHEDULES.map((entry) => entry.id)).toEqual([
      ...PUBLIC_SCHEDULES.map((entry) => entry.id),
      ...HOSTED_SCHEDULES.map((entry) => entry.id),
    ]);
  });

  it('has valid schedules, zones, timeouts and drain bounds', () => {
    for (const entry of SCHEDULES) {
      expect([
        entry.id,
        scheduleExpressionError(entry.schedule, entry.timeZone),
      ]).toEqual([entry.id, null]);
      expect(Number.isSafeInteger(entry.timeoutSeconds)).toBe(true);
      expect(entry.timeoutSeconds).toBeGreaterThan(0);
      for (const bound of [
        entry.drain?.maxIterations,
        entry.drain?.deadlineSeconds,
      ]) {
        if (bound === undefined) continue;
        expect(Number.isSafeInteger(bound)).toBe(true);
        expect(bound).toBeGreaterThan(0);
      }
    }
  });

  it('has a runner for exactly the jobs that are not hosted', () => {
    expect(Object.keys(SCHEDULED_JOBS).sort()).toEqual(publicIds());
  });
});

describe('the features', () => {
  const resolve = (
    probes: Partial<ScheduleFeatureProbes>,
    env: Record<string, string | undefined> = {},
  ): Record<ScheduleFeature, boolean> =>
    resolveScheduleFeatures(env, { ...OFF_PROBES, ...probes });

  it('are all off when nothing is configured', () => {
    expect(resolve({})).toEqual(NO_FEATURES);
  });

  it('turn billing on with Stripe, and off again with the expiry kill switch', () => {
    expect(resolve({ isStripeConfigured: () => true }).billing).toBe(true);
    expect(
      resolve({
        isStripeConfigured: () => true,
        isCreditExpiryDisabled: () => true,
      }).billing,
    ).toBe(false);
  });

  it('turn push on with FCM', () => {
    expect(resolve({ isPushConfigured: () => true }).push).toBe(true);
  });

  it('turn digests on only with publishing enabled, a project and a topic', () => {
    const env = { DIGEST_PUBLISH_ENABLED: 'true' };
    const seen: Record<string, string | undefined>[] = [];
    const digests = (config: {
      enabled: boolean;
      projectId: string;
      topicName: string;
    }) =>
      resolve(
        {
          readDigestJobPublisherConfig: (source) => {
            seen.push(source);
            return config;
          },
        },
        env,
      ).digests;
    expect(digests({ enabled: true, projectId: 'p', topicName: 't' })).toBe(
      true,
    );
    expect(seen[0]).toBe(env);
    expect(digests({ enabled: false, projectId: 'p', topicName: 't' })).toBe(
      false,
    );
    expect(digests({ enabled: true, projectId: '', topicName: 't' })).toBe(
      false,
    );
    expect(digests({ enabled: true, projectId: 'p', topicName: '' })).toBe(
      false,
    );
  });

  it('turn slack on with a signing secret', () => {
    expect(resolve({}, { SLACK_APP_SIGNING_SECRET: 'sentinel' }).slack).toBe(
      true,
    );
    expect(resolve({}, { SLACK_APP_SIGNING_SECRET: '   ' }).slack).toBe(false);
  });

  it('turn the Linear app on with its client id and webhook secret (CAN-10230)', () => {
    const both = { LINEAR_APP_CLIENT_ID: 'id', LINEAR_APP_WEBHOOK_SECRET: 's' };
    expect(resolve({}, both)['linear-app']).toBe(true);
    expect(
      resolve({}, { ...both, LINEAR_APP_WEBHOOK_SECRET: '  ' })['linear-app'],
    ).toBe(false);
    expect(resolve({}, { LINEAR_APP_WEBHOOK_SECRET: 's' })['linear-app']).toBe(
      false,
    );
  });

  it('turn transcript storage on with the archive bucket', () => {
    expect(
      resolve({ isTranscriptExportStorageConfigured: () => true })[
        'transcript-storage'
      ],
    ).toBe(true);
  });
});

describe('the plan', () => {
  it('registers exactly the default jobs for the self-host profile with only its required settings', () => {
    for (const name of requiredSettings('selfhost')) {
      expect(Object.keys(SELFHOST_MINIMUM)).toContain(name);
    }
    const features = resolveScheduleFeatures(SELFHOST_MINIMUM, OFF_PROBES);
    const result = plan(
      resolveSchedulePlan(SCHEDULES, SELFHOST_MINIMUM, features),
    );
    expect(ids(result.jobs)).toEqual([...DEFAULT_JOBS].sort());
    expect(result.jobs.every((job) => job.source === 'default')).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(ids(result.skipped)).toEqual(
      PUBLIC_SCHEDULES.filter((entry) => entry.availability === 'optional')
        .map((entry) => entry.id)
        .sort(),
    );
    expect(
      result.skipped.every((job) => job.reason === 'feature_not_configured'),
    ).toBe(true);
  });

  it('never registers a hosted job', () => {
    const hosted: ScheduleEntry = {
      id: 'synthetic-hosted',
      schedule: '* * * * *',
      timeZone: 'Etc/UTC',
      target: { kind: 'route', path: 'synthetic/hosted' },
      timeoutSeconds: 55,
      availability: 'hosted',
    };
    const result = plan(
      resolveSchedulePlan([...SCHEDULES, hosted], {}, NO_FEATURES),
    );
    expect(ids(result.jobs)).not.toContain('synthetic-hosted');
    for (const entry of HOSTED_SCHEDULES) {
      expect(ids(result.jobs)).not.toContain(entry.id);
    }
  });

  it.each(SCHEDULE_FEATURES)(
    'registers the jobs needing %s only with it',
    (feature) => {
      const needing = PUBLIC_SCHEDULES.filter(
        (entry) =>
          entry.availability === 'optional' && entry.requires === feature,
      ).map((entry) => entry.id);
      expect(needing.length).toBeGreaterThan(0);
      const result = plan(
        resolveSchedulePlan(SCHEDULES, {}, { ...NO_FEATURES, [feature]: true }),
      );
      expect(ids(result.jobs)).toEqual([...DEFAULT_JOBS, ...needing].sort());
    },
  );

  it('applies an override, off in any case, trimmed values and ignores empty ones', () => {
    const result = plan(
      resolveSchedulePlan(
        SCHEDULES,
        {
          CANOPY_SCHEDULE_TURN_FEEDBACK_RETENTION: '*/10 * * * *',
          CANOPY_SCHEDULE_AUTH_EMAIL: 'oFf',
          CANOPY_SCHEDULE_MCP_CONNECTIONS_REFRESH: '  0 6 * * *  ',
          CANOPY_SCHEDULE_EXTERNAL_AGENT_RETENTION: '',
          CANOPY_SCHEDULE_ORGANIZATION_AGENT_NOTICES: '   ',
          CANOPY_SCHEDULE_NOT_A_JOB: ' ',
          // Names match exactly: this is not a schedule setting.
          canopy_schedule_shared_container_gc: 'off',
        },
        NO_FEATURES,
      ),
    );
    const job = (id: string): PlannedJob | undefined =>
      result.jobs.find((candidate) => candidate.id === id);
    expect(job('turn-feedback-retention')).toMatchObject({
      schedule: '*/10 * * * *',
      source: 'override',
      setting: 'CANOPY_SCHEDULE_TURN_FEEDBACK_RETENTION',
    });
    expect(job('auth-email')).toBeUndefined();
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ id: 'auth-email', reason: 'off' }),
    );
    expect(job('mcp-connections-refresh')).toMatchObject({
      schedule: '0 6 * * *',
      source: 'override',
    });
    expect(job('external-agent-retention')).toMatchObject({
      schedule: '17 * * * *',
      source: 'default',
    });
    expect(job('organization-agent-notices')?.source).toBe('default');
    expect(job('shared-container-gc')?.source).toBe('default');
  });

  it('reports every invalid or unknown setting together, naming the setting and never its value', () => {
    const hosted: ScheduleEntry = {
      id: 'synthetic-hosted',
      schedule: '* * * * *',
      timeZone: 'Etc/UTC',
      target: { kind: 'route', path: 'synthetic/hosted' },
      timeoutSeconds: 55,
      availability: 'hosted',
    };
    const env = {
      CANOPY_SCHEDULE_AUTH_EMAIL: 'sentinel-not-a-cron',
      CANOPY_SCHEDULE_DIGEST_RECOVERY: '11 12 13 4 5 6',
      CANOPY_SCHEDULE_NO_SUCH_JOB: '21 22 * * *',
      CANOPY_SCHEDULE_SYNTHETIC_HOSTED: '31 23 * * *',
      CANOPY_SCHEDULE_CREDIT_EXPIRY: '99 * * * *',
    };
    const result = resolveSchedulePlan(
      [...SCHEDULES, hosted],
      env,
      NO_FEATURES,
    );
    if (result.ok) throw new Error('expected errors');
    expect(result.errors.map((error) => error.setting)).toEqual([
      'CANOPY_SCHEDULE_AUTH_EMAIL',
      'CANOPY_SCHEDULE_CREDIT_EXPIRY',
      'CANOPY_SCHEDULE_DIGEST_RECOVERY',
      'CANOPY_SCHEDULE_NO_SUCH_JOB',
      'CANOPY_SCHEDULE_SYNTHETIC_HOSTED',
    ]);
    const serialized = JSON.stringify(result.errors);
    for (const value of Object.values(env)) {
      expect(serialized).not.toContain(value);
    }
    for (const error of result.errors)
      expect(error.reason).not.toMatch(/[0-9*]/);
  });

  it('keeps the entry time zone for an override', () => {
    const result = plan(
      resolveSchedulePlan(
        SCHEDULES,
        { CANOPY_SCHEDULE_CREDIT_EXPIRY: '15 8 * * 1' },
        { ...NO_FEATURES, billing: true },
      ),
    );
    expect(result.jobs.find((job) => job.id === 'credit-expiry')).toMatchObject(
      {
        schedule: '15 8 * * 1',
        timeZone: 'America/New_York',
        source: 'override',
        timeoutSeconds: 600,
        drain: { maxIterations: 50 },
      },
    );
  });

  it('does not enable an optional job without its feature, and warns', () => {
    const result = plan(
      resolveSchedulePlan(
        SCHEDULES,
        { CANOPY_SCHEDULE_CREDIT_EXPIRY: '* * * * *' },
        NO_FEATURES,
      ),
    );
    expect(ids(result.jobs)).not.toContain('credit-expiry');
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        id: 'credit-expiry',
        reason: 'feature_not_configured',
        feature: 'billing',
      }),
    );
    expect(result.warnings).toEqual([
      {
        setting: 'CANOPY_SCHEDULE_CREDIT_EXPIRY',
        job: 'credit-expiry',
        feature: 'billing',
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

interface LogLine {
  level: 'info' | 'warn' | 'error';
  event: string;
  data: Record<string, unknown>;
}

function recordingLogger(): { logger: SchedulerLogger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    logger: {
      info: (event, data) => lines.push({ level: 'info', event, data }),
      warn: (event, data) => lines.push({ level: 'warn', event, data }),
      error: (event, data) => lines.push({ level: 'error', event, data }),
    },
  };
}

interface FakeLock extends SchedulerLockPort {
  held: Set<string>;
  unavailable: boolean;
  acquired: string[];
  released: string[];
}

function fakeLock(): FakeLock {
  const lock: FakeLock = {
    held: new Set(),
    unavailable: false,
    acquired: [],
    released: [],
    tryAcquire: (jobId: string): Promise<SchedulerLockAttempt> => {
      if (lock.unavailable) {
        return Promise.resolve({
          status: 'unavailable',
          error: Object.assign(new Error('sentinel connection detail'), {
            code: 'ECONNREFUSED',
          }),
        });
      }
      if (lock.held.has(jobId)) return Promise.resolve({ status: 'held' });
      lock.held.add(jobId);
      lock.acquired.push(jobId);
      return Promise.resolve({
        status: 'acquired',
        release: () => {
          lock.held.delete(jobId);
          lock.released.push(jobId);
          return Promise.resolve();
        },
      });
    },
  };
  return lock;
}

function plannedJob(overrides: Partial<PlannedJob> = {}): PlannedJob {
  return {
    id: 'every-minute',
    setting: 'CANOPY_SCHEDULE_EVERY_MINUTE',
    schedule: '* * * * *',
    timeZone: 'Etc/UTC',
    timeoutSeconds: 3600,
    drain: null,
    source: 'default',
    ...overrides,
  };
}

interface Deferred {
  promise: Promise<ScheduledJobOutcome>;
  resolve(outcome: ScheduledJobOutcome): void;
}

function deferred(): Deferred {
  let resolve: (outcome: ScheduledJobOutcome) => void = () => undefined;
  const promise = new Promise<ScheduledJobOutcome>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const OK: ScheduledJobOutcome = { ok: true, summary: { processed: 1 } };

describe('the runner', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:30.000Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function setup(
    job: PlannedJob,
    runner: ScheduledJobRunner,
    loaderOverride?: ScheduledJobLoader,
  ) {
    const lock = fakeLock();
    const { logger, lines } = recordingLogger();
    const contexts: ScheduledJobContext[] = [];
    const loader =
      loaderOverride ??
      (() =>
        Promise.resolve((context: ScheduledJobContext) => {
          contexts.push(context);
          return runner(context);
        }));
    const scheduler = createScheduler({
      jobs: [job],
      loaders: { [job.id]: loader },
      lock,
      logger,
      now: () => Date.now(),
    });
    return { scheduler, lock, lines, contexts };
  }

  it('fires on its slot and not at startup', async () => {
    const runner = jest.fn(() => Promise.resolve(OK));
    const { scheduler, lines } = setup(plannedJob(), runner);
    scheduler.start();
    await jest.advanceTimersByTimeAsync(29_000);
    expect(runner).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(lines.map((line) => line.event)).toEqual([
      'scheduler.job_started',
      'scheduler.job_succeeded',
    ]);
    expect(lines[1]?.data).toMatchObject({
      job: 'every-minute',
      summary: { processed: 1 },
    });
    scheduler.stop();
  });

  it('re-arms a timer that wakes early, capped at an hour', async () => {
    const runner = jest.fn(() => Promise.resolve(OK));
    const { scheduler } = setup(plannedJob({ schedule: '0 5 * * *' }), runner);
    const delays = jest.spyOn(globalThis, 'setTimeout');
    scheduler.start();
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(runner).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);
    expect(delays.mock.calls.map((call) => call[1])).toEqual([
      60 * 60_000,
      60 * 60_000,
    ]);
    delays.mockRestore();
    await jest.advanceTimersByTimeAsync(4 * 60 * 60_000 - 30_000 - 1);
    expect(runner).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(runner).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('never fires a slot twice when the clock steps back', async () => {
    const runner = jest.fn(() => Promise.resolve(OK));
    const { scheduler } = setup(plannedJob(), runner);
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(runner).toHaveBeenCalledTimes(1);
    jest.setSystemTime(new Date('2025-12-31T23:59:00.000Z'));
    // The 00:01 slot comes round again on the wall clock; it must not fire.
    await jest.advanceTimersByTimeAsync(120_000);
    expect(runner).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(runner).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('does not overlap itself, and counts the skipped slots', async () => {
    const first = deferred();
    const runner = jest
      .fn<Promise<ScheduledJobOutcome>, [ScheduledJobContext]>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(OK);
    const { scheduler, lines } = setup(plannedJob(), runner);
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(
      lines.filter((line) => line.event === 'scheduler.job_overlap_skipped'),
    ).toHaveLength(1);
    first.resolve(OK);
    await jest.advanceTimersByTimeAsync(0);
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'scheduler.job_overlap_settled',
        data: expect.objectContaining({ job: 'every-minute', skippedSlots: 2 }),
      }),
    );
    await jest.advanceTimersByTimeAsync(60_000);
    expect(runner).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('skips a slot when another holder has the lock', async () => {
    const runner = jest.fn(() => Promise.resolve(OK));
    const { scheduler, lock, lines } = setup(plannedJob(), runner);
    lock.held.add('every-minute');
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(runner).not.toHaveBeenCalled();
    expect(lines.map((line) => line.event)).toContain(
      'scheduler.job_lock_held',
    );
    lock.held.delete('every-minute');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(runner).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('skips a slot when the lock connection is unavailable, logging no message', async () => {
    const runner = jest.fn(() => Promise.resolve(OK));
    const { scheduler, lock, lines } = setup(plannedJob(), runner);
    lock.unavailable = true;
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(runner).not.toHaveBeenCalled();
    const line = lines.find(
      (candidate) => candidate.event === 'scheduler.lock_unavailable',
    );
    expect(line?.data).toMatchObject({
      job: 'every-minute',
      errorCode: 'ECONNREFUSED',
    });
    expect(JSON.stringify(lines)).not.toContain('sentinel');
    lock.unavailable = false;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(runner).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('releases the lock after success, failure and a throw, and keeps running', async () => {
    const runner = jest
      .fn<Promise<ScheduledJobOutcome>, [ScheduledJobContext]>()
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce({ ok: false, reason: 'job_reported_failure' })
      .mockRejectedValueOnce(
        Object.assign(new TypeError('sentinel row data'), { code: 'P2002' }),
      )
      .mockResolvedValue(OK);
    const { scheduler, lock, lines } = setup(plannedJob(), runner);
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000 + 3 * 60_000);
    expect(runner).toHaveBeenCalledTimes(4);
    expect(lock.acquired).toHaveLength(4);
    expect(lock.released).toHaveLength(4);
    const failures = lines.filter(
      (line) => line.event === 'scheduler.job_failed',
    );
    expect(failures.map((line) => line.data.reason)).toEqual([
      'job_reported_failure',
      'threw',
    ]);
    expect(failures[1]?.data).toMatchObject({
      errorName: 'TypeError',
      errorCode: 'P2002',
    });
    expect(failures[1]?.data.durationMs).toEqual(expect.any(Number));
    expect(JSON.stringify(lines)).not.toContain('sentinel');
    scheduler.stop();
  });

  it('treats a rejected loader as a failed run, and later slots still run', async () => {
    const runner = jest.fn(() => Promise.resolve(OK));
    const loader = jest
      .fn<Promise<ScheduledJobRunner>, []>()
      .mockRejectedValueOnce(new Error('sentinel import failure'))
      .mockResolvedValue(runner);
    const { scheduler, lock, lines } = setup(plannedJob(), runner, loader);
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(lines).toContainEqual(
      expect.objectContaining({
        event: 'scheduler.job_failed',
        data: expect.objectContaining({ reason: 'loader_failed' }),
      }),
    );
    expect(lock.released).toEqual(['every-minute']);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(lines)).not.toContain('sentinel');
    scheduler.stop();
  });

  it('aborts a run past its timeout and keeps it marked running until it settles', async () => {
    const run = deferred();
    const runner = jest
      .fn<Promise<ScheduledJobOutcome>, [ScheduledJobContext]>()
      .mockReturnValueOnce(run.promise)
      .mockResolvedValue(OK);
    const { scheduler, lock, lines, contexts } = setup(
      plannedJob({ timeoutSeconds: 90 }),
      runner,
    );
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000);
    const context = contexts[0];
    expect(context?.deadlineAt).toBe(
      Date.parse('2026-01-01T00:01:00.000Z') + 90_000,
    );
    await jest.advanceTimersByTimeAsync(89_999);
    expect(context?.signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(context?.signal.aborted).toBe(true);
    expect(lines.map((line) => line.event)).toContain('scheduler.job_overran');
    expect(scheduler.runningJobs()).toEqual(['every-minute']);
    expect(lock.held.has('every-minute')).toBe(true);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(runner).toHaveBeenCalledTimes(1);
    run.resolve(OK);
    await jest.advanceTimersByTimeAsync(0);
    expect(scheduler.runningJobs()).toEqual([]);
    expect(lock.held.has('every-minute')).toBe(false);
    scheduler.stop();
  });

  it('stop() aborts a running job, and idle() resolves once it settles', async () => {
    const run = deferred();
    const runner = jest
      .fn<Promise<ScheduledJobOutcome>, [ScheduledJobContext]>()
      .mockReturnValueOnce(run.promise);
    const { scheduler, contexts, lock } = setup(plannedJob(), runner);
    scheduler.start();
    await jest.advanceTimersByTimeAsync(30_000);
    scheduler.stop();
    expect(contexts[0]?.signal.aborted).toBe(true);
    let idle = false;
    void scheduler.idle().then(() => {
      idle = true;
    });
    await jest.advanceTimersByTimeAsync(120_000);
    expect(idle).toBe(false);
    expect(runner).toHaveBeenCalledTimes(1);
    run.resolve(OK);
    await jest.advanceTimersByTimeAsync(0);
    expect(idle).toBe(true);
    expect(lock.released).toEqual(['every-minute']);
    expect(jest.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The drain loops
// ---------------------------------------------------------------------------

function jobContext(clock: { now: number } = { now: 0 }, signal?: AbortSignal) {
  return {
    signal: signal ?? new AbortController().signal,
    deadlineAt: clock.now + 3_600_000,
    now: () => clock.now,
  };
}

function passes(
  results: DrainPassResult[],
): jest.Mock<Promise<DrainPassResult>, []> {
  const pass = jest.fn<Promise<DrainPassResult>, []>();
  for (const result of results) pass.mockResolvedValueOnce(result);
  return pass;
}

describe('the drain helper', () => {
  it('stops when there is no more work, summing the counts', async () => {
    const pass = passes([
      { more: true, counts: { processed: 2 } },
      { more: true, counts: { processed: 3 } },
      { more: false, counts: { processed: 1 } },
    ]);
    await expect(
      drainJob(jobContext(), { maxIterations: 10, failAtBound: true }, pass),
    ).resolves.toEqual({
      ok: true,
      summary: {
        passes: 3,
        workRemaining: false,
        aborted: false,
        processed: 6,
      },
    });
  });

  it('stops at the iteration bound, failing only when asked to', async () => {
    const more = (): DrainPassResult => ({ more: true, counts: {} });
    const pass = jest.fn(() => Promise.resolve(more()));
    await expect(
      drainJob(jobContext(), { maxIterations: 4, failAtBound: false }, pass),
    ).resolves.toEqual({
      ok: true,
      summary: { passes: 4, workRemaining: true, aborted: false },
    });
    expect(pass).toHaveBeenCalledTimes(4);
    await expect(
      drainJob(jobContext(), { maxIterations: 4, failAtBound: true }, pass),
    ).resolves.toEqual({ ok: false, reason: 'iteration_bound' });
    expect(pass).toHaveBeenCalledTimes(8);
  });

  it('stops at its deadline', async () => {
    const clock = { now: 0 };
    const pass = jest.fn(() => {
      clock.now += 400_000;
      return Promise.resolve<DrainPassResult>({ more: true, counts: {} });
    });
    await expect(
      drainJob(
        jobContext(clock),
        { maxIterations: 100, deadlineSeconds: 820, failAtBound: false },
        pass,
      ),
    ).resolves.toMatchObject({
      ok: true,
      summary: { passes: 3, workRemaining: true },
    });
  });

  it('stops on abort without failing', async () => {
    const controller = new AbortController();
    const pass = jest.fn(() => {
      if (pass.mock.calls.length === 2) controller.abort();
      return Promise.resolve<DrainPassResult>({ more: true, counts: {} });
    });
    await expect(
      drainJob(
        jobContext({ now: 0 }, controller.signal),
        { maxIterations: 100, failAtBound: true },
        pass,
      ),
    ).resolves.toEqual({
      ok: true,
      summary: { passes: 2, workRemaining: true, aborted: true },
    });
  });

  it('returns a pass failure as the run outcome', async () => {
    const pass = passes([
      { more: true, counts: {} },
      { failed: 'cursor_stalled' },
    ]);
    await expect(
      drainJob(jobContext(), { maxIterations: 10, failAtBound: false }, pass),
    ).resolves.toEqual({ ok: false, reason: 'cursor_stalled' });
  });
});

describe('the drained jobs', () => {
  const service = {
    creditExpiry: jest.requireMock<{ runCreditExpirySweep: jest.Mock }>(
      '@/lib/billing/credit-expiry-service',
    ).runCreditExpirySweep,
    digestFanout: jest.requireMock<{ runDigestFanout: jest.Mock }>(
      '@/lib/digests/fanout-service',
    ).runDigestFanout,
    orgRefresh: jest.requireMock<{ runOrganizationProjectRefresh: jest.Mock }>(
      '@/lib/tracked-workspaces/organization-project-refresh',
    ).runOrganizationProjectRefresh,
    artifactGc: jest.requireMock<{ runSharedContainerArtifactGc: jest.Mock }>(
      '@/lib/shared-containers/artifact-gc-service',
    ).runSharedContainerArtifactGc,
    notices: jest.requireMock<{ pruneExpiredOwnerDepartureNotices: jest.Mock }>(
      '@/lib/shared-containers/owner-departure-service',
    ).pruneExpiredOwnerDepartureNotices,
  };
  const run = async (
    id: keyof typeof SCHEDULED_JOBS,
  ): Promise<ScheduledJobOutcome> => {
    const runner = await SCHEDULED_JOBS[id]();
    return runner(jobContext());
  };

  afterEach(() => {
    jest.resetAllMocks();
    delete process.env.CANOPY_SHARED_CONTAINER_GC_DISABLED;
  });

  it('fails credit-expiry at its iteration bound, as its shell loop does', async () => {
    service.creditExpiry.mockResolvedValue({
      hasMore: true,
      ownersProcessed: 1,
    });
    await expect(run('credit-expiry')).resolves.toEqual({
      ok: false,
      reason: 'iteration_bound',
    });
    expect(service.creditExpiry).toHaveBeenCalledTimes(50);
    expect(service.creditExpiry).toHaveBeenCalledWith({});
  });

  it('ends digest-fanout quietly at its iteration bound', async () => {
    service.digestFanout.mockResolvedValue({ hasMore: true, processed: 1 });
    await expect(run('digest-fanout')).resolves.toMatchObject({
      ok: true,
      summary: { passes: 100, workRemaining: true, processed: 100 },
    });
    expect(service.digestFanout).toHaveBeenCalledWith({
      batchSize: 500,
      budgetMs: 270_000,
    });
  });

  it('follows the organization cursor and fails when it does not advance', async () => {
    const page = (nextCursor: number | null, hasMore: boolean) => ({
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
      added: 0,
      hidden: 0,
      restored: 0,
      hasMore,
      nextCursor,
    });
    service.orgRefresh
      .mockResolvedValueOnce(page(5, true))
      .mockResolvedValueOnce(page(9, true))
      .mockResolvedValueOnce(page(null, false));
    await expect(run('org-project-seeding-refresh')).resolves.toMatchObject({
      ok: true,
      summary: { passes: 3, processed: 3 },
    });
    expect(service.orgRefresh.mock.calls).toEqual([
      [{ afterOrganizationId: 0 }],
      [{ afterOrganizationId: 5 }],
      [{ afterOrganizationId: 9 }],
    ]);
    service.orgRefresh
      .mockResolvedValueOnce(page(5, true))
      .mockResolvedValueOnce(page(5, true));
    await expect(run('org-project-seeding-refresh')).resolves.toEqual({
      ok: false,
      reason: 'cursor_stalled',
    });
    service.orgRefresh.mockResolvedValue(page(null, true));
    await expect(run('org-project-seeding-refresh')).resolves.toEqual({
      ok: false,
      reason: 'cursor_stalled',
    });
  });

  it('fails org-project-seeding-refresh at its iteration bound', async () => {
    let cursor = 0;
    service.orgRefresh.mockImplementation(() => {
      cursor += 1;
      return Promise.resolve({
        processed: 1,
        hasMore: true,
        nextCursor: cursor,
      });
    });
    await expect(run('org-project-seeding-refresh')).resolves.toEqual({
      ok: false,
      reason: 'iteration_bound',
    });
    expect(service.orgRefresh).toHaveBeenCalledTimes(50);
  });

  it('drains shared-container-gc until a pass finds nothing', async () => {
    const result = (examined: number) => ({
      examined,
      referenced: 0,
      deleted: examined,
      failed: 0,
      expiredSessions: 0,
      expiredOwnerDepartureNotices: 0,
      dryRun: false,
    });
    service.artifactGc
      .mockResolvedValueOnce(result(3))
      .mockResolvedValueOnce(result(0));
    await expect(run('shared-container-gc')).resolves.toMatchObject({
      ok: true,
      summary: { passes: 2, workRemaining: false, deleted: 3 },
    });
    expect(service.artifactGc).toHaveBeenCalledWith({
      dryRun: false,
      batchSize: 500,
    });
    expect(service.notices).not.toHaveBeenCalled();
  });

  it.each(['true', '1', 'YES', 'on'])(
    'prunes only the departure notices when the artifact GC is switched off (%s)',
    async (value) => {
      process.env.CANOPY_SHARED_CONTAINER_GC_DISABLED = value;
      service.notices
        .mockResolvedValueOnce({ deleted: 500, hasMore: true })
        .mockResolvedValueOnce({ deleted: 2, hasMore: false });
      await expect(run('shared-container-gc')).resolves.toMatchObject({
        ok: true,
        summary: { passes: 2, deleted: 502 },
      });
      expect(service.notices).toHaveBeenCalledWith({ batchSize: 500 });
      expect(service.artifactGc).not.toHaveBeenCalled();
    },
  );

  it('ends shared-container-gc quietly at its iteration bound', async () => {
    service.artifactGc.mockResolvedValue({
      examined: 1,
      expiredSessions: 0,
      expiredOwnerDepartureNotices: 0,
    });
    await expect(run('shared-container-gc')).resolves.toMatchObject({
      ok: true,
      summary: { passes: 100, workRemaining: true },
    });
  });
});
