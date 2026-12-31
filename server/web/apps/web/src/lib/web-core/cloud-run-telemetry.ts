import type { CloudRunSupervisorLeases } from './cloud-run-supervisor';
import type {
  CloudRunActionOutcome,
  CloudRunSupervisionPhase,
} from './cloud-run-supervision';

export const CLOUD_RUN_TELEMETRY_EVENTS = Object.freeze({
  leaseGranted: 'cloud_run_lease_granted',
  leaseGrantFailed: 'cloud_run_lease_grant_failed',
  leaseRenewed: 'cloud_run_lease_renewed',
  leaseRenewalRejected: 'cloud_run_lease_renewal_rejected',
  leaseRenewalFailed: 'cloud_run_lease_renewal_failed',
  leaseExpiryWarning: 'cloud_run_lease_expiry_warning',
  leaseReleased: 'cloud_run_lease_released',
  leaseReleaseFailed: 'cloud_run_lease_release_failed',
  supervisorMetrics: 'cloud_run_supervisor_metrics',
  supervisorCensus: 'cloud_run_supervisor_census',
  runnerAttached: 'cloud_run_runner_attached',
  runnerHeartbeat: 'cloud_run_runner_heartbeat',
  runnerHeartbeatMissed: 'cloud_run_runner_heartbeat_missed',
  telemetryLoopError: 'cloud_run_telemetry_loop_error',
});

export const CLOUD_RUN_TELEMETRY_INTERVAL_MS = 60_000;

export const CLOUD_RUN_LEASE_ALERT_LEAD_MS = 150_000;

export const CLOUD_RUN_HEARTBEAT_MISS_ALERT_COUNT = 3;

export const CLOUD_RUN_HEARTBEAT_TIMEOUT_MS = 10_000;

export type CloudRunTelemetryLevel = 'info' | 'warn' | 'error';

export type CloudRunTelemetryLog = (
  level: CloudRunTelemetryLevel,
  event: string,
  data: Record<string, unknown>,
) => void;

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
  return {
    error: outcome.error,
    errorMessage: outcome.message.slice(0, 256),
  };
}

const LEASE_EXPIRY_KEPT_MS = 10 * 60_000;

export function withCloudRunLeaseEvents(
  leases: CloudRunSupervisorLeases,
  input: {
    readonly log: CloudRunTelemetryLog;
    readonly now: () => Date;
    readonly expiryOf?: (
      ref: Parameters<CloudRunSupervisorLeases['renew']>[0],
    ) => Promise<Date | null>;
  },
): CloudRunSupervisorLeases {
  const { log, now } = input;
  const E = CLOUD_RUN_TELEMETRY_EVENTS;
  const expiries = new Map<string, number>();
  const warned = new Set<string>();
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
  const knownExpiry = async (
    ref: Parameters<CloudRunSupervisorLeases['renew']>[0],
  ): Promise<number | undefined> => {
    const known = expiries.get(ref.incarnationId);
    if (input.expiryOf === undefined) return known;
    const persisted = await input.expiryOf(ref).catch(() => null);
    if (persisted === null) return known;
    const latest = Math.max(known ?? 0, persisted.getTime());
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

export interface CloudRunSupervisorMetrics {
  tick(input: { readonly durationMs: number; readonly started: number }): void;
  observe(event: string, data: Record<string, unknown>): void;
  loopError(loop: string): void;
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

export interface CloudRunSupervisionCensusRow {
  readonly phase: CloudRunSupervisionPhase;
  readonly runs: number;
  readonly claimed: number;
  readonly overdue: number;
  readonly maxDueLagMs: number;
  readonly oldestMs: number;
}

export interface CloudRunSupervisionCensus {
  readonly phases: readonly CloudRunSupervisionCensusRow[];
  readonly queuedRuns: number;
  readonly oldestQueuedMs: number;
  readonly unsupervisedRuns: number;
}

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

export interface CloudRunRunnerHeartbeat {
  readonly operationId: string;
  readonly incarnation: number;
  readonly incarnationId: string;
  readonly attached: boolean;
  readonly rttMs: number | null;
  readonly probeError: string | null;
  readonly sinceLastEventMs: number | null;
  readonly eventsRecorded: number;
  readonly eventLagMsMax: number;
}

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
