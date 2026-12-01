// ---------------------------------------------------------------------------
// The production run supervisor (CAN-6619 part 3, plan CP-19): the claim
// loop over the supervision store, with the Core, lease, run record and
// runner ports, and the retention sweep (CAN-6870). The supervisor worker (`src/worker/cloud-run-supervisor-
// worker.ts`) is its one caller.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  WEB_CORE_CLOUD_RUN_CHILDREN,
  endCloudRunChildren,
} from './cloud-run-children';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { getDefaultBrand } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import {
  CLOUD_RUN_TELEMETRY_EVENTS,
  CLOUD_RUN_TELEMETRY_INTERVAL_MS,
  createCloudRunHeartbeatLog,
  createCloudRunSupervisorMetrics,
  logCloudRunSupervisionCensus,
  withCloudRunId,
  withCloudRunLeaseEvents,
  type CloudRunTelemetryLog,
} from './cloud-run-telemetry';
import {
  PRISMA_CLOUD_ENVIRONMENT_DIRECTORY,
  PRISMA_CLOUD_ENVIRONMENT_STORE,
} from './cloud-environments';
import { PRISMA_CLOUD_INTEGRATION_CREDENTIAL_STORE } from './cloud-integration-credentials';
import { readPipelineRelayConfig } from './cloud-runner-credentials';
import { readCloudRunRunnerLayer } from './cloud-run-runner-layer';
import { WEB_CORE_CLOUD_RUN_SECRET_AUDIT } from './cloud-run-secrets';
import { webCoreCloudRunService } from './cloud-run-service';
import {
  CLOUD_RUN_RETENTION_SWEEP_INTERVAL_MS,
  createCloudRunRetentionSweeper,
} from './cloud-run-retention';
import { PRISMA_CLOUD_RUN_RETENTION_STORE } from './cloud-run-retention-store';
import {
  PRISMA_CLOUD_RUN_SUPERVISION_STORE,
  carriedCloudRunResumeAnswers,
  pendingCloudRunResume,
  readCloudRunSupervisionCensus,
} from './cloud-run-supervision-store';
import {
  CLOUD_RUN_SUPERVISOR_CLAIM_TTL_MS,
  createCloudRunSupervisor,
} from './cloud-run-supervisor';
import { createCloudRunSupervisorCore } from './cloud-run-supervisor-core';
import { recordCloudRunSandbox } from './cloud-run-cost';
import { cloudRunBudgetReads } from './cloud-run-limits';
import {
  PRISMA_CLOUD_RUN_HOST_SANDBOX_SOURCE,
  createCloudRunHostSandboxes,
} from './cloud-run-host-sandboxes';
import { cloudRunPlacements } from './cloud-run-supervisor-placement';
import {
  createCloudRunSupervisorLeases,
  createCloudRunSupervisorRuns,
} from './cloud-run-supervisor-records';
import {
  createCloudRunSupervisorRunner,
  persistedLeaseExpiry,
} from './cloud-run-supervisor-runner';
import { PRISMA_CLOUD_RUN_CHAT_HOST_PORTS } from './cloud-run-chat-host-ports';
import { cloudRunParkedWaits } from './cloud-run-parked-waits';
import { CLOUD_HOOK_DRAIN_INTERVAL_MS } from './cloud-hooks';
import { webCoreCloudSchedules } from './cloud-schedule-service';
import { CLOUD_SCHEDULE_TICK_INTERVAL_MS } from './cloud-schedules';
import { webCoreCloudHooks } from './cloud-hook-service';
import { readUnacceptedCloudRunPrecommitFailures } from './cloud-hook-store';
import { reconcileCloudRunPrecommitHooks } from './cloud-run-precommit';

const log = withCloudRunId(loggerFor('cloud-run-supervisor'));

const telemetryLog: CloudRunTelemetryLog = (level, event, data) =>
  log[level](event, data);

export interface ComposedCloudRunSupervisor {
  readonly claimTtlMs: number;
  tick(workerId: string): Promise<number>;
  /** Waits for the steps still running. */
  drain(): Promise<void>;
  extendHeld(workerId: string): Promise<number>;
  /** Closes every relay client this process holds. */
  closeRunners(): void;
  /** Lets every claim this worker holds lapse now, for another to take. */
  lapseHeld(): Promise<void>;
  /** How often the retention sweep runs. */
  readonly retentionIntervalMs: number;
  /** One retention sweep (CAN-6870); answers what it did, by kind. */
  sweep(): Promise<Record<string, number>>;
  /** How often the cloud hooks' waits are drained (CAN-6882). */
  readonly hooksIntervalMs: number;
  /**
   * Starts the cloud hook firings whose turn came and deletes ended hook
   * runs past their retention (CAN-6882); answers what it did, by kind.
   */
  drainHooks(): Promise<Record<string, number>>;
  /** How often the schedules tick (CAN-6914). */
  schedulesIntervalMs: number;
  /** Fires the due schedules, starts their firings and sweeps. */
  tickSchedules(): Promise<Record<string, number>>;
  /** How often the telemetry is written (CAN-6918). */
  readonly telemetryIntervalMs: number;
  /**
   * Writes one round of telemetry (CAN-6918): this worker's runner
   * heartbeats and loop metrics, and the supervision census.
   */
  report(): Promise<void>;
}

export function composeCloudRunSupervisor(
  workerId: string,
): ComposedCloudRunSupervisor {
  const now = (): Date => new Date();
  const relay = readPipelineRelayConfig();
  if (relay === null)
    log.warn('cloud_run_supervisor.relay_unconfigured', {
      message: 'No runner can attach until the pipeline relay is configured.',
    });
  if (readCloudRunRunnerLayer() === null)
    log.warn('cloud_run_supervisor.runner_layer_unpinned', {
      message: 'No run sandbox starts until a runner layer is pinned.',
    });
  const store = PRISMA_CLOUD_RUN_SUPERVISION_STORE;
  const hooks = webCoreCloudHooks();
  const schedules = webCoreCloudSchedules(workerId);
  const runner = createCloudRunSupervisorRunner({
    relay: () => relay,
    now,
    envPrefix: getDefaultBrand().environment.prefixes[0] ?? 'CANOPY',
    secrets: {
      environments: {
        store: PRISMA_CLOUD_ENVIRONMENT_STORE,
        directory: PRISMA_CLOUD_ENVIRONMENT_DIRECTORY,
      },
      integrations: PRISMA_CLOUD_INTEGRATION_CREDENTIAL_STORE,
      audit: WEB_CORE_CLOUD_RUN_SECRET_AUDIT,
    },
    resumes: {
      pending: pendingCloudRunResume,
      // Answers a host-loss resume sends again (CAN-6673).
      carried: carriedCloudRunResumeAnswers,
    },
    // A worktree run's pre-commit failures fire its hooks (CAN-6882).
    hooks,
    // A run's child workflows are recorded as its child runs (CAN-6868).
    children: { recorder: WEB_CORE_CLOUD_RUN_CHILDREN, runEpoch: workerId },
  });
  const metrics = createCloudRunSupervisorMetrics({
    log: telemetryLog,
    workerId,
    now,
  });
  const heartbeats = createCloudRunHeartbeatLog(telemetryLog);
  /** A loop's pass, with a throw counted in the metrics (CAN-6918). */
  const counted =
    <Args extends unknown[], Result>(
      loop: string,
      pass: (...args: Args) => Promise<Result>,
    ) =>
    async (...args: Args): Promise<Result> => {
      try {
        return await pass(...args);
      } catch (error) {
        metrics.loopError(loop);
        throw error;
      }
    };
  const supervisor = createCloudRunSupervisor({
    store,
    // A run parked on its waits resumes once one is due (CAN-6857).
    waits: cloudRunParkedWaits(PRISMA_CLOUD_RUN_CHAT_HOST_PORTS),
    // A run reaching its spend or sandbox-hours cap pauses (CAN-6881).
    budget: cloudRunBudgetReads(),
    runs: createCloudRunSupervisorRuns({
      now,
      // A person's resume of a run with no sandbox, kept by the controls.
      resumes: {
        pending: async (operationId) =>
          (await pendingCloudRunResume(operationId)) !== null,
      },
      release: (operationId) => webCoreCloudRunService.release(operationId),
      // Its children end with it (CAN-6868).
      endChildren: (operationId) => endCloudRunChildren(operationId, now()),
    }),
    // Each grant, renewal and release is logged (CAN-6918).
    leases: withCloudRunLeaseEvents(
      createCloudRunSupervisorLeases({
        runEpoch: workerId,
        now,
        onRenewed: (ref, lease) => runner.reportLease(ref, lease),
      }),
      // A takeover's epoch reads its end from the lease (CAN-6918).
      { log: telemetryLog, now, expiryOf: persistedLeaseExpiry },
    ),
    core: createCloudRunSupervisorCore({
      core: getCoreFacade(),
      placement: cloudRunPlacements(),
      runnerLayer: () => readCloudRunRunnerLayer(),
      activation: (ref) => runner.activation(ref),
      // Each run sandbox's compute is billed to its run (CAN-6881).
      recordSandbox: (ref, sandboxId) =>
        recordCloudRunSandbox({
          operationId: ref.operationId,
          incarnation: ref.incarnation,
          coreSandboxId: sandboxId,
        }),
      // Worktree and Cowork runs work in that place's sandbox (CAN-6672).
      hosts: createCloudRunHostSandboxes({
        core: getCoreFacade(),
        source: PRISMA_CLOUD_RUN_HOST_SANDBOX_SOURCE,
      }),
    }),
    runner,
    now,
    log: (event, data) => {
      metrics.observe(event, data);
      log.info(event, data);
    },
  });
  const retention = createCloudRunRetentionSweeper({
    store: PRISMA_CLOUD_RUN_RETENTION_STORE,
    now,
    log: (event, data) => log.warn(event, data),
  });
  return {
    claimTtlMs: CLOUD_RUN_SUPERVISOR_CLAIM_TTL_MS,
    tick: counted('supervisor', async (id: string) => {
      const startedAt = now().getTime();
      const started = await supervisor.tick(id);
      metrics.tick({ durationMs: now().getTime() - startedAt, started });
      return started;
    }),
    drain: () => supervisor.drain(),
    extendHeld: async (id) =>
      (await store.extendHeld?.({
        workerId: id,
        ttlMs: CLOUD_RUN_SUPERVISOR_CLAIM_TTL_MS,
        now: now(),
      })) ?? 0,
    closeRunners: () => runner.closeAll(),
    lapseHeld: async () => {
      await store.extendHeld?.({ workerId, ttlMs: 0, now: now() });
    },
    retentionIntervalMs: CLOUD_RUN_RETENTION_SWEEP_INTERVAL_MS,
    sweep: counted('retention', async () => ({ ...(await retention.sweep()) })),
    hooksIntervalMs: CLOUD_HOOK_DRAIN_INTERVAL_MS,
    drainHooks: counted('hooks', async () => ({
      // Recorded pre-commit failures whose hook event wasn't accepted.
      reconciled: await reconcileCloudRunPrecommitHooks({
        read: readUnacceptedCloudRunPrecommitFailures,
        enqueue: (event) => hooks.enqueue(event),
        now: now(),
      }),
      dispatched: await hooks.dispatchEvents(),
      launched: await hooks.drain(),
      swept: await hooks.sweep(),
    })),
    schedulesIntervalMs: CLOUD_SCHEDULE_TICK_INTERVAL_MS,
    tickSchedules: counted('schedules', async () => ({
      fired: await schedules.tick(),
      launched: await schedules.drain(),
      swept: await schedules.sweep(),
    })),
    telemetryIntervalMs: CLOUD_RUN_TELEMETRY_INTERVAL_MS,
    report: async () => {
      // Each part on its own: a census read that fails still leaves this
      // worker's heartbeats and metrics written.
      const beats = await runner.heartbeats().catch((error: unknown) => {
        metrics.loopError('heartbeats');
        log.warn(CLOUD_RUN_TELEMETRY_EVENTS.telemetryLoopError, {
          part: 'heartbeats',
          error,
        });
        return [];
      });
      heartbeats.record(beats);
      metrics.flush({ followedRuns: beats.length });
      try {
        logCloudRunSupervisionCensus(
          telemetryLog,
          await readCloudRunSupervisionCensus(now()),
        );
      } catch (error) {
        metrics.loopError('census');
        log.warn(CLOUD_RUN_TELEMETRY_EVENTS.telemetryLoopError, {
          part: 'census',
          error,
        });
      }
    },
  };
}
