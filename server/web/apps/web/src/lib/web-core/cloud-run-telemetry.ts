// ---------------------------------------------------------------------------
// What the cloud run supervisor tells on-call (CAN-6918, plan CP-54).
//
// The web app has no metrics client: what production watches is its
// structured logs, which GCP Logging turns into log-based metrics and alerts
// (`infrastructure/{staging,production}/apps/observability`). So this module
// is a log contract. Each event is one snake_case message with flat fields,
// shaped like Core's `agent_task_sandbox_*` keepalive and warning logs, and
// one that should page someone carries `alert: true`, as Core's do.
//
// One id finds a run everywhere: `runId`, the run's operation id. Core
// records the same id on the run's sandboxes and RUN leases, and logs it on
// their events, so `jsonPayload.runId="<id>"` returns the web core's, the
// supervisor's and Core's lines for the run. The runner's own stdout stays
// in its sandbox (Core keeps the process's log); what the web core sees of
// the runner (attach, heartbeat, event lag) is logged here under the run's
// id.
//
// Event lag is measured at the web core, from an item's receipt to its
// durable record: items carry no runner timestamp, and a sandbox's clock may
// be minutes off (`CLOUD_RUN_PROCESS_CLOCK_SLACK_MS`).
//
// `docs/pipelines-cloud-runbook.md` names the queries and alerts built on
// these events; the golden pins the names and fields they filter on.
// ---------------------------------------------------------------------------

import type { CloudRunSupervisorLeases } from './cloud-run-supervisor';
import type {
  CloudRunActionOutcome,
  CloudRunSupervisionPhase,
} from './cloud-run-supervision';

/** Every event this module writes, by the name GCP Logging filters on. */
export const CLOUD_RUN_TELEMETRY_EVENTS = Object.freeze({
  leaseGranted: 'cloud_run_lease_granted',
  leaseGrantFailed: 'cloud_run_lease_grant_failed',
  leaseRenewed: 'cloud_run_lease_renewed',
  /** The epoch ended or was superseded under the renewal: fenced. */
  leaseRenewalRejected: 'cloud_run_lease_renewal_rejected',
  /** A renewal that failed and is retried. */
  leaseRenewalFailed: 'cloud_run_lease_renewal_failed',
  /** Renewals keep failing and the lease ends soon: pages. */
  leaseExpiryWarning: 'cloud_run_lease_expiry_warning',
  leaseReleased: 'cloud_run_lease_released',
  leaseReleaseFailed: 'cloud_run_lease_release_failed',
  /** One window of the supervisor loop's own counters. */
  supervisorMetrics: 'cloud_run_supervisor_metrics',
  /** What the supervision table holds, across every worker. */
  supervisorCensus: 'cloud_run_supervisor_census',
  runnerAttached: 'cloud_run_runner_attached',
  /** One probe of a launched incarnation's runner. */
  runnerHeartbeat: 'cloud_run_runner_heartbeat',
  /** Probes kept failing past the threshold: pages. */
  runnerHeartbeatMissed: 'cloud_run_runner_heartbeat_missed',
  telemetryLoopError: 'cloud_run_telemetry_loop_error',
});

/** How often the metrics, census and heartbeats are written. */
export const CLOUD_RUN_TELEMETRY_INTERVAL_MS = 60_000;

/**
 * How close to its end a lease whose renewals keep failing pages someone:
 * half the five-minute TTL, which leaves the supervisor's own one-minute
 * safety margin (`CLOUD_RUN_LEASE_SAFETY_MS`) after it.
 */
export const CLOUD_RUN_LEASE_ALERT_LEAD_MS = 150_000;

/**
 * Missed heartbeats in a row before one pages: three minutes at the
 * interval. A relay reconnect is routine (REG-3141) and takes well under a
 * probe, so only a runner gone for minutes reaches it.
 */
export const CLOUD_RUN_HEARTBEAT_MISS_ALERT_COUNT = 3;

/** How long a heartbeat probe waits for the runner. */
export const CLOUD_RUN_HEARTBEAT_TIMEOUT_MS = 10_000;

export type CloudRunTelemetryLevel = 'info' | 'warn' | 'error';

export type CloudRunTelemetryLog = (
  level: CloudRunTelemetryLevel,
  event: string,
  data: Record<string, unknown>,
) => void;

/** The fields that name one incarnation in every event. */
export function cloudRunLogFields(ref: {
  readonly operationId: string;
  readonly incarnation: number;
  readonly incarnationId?: string;
}): Record<string, unknown> {
  return {
    runId: ref.operationId,
    operationId: ref.operationId,
    incarnation: ref.incarnation,
    leaseEpoch: ref.incarnation,
    ...(ref.incarnationId === undefined
      ? {}
      : { incarnationId: ref.incarnationId }),
  };
}

/**
 * A logger whose every line about a run carries its `runId`: the run's
 * `operationId`, which the supervisor's modules already log, copied under
 * the name Core logs it by.
 */
export function withCloudRunId<
  Logger extends {
    debug(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
  },
>(logger: Logger): Pick<Logger, 'debug' | 'info' | 'warn' | 'error'> {
  const tagged = (
    meta: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined =>
    meta !== undefined &&
    typeof meta.operationId === 'string' &&
    meta.runId === undefined
      ? { runId: meta.operationId, ...meta }
      : meta;
  return {
    debug: (message, meta) => logger.debug(message, tagged(meta)),
    info: (message, meta) => logger.info(message, tagged(meta)),
    warn: (message, meta) => logger.warn(message, tagged(meta)),
    error: (message, meta) => logger.error(message, tagged(meta)),
  };
}

function outcomeError(
  outcome: Extract<CloudRunActionOutcome, { ok: false }>,
): Record<string, unknown> {
  // Only the class and a bounded message: a Core or database error text
  // never carries a secret, but its size is not ours to choose. Never under
  // `message`: Winston appends a `message` field to the line's message, which
  // would change the event name the metrics filter on.
  return {
    error: outcome.error,
    errorMessage: outcome.message.slice(0, 256),
  };
}

/** How long past its end an epoch's expiry is kept, for a late failure. */
const LEASE_EXPIRY_KEPT_MS = 10 * 60_000;

/**
 * The supervisor's lease port, with each grant, renewal and release logged.
 * A renewal that fails while the lease's last known end is within
 * `CLOUD_RUN_LEASE_ALERT_LEAD_MS` writes the expiry warning once per epoch.
 * The end is the later of the last one this worker saw and the lease's
 * persisted end (`expiryOf`), which another worker's renewal may have moved.
 */
export function withCloudRunLeaseEvents(
  leases: CloudRunSupervisorLeases,
  input: {
    readonly log: CloudRunTelemetryLog;
    readonly now: () => Date;
    /** The epoch's persisted lease end; null when unknown. */
    readonly expiryOf?: (
      ref: Parameters<CloudRunSupervisorLeases['renew']>[0],
    ) => Promise<Date | null>;
  },
): CloudRunSupervisorLeases {
  const { log, now } = input;
  const E = CLOUD_RUN_TELEMETRY_EVENTS;
  /** The last known end of each live epoch, by incarnation id. */
  const expiries = new Map<string, number>();
  /** Epochs whose expiry warning was written. */
  const warned = new Set<string>();
  /** Drops epochs long past their end: ones another worker ended. */
  const prune = (): void => {
    const before = now().getTime() - LEASE_EXPIRY_KEPT_MS;
    for (const [key, expiresAt] of expiries)
      if (expiresAt < before) {
        expiries.delete(key);
        warned.delete(key);
      }
  };
  const remember = (key: string, outcome: CloudRunActionOutcome): void => {
    if (outcome.ok && outcome.leaseExpiresAt !== undefined) {
      expiries.set(key, outcome.leaseExpiresAt.getTime());
      warned.delete(key);
    }
  };
  /**
   * The latest end known for the epoch: the lease's persisted end when it
   * reads, since another worker may have renewed it since this one did (a
   * run's steps move between workers until its runner launches), else the
   * last end this worker saw.
   */
  const knownExpiry = async (
    ref: Parameters<CloudRunSupervisorLeases['renew']>[0],
  ): Promise<number | undefined> => {
    const known = expiries.get(ref.incarnationId);
    if (input.expiryOf === undefined) return known;
    const persisted = await input.expiryOf(ref).catch(() => null);
    if (persisted === null) return known;
    const latest = Math.max(known ?? 0, persisted.getTime());
    // A lease another worker moved on may warn again once it nears its end.
    if (known !== undefined && latest > known) warned.delete(ref.incarnationId);
    expiries.set(ref.incarnationId, latest);
    return latest;
  };
  return {
    async begin(operationId, incarnation) {
      const outcome = await leases.begin(operationId, incarnation);
      const fields = cloudRunLogFields({ operationId, incarnation });
      if (outcome.ok) {
        if (outcome.incarnationId !== undefined)
          remember(outcome.incarnationId, outcome);
        log('info', E.leaseGranted, {
          ...fields,
          ...(outcome.incarnationId === undefined
            ? {}
            : { incarnationId: outcome.incarnationId }),
          ...(outcome.leaseExpiresAt === undefined
            ? {}
            : { expiresAt: outcome.leaseExpiresAt.getTime() }),
        });
      } else
        log('warn', E.leaseGrantFailed, {
          ...fields,
          ...outcomeError(outcome),
        });
      return outcome;
    },

    async renew(ref) {
      prune();
      const outcome = await leases.renew(ref);
      const fields = cloudRunLogFields(ref);
      if (outcome.ok) {
        remember(ref.incarnationId, outcome);
        log('info', E.leaseRenewed, {
          ...fields,
          ...(outcome.leaseExpiresAt === undefined
            ? {}
            : { expiresAt: outcome.leaseExpiresAt.getTime() }),
        });
        return outcome;
      }
      if (outcome.error === 'lease_lost') {
        expiries.delete(ref.incarnationId);
        log('warn', E.leaseRenewalRejected, {
          ...fields,
          ...outcomeError(outcome),
        });
        return outcome;
      }
      const expiresAt = await knownExpiry(ref);
      const msUntilExpiry =
        expiresAt === undefined ? null : expiresAt - now().getTime();
      log('warn', E.leaseRenewalFailed, {
        ...fields,
        ...outcomeError(outcome),
        ...(expiresAt === undefined ? {} : { expiresAt, msUntilExpiry }),
      });
      if (
        msUntilExpiry !== null &&
        msUntilExpiry <= CLOUD_RUN_LEASE_ALERT_LEAD_MS &&
        !warned.has(ref.incarnationId)
      ) {
        warned.add(ref.incarnationId);
        log('error', E.leaseExpiryWarning, {
          alert: true,
          ...fields,
          expiresAt,
          msUntilExpiry,
        });
      }
      return outcome;
    },

    async end(ref, reason) {
      const outcome = await leases.end(ref, reason);
      const fields = cloudRunLogFields(ref);
      if (outcome.ok) {
        expiries.delete(ref.incarnationId);
        warned.delete(ref.incarnationId);
        log('info', E.leaseReleased, { ...fields, reason });
      } else
        log('warn', E.leaseReleaseFailed, {
          ...fields,
          reason,
          ...outcomeError(outcome),
        });
      return outcome;
    },
  };
}

/** One window of the supervisor loop's counters. */
export interface CloudRunSupervisorMetrics {
  /** Records one tick of the loop: how long it took and what it started. */
  tick(input: { readonly durationMs: number; readonly started: number }): void;
  /** Records one supervisor log line (`cloud_run_supervisor.*`). */
  observe(event: string, data: Record<string, unknown>): void;
  /** Records a loop that threw. */
  loopError(loop: string): void;
  /** Writes the window and starts the next. */
  flush(input: { readonly followedRuns: number }): void;
}

const SUPERVISOR_ACTION_EVENT = 'cloud_run_supervisor.action';
const SUPERVISOR_STEP_FAILED_EVENT = 'cloud_run_supervisor.step_failed';

export function createCloudRunSupervisorMetrics(input: {
  readonly log: CloudRunTelemetryLog;
  readonly workerId: string;
  readonly now: () => Date;
}): CloudRunSupervisorMetrics {
  let windowStart = input.now().getTime();
  let ticks = 0;
  let tickMsMax = 0;
  let tickMsTotal = 0;
  let stepsStarted = 0;
  let actions = 0;
  let actionsFailed = 0;
  let stepFailures = 0;
  const failedByError = new Map<string, number>();
  const actionsByKind = new Map<string, number>();
  const loopErrors = new Map<string, number>();
  const bump = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  return {
    tick({ durationMs, started }) {
      ticks += 1;
      tickMsTotal += durationMs;
      tickMsMax = Math.max(tickMsMax, durationMs);
      stepsStarted += started;
    },
    observe(event, data) {
      if (event === SUPERVISOR_STEP_FAILED_EVENT) {
        stepFailures += 1;
        return;
      }
      if (event !== SUPERVISOR_ACTION_EVENT) return;
      actions += 1;
      if (typeof data.action === 'string') bump(actionsByKind, data.action);
      if (data.ok === false) {
        actionsFailed += 1;
        bump(
          failedByError,
          typeof data.error === 'string' ? data.error : 'unknown',
        );
      }
    },
    loopError(loop) {
      bump(loopErrors, loop);
    },
    flush({ followedRuns }) {
      const at = input.now().getTime();
      input.log('info', CLOUD_RUN_TELEMETRY_EVENTS.supervisorMetrics, {
        workerId: input.workerId,
        windowMs: at - windowStart,
        ticks,
        tickMsMax,
        tickMsMean: ticks === 0 ? 0 : Math.round(tickMsTotal / ticks),
        stepsStarted,
        followedRuns,
        actions,
        actionsFailed,
        stepFailures,
        actionsByKind: Object.fromEntries(actionsByKind),
        failedByError: Object.fromEntries(failedByError),
        loopErrors: Object.fromEntries(loopErrors),
        loopErrorCount: [...loopErrors.values()].reduce((a, b) => a + b, 0),
      });
      windowStart = at;
      ticks = 0;
      tickMsMax = 0;
      tickMsTotal = 0;
      stepsStarted = 0;
      actions = 0;
      actionsFailed = 0;
      stepFailures = 0;
      failedByError.clear();
      actionsByKind.clear();
      loopErrors.clear();
    },
  };
}

/** What the supervision table holds for one phase. */
export interface CloudRunSupervisionCensusRow {
  readonly phase: CloudRunSupervisionPhase;
  readonly runs: number;
  /** Claimed by a worker now. */
  readonly claimed: number;
  /** Due more than a minute ago and unclaimed: the supervisor lags. */
  readonly overdue: number;
  /** How long the most overdue unclaimed run has been due; 0 for none. */
  readonly maxDueLagMs: number;
  /** The age of the oldest run in the phase. */
  readonly oldestMs: number;
}

export interface CloudRunSupervisionCensus {
  readonly phases: readonly CloudRunSupervisionCensusRow[];
  /** Cloud runs waiting for admission (behind a cap or the pool). */
  readonly queuedRuns: number;
  readonly oldestQueuedMs: number;
  /** Admitted live runs with no supervision row yet. */
  readonly unsupervisedRuns: number;
}

/** Writes the census: totals, and each phase as its own fields. */
export function logCloudRunSupervisionCensus(
  log: CloudRunTelemetryLog,
  census: CloudRunSupervisionCensus,
): void {
  const byPhase: Record<string, unknown> = {};
  let runs = 0;
  let overdue = 0;
  let maxDueLagMs = 0;
  for (const row of census.phases) {
    runs += row.runs;
    overdue += row.overdue;
    maxDueLagMs = Math.max(maxDueLagMs, row.maxDueLagMs);
    byPhase[row.phase] = {
      runs: row.runs,
      claimed: row.claimed,
      overdue: row.overdue,
      maxDueLagMs: row.maxDueLagMs,
      oldestMs: row.oldestMs,
    };
  }
  log('info', CLOUD_RUN_TELEMETRY_EVENTS.supervisorCensus, {
    runs,
    overdue,
    maxDueLagMs,
    queuedRuns: census.queuedRuns,
    oldestQueuedMs: census.oldestQueuedMs,
    unsupervisedRuns: census.unsupervisedRuns,
    phases: byPhase,
  });
}

/** One probe of a launched incarnation's runner. */
export interface CloudRunRunnerHeartbeat {
  readonly operationId: string;
  readonly incarnation: number;
  readonly incarnationId: string;
  /** A verified runner is attached over the relay. */
  readonly attached: boolean;
  /** The probe's round trip; null when it was not answered. */
  readonly rttMs: number | null;
  /** The error class of a probe that failed; null when answered. */
  readonly probeError: string | null;
  /** Since the last item this incarnation's events recorded; null for none. */
  readonly sinceLastEventMs: number | null;
  /** Items recorded since the previous heartbeat. */
  readonly eventsRecorded: number;
  /** The longest receipt-to-record delay since the previous heartbeat. */
  readonly eventLagMsMax: number;
}

/**
 * Logs each heartbeat, and the missed-heartbeat alert once an incarnation
 * misses `CLOUD_RUN_HEARTBEAT_MISS_ALERT_COUNT` in a row. An incarnation
 * that drops out of the probes (its run paused or ended) is forgotten.
 */
export function createCloudRunHeartbeatLog(log: CloudRunTelemetryLog): {
  record(beats: readonly CloudRunRunnerHeartbeat[]): void;
} {
  const misses = new Map<string, number>();
  return {
    record(beats) {
      const seen = new Set<string>();
      for (const beat of beats) {
        seen.add(beat.incarnationId);
        const fields = {
          ...cloudRunLogFields(beat),
          attached: beat.attached,
          rttMs: beat.rttMs,
          probeError: beat.probeError,
          sinceLastEventMs: beat.sinceLastEventMs,
          eventsRecorded: beat.eventsRecorded,
          eventLagMsMax: beat.eventLagMsMax,
        };
        const missed = beat.rttMs === null;
        const count = missed ? (misses.get(beat.incarnationId) ?? 0) + 1 : 0;
        misses.set(beat.incarnationId, count);
        log(
          missed ? 'warn' : 'info',
          CLOUD_RUN_TELEMETRY_EVENTS.runnerHeartbeat,
          {
            ...fields,
            missedInARow: count,
          },
        );
        if (count === CLOUD_RUN_HEARTBEAT_MISS_ALERT_COUNT)
          log('error', CLOUD_RUN_TELEMETRY_EVENTS.runnerHeartbeatMissed, {
            alert: true,
            ...fields,
            missedInARow: count,
          });
      }
      for (const key of [...misses.keys()])
        if (!seen.has(key)) misses.delete(key);
    },
  };
}
