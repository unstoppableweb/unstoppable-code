/**
 * The runner for each job the self-host scheduler can run (CAN-7962), keyed
 * by public job id so a public job without a runner fails to compile. Each
 * loader imports its job's module with a literal specifier, so esbuild
 * bundles it and nothing loads until the job first runs. The scheduler bundle
 * golden reads these specifiers. No hosted job's module is imported here.
 *
 * Each runner calls the same function the job's internal route calls. The
 * four drain loops restate the hosted deployment's CronJob loops; keep them
 * in sync. See docs/web-scheduled-jobs.md.
 */
import {
  PUBLIC_SCHEDULES,
  type PublicScheduleId,
  type ScheduleDrain,
  type ScheduleEntry,
} from './schedules';

export interface ScheduledJobContext {
  /** Aborted at the job's timeout or at shutdown; checked between passes. */
  signal: AbortSignal;
  /** Epoch milliseconds: the run's start plus the job's timeout. */
  deadlineAt: number;
  now(): number;
}

/** Fixed codes, never an error message. */
export type ScheduledJobFailureReason =
  | 'iteration_bound'
  | 'cursor_stalled'
  | 'job_reported_failure';

/** Counts and flags only. */
export type ScheduledJobSummary = Readonly<Record<string, number | boolean>>;

export type ScheduledJobOutcome =
  | { ok: true; summary: ScheduledJobSummary }
  | { ok: false; reason: ScheduledJobFailureReason };

export type ScheduledJobRunner = (
  context: ScheduledJobContext,
) => Promise<ScheduledJobOutcome>;

export type ScheduledJobLoader = () => Promise<ScheduledJobRunner>;

/** One pass of a drain loop: whether work remains, and what it did. */
export type DrainPassResult =
  | { more: boolean; counts: Readonly<Record<string, number>> }
  | { failed: ScheduledJobFailureReason };

export interface DrainOptions extends ScheduleDrain {
  /** Whether reaching `maxIterations` with work left fails the run. */
  failAtBound: boolean;
}

/**
 * Repeats `pass` until it reports no more work, `maxIterations` passes have
 * run, `deadlineSeconds` has passed since the first pass, or the signal is
 * aborted. Only a pass failure, or the bound when `failAtBound`, fails the
 * run; an abort ends it quietly, since the runner logs the overrun or the
 * shutdown. The summary sums each pass's counts.
 */
export async function drainJob(
  context: ScheduledJobContext,
  options: DrainOptions,
  pass: () => Promise<DrainPassResult>,
): Promise<ScheduledJobOutcome> {
  const startedAt = context.now();
  const totals: Record<string, number> = {};
  let passes = 0;
  const finish = (
    workRemaining: boolean,
    aborted: boolean,
  ): ScheduledJobOutcome => ({
    ok: true,
    summary: { passes, workRemaining, aborted, ...totals },
  });
  for (;;) {
    if (context.signal.aborted) return finish(true, true);
    if (passes >= options.maxIterations) {
      return options.failAtBound
        ? { ok: false, reason: 'iteration_bound' }
        : finish(true, false);
    }
    if (
      options.deadlineSeconds !== undefined &&
      context.now() - startedAt >= options.deadlineSeconds * 1000
    ) {
      return finish(true, false);
    }
    const result = await pass();
    passes += 1;
    if ('failed' in result) return { ok: false, reason: result.failed };
    for (const [name, count] of Object.entries(result.counts)) {
      totals[name] = (totals[name] ?? 0) + count;
    }
    if (!result.more) return finish(false, false);
  }
}

/**
 * The top-level numbers and booleans of a job's result, with one level of
 * nested objects flattened as `outer.inner`. Strings, which could quote data,
 * are dropped.
 */
export function summaryOf(result: object): ScheduledJobSummary {
  const summary: Record<string, number | boolean> = {};
  for (const [name, field] of Object.entries(result)) {
    const value: unknown = field;
    if (typeof value === 'number' || typeof value === 'boolean') {
      summary[name] = value;
    } else if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      for (const [inner, innerField] of Object.entries(value)) {
        const innerValue: unknown = innerField;
        if (typeof innerValue === 'number' || typeof innerValue === 'boolean') {
          summary[`${name}.${inner}`] = innerValue;
        }
      }
    }
  }
  return summary;
}

/** The numeric fields of a pass result, for {@link drainJob}'s totals. */
function countsOf(
  result: object,
  names: readonly string[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [name, field] of Object.entries(result)) {
    const value: unknown = field;
    if (names.includes(name) && typeof value === 'number') counts[name] = value;
  }
  return counts;
}

/** The drain bounds `schedules.ts` holds for a drained job. */
function drainBounds(id: PublicScheduleId): ScheduleDrain {
  const entry: ScheduleEntry | undefined = PUBLIC_SCHEDULES.find(
    (candidate) => candidate.id === id,
  );
  if (entry?.drain === undefined) {
    throw new Error(`Scheduled job ${id} has no drain bounds in schedules.ts`);
  }
  return entry.drain;
}

const done = (summary: ScheduledJobSummary = {}): ScheduledJobOutcome => ({
  ok: true,
  summary,
});

/** The cursor the Helm loop starts from (`CURSOR=0`). */
const FIRST_ORGANIZATION_CURSOR = 0;
/** The batch the Helm loops post (`{"batchSize":500}`). */
const SWEEP_BATCH_SIZE = 500;
/** The fan-out route's budget when the body names none. */
const DIGEST_FANOUT_BUDGET_MS = 270_000;

export const SCHEDULED_JOBS: Readonly<
  Record<PublicScheduleId, ScheduledJobLoader>
> = {
  'auth-email': async () => {
    const { runEmailAuthMaintenance } = await import('@/lib/auth/maintenance');
    return async () => {
      await runEmailAuthMaintenance();
      return done();
    };
  },
  'external-agent-retention': async () => {
    const { runExternalAgentRetention } =
      await import('@/lib/external-agents/retention');
    return async () =>
      done(summaryOf(await runExternalAgentRetention(new Date())));
  },
  'organization-agent-notices': async () => {
    const { runOrganizationAgentNotices } =
      await import('@/lib/external-agents/organization-notices');
    return async () =>
      done(summaryOf(await runOrganizationAgentNotices(new Date())));
  },
  'turn-feedback-retention': async () => {
    const { runTurnFeedbackRetention } =
      await import('@/lib/feedback/turn-feedback-service');
    return async () => {
      const result = await runTurnFeedbackRetention();
      if (!result.ok) return { ok: false, reason: 'job_reported_failure' };
      return done({ scrubbed: result.scrubbed, hasMore: result.hasMore });
    };
  },
  'mcp-connections-refresh': async () => {
    const { runMcpConnectionsRefresh } =
      await import('@/lib/mcp-connections/refresh-run');
    return async () => done(summaryOf(await runMcpConnectionsRefresh()));
  },
  'org-project-seeding-refresh': async () => {
    const { runOrganizationProjectRefresh } =
      await import('@/lib/tracked-workspaces/organization-project-refresh');
    return (context) => {
      let cursor = FIRST_ORGANIZATION_CURSOR;
      return drainJob(
        context,
        { ...drainBounds('org-project-seeding-refresh'), failAtBound: true },
        async () => {
          const result = await runOrganizationProjectRefresh({
            afterOrganizationId: cursor,
          });
          const counts = countsOf(result, [
            'processed',
            'succeeded',
            'failed',
            'skipped',
            'added',
            'hidden',
            'restored',
          ]);
          if (!result.hasMore) return { more: false, counts };
          if (result.nextCursor === null || result.nextCursor <= cursor) {
            return { failed: 'cursor_stalled' };
          }
          cursor = result.nextCursor;
          return { more: true, counts };
        },
      );
    };
  },
  'shared-container-gc': async () => {
    const [
      { runSharedContainerArtifactGc },
      { pruneExpiredOwnerDepartureNotices },
      { isSharedContainerGcDisabled },
    ] = await Promise.all([
      import('@/lib/shared-containers/artifact-gc-service'),
      import('@/lib/shared-containers/owner-departure-service'),
      import('@/lib/shared-containers/publication-config'),
    ]);
    return (context) => {
      const options = {
        ...drainBounds('shared-container-gc'),
        failAtBound: false,
      };
      // The artifact GC route does nothing when switched off; the scheduler
      // still prunes the departure notices, which hold no storage objects.
      if (isSharedContainerGcDisabled()) {
        return drainJob(context, options, async () => {
          const result = await pruneExpiredOwnerDepartureNotices({
            batchSize: SWEEP_BATCH_SIZE,
          });
          return {
            more: result.hasMore,
            counts: countsOf(result, ['deleted']),
          };
        });
      }
      return drainJob(context, options, async () => {
        const result = await runSharedContainerArtifactGc({
          dryRun: false,
          batchSize: SWEEP_BATCH_SIZE,
        });
        return {
          more:
            result.examined !== 0 ||
            result.expiredSessions !== 0 ||
            result.expiredOwnerDepartureNotices !== 0 ||
            result.retiredContainers > 0,
          counts: countsOf(result, [
            'examined',
            'referenced',
            'deleted',
            'failed',
            'expiredSessions',
            'expiredOwnerDepartureNotices',
            'retiredContainers',
          ]),
        };
      });
    };
  },
  'credit-expiry': async () => {
    const { runCreditExpirySweep } =
      await import('@/lib/billing/credit-expiry-service');
    return (context) =>
      drainJob(
        context,
        { ...drainBounds('credit-expiry'), failAtBound: true },
        async () => {
          const result = await runCreditExpirySweep({});
          return {
            more: result.hasMore,
            counts: countsOf(result, [
              'warningLotsProcessed',
              'ownersProcessed',
              'ownersExpired',
              'creditsExpired',
              'noop',
              'skipped',
            ]),
          };
        },
      );
  },
  'run-attention-sweep': async () => {
    const { runCompletedRunSweep } =
      await import('@/lib/push/completed-run-sweep');
    return async () => done(summaryOf(await runCompletedRunSweep()));
  },
  'digest-fanout': async () => {
    const { runDigestFanout } = await import('@/lib/digests/fanout-service');
    return (context) =>
      drainJob(
        context,
        { ...drainBounds('digest-fanout'), failAtBound: false },
        async () => {
          const result = await runDigestFanout({
            batchSize: SWEEP_BATCH_SIZE,
            budgetMs: DIGEST_FANOUT_BUDGET_MS,
          });
          return {
            more: result.hasMore,
            counts: countsOf(result, ['processed', 'published', 'reconciled']),
          };
        },
      );
  },
  'digest-recovery': async () => {
    const { runDigestRecoveryPasses } =
      await import('@/lib/digests/digest-recovery-service');
    return async () => done(summaryOf(await runDigestRecoveryPasses()));
  },
  'slack-event-sweep': async () => {
    const { runSlackEventSweepPasses } =
      await import('@/lib/slack/event-sweep');
    return async () => done(summaryOf(await runSlackEventSweepPasses()));
  },
  'bot-trigger-sweep': async () => {
    const { runBotTriggerOutboxSweep } =
      await import('@/lib/linear-app/delivery');
    return async () => done(summaryOf(await runBotTriggerOutboxSweep()));
  },
  // The transcript runners call `run*`, never `main`, so a run neither
  // disconnects the shared Prisma client nor sets the process exit code.
  'transcript-archive': async () => {
    const { runTranscriptArchiver } =
      await import('@/worker/transcript-archiver');
    return async () => {
      const result = await runTranscriptArchiver(process.env, Date.now);
      // The condition the archiver's own `main` exits 1 on.
      if (
        result.error !== null ||
        (result.processed === 0 && result.failedSessions > 0)
      ) {
        return { ok: false, reason: 'job_reported_failure' };
      }
      return done(summaryOf(result));
    };
  },
  'transcript-export': async () => {
    const { runTranscriptExportWorker } =
      await import('@/worker/transcript-export-worker');
    return async () => {
      const result = await runTranscriptExportWorker(process.env, Date.now);
      if (result.error !== null) {
        return { ok: false, reason: 'job_reported_failure' };
      }
      return done({ ...summaryOf(result), outcomes: result.outcomes.length });
    };
  },
};
