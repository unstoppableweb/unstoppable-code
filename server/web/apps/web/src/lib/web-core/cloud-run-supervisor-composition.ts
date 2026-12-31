import 'server-only';
import {
  WEB_CORE_CLOUD_RUN_CHILDREN,
  endCloudRunChildren,
} from './cloud-run-children';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { getDefaultBrand } from '@/lib/brand';
import { isIssueTrackerChoiceEnabledForUser } from '@/lib/feature-flags/issue-tracker-choice';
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
  drain(): Promise<void>;
  extendHeld(workerId: string): Promise<number>;
  closeRunners(): void;
  lapseHeld(): Promise<void>;
  readonly retentionIntervalMs: number;
  sweep(): Promise<Record<string, number>>;
  readonly hooksIntervalMs: number;
  drainHooks(): Promise<Record<string, number>>;
  schedulesIntervalMs: number;
  tickSchedules(): Promise<Record<string, number>>;
  readonly telemetryIntervalMs: number;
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
      jiraOffered: isIssueTrackerChoiceEnabledForUser,
      audit: WEB_CORE_CLOUD_RUN_SECRET_AUDIT,
    },
    resumes: {
      pending: pendingCloudRunResume,
      carried: carriedCloudRunResumeAnswers,
    },
    hooks,
    children: { recorder: WEB_CORE_CLOUD_RUN_CHILDREN, runEpoch: workerId },
  });
  const metrics = createCloudRunSupervisorMetrics({
    log: telemetryLog,
    workerId,
    now,
  });
  const heartbeats = createCloudRunHeartbeatLog(telemetryLog);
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
    waits: cloudRunParkedWaits(PRISMA_CLOUD_RUN_CHAT_HOST_PORTS),
    budget: cloudRunBudgetReads(),
    runs: createCloudRunSupervisorRuns({
      now,
      resumes: {
        pending: async (operationId) =>
          (await pendingCloudRunResume(operationId)) !== null,
      },
      release: (operationId) => webCoreCloudRunService.release(operationId),
      endChildren: (operationId) => endCloudRunChildren(operationId, now()),
    }),
    leases: withCloudRunLeaseEvents(
      createCloudRunSupervisorLeases({
        runEpoch: workerId,
        now,
        onRenewed: (ref, lease) => runner.reportLease(ref, lease),
      }),
      { log: telemetryLog, now, expiryOf: persistedLeaseExpiry },
    ),
    core: createCloudRunSupervisorCore({
      core: getCoreFacade(),
      placement: cloudRunPlacements(),
      runnerLayer: () => readCloudRunRunnerLayer(),
      activation: (ref) => runner.activation(ref),
      recordSandbox: (ref, sandboxId) =>
        recordCloudRunSandbox({
          operationId: ref.operationId,
          incarnation: ref.incarnation,
          coreSandboxId: sandboxId,
        }),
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
