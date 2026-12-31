import { safeErrorMeta } from '@canopy/backend-logging';
import type { OperationStatus } from '@canopy/protocol/canopy-core';
import { webCoreCauseLogField } from './log-cause';
import {
  applyCloudRunActionOutcome,
  cloudRunUsageLimitPause,
  keepCloudRunLeaseRenewal,
  decideCloudRunSupervision,
  type CloudRunActionOutcome,
  type CloudRunBudgetObservation,
  type CloudRunIncarnationPlacement,
  type CloudRunLeaseRenewal,
  type CloudRunObservation,
  type CloudRunProcessObservation,
  type CloudRunReleaseIntent,
  type CloudRunRunnerExecution,
  type CloudRunSandboxState,
  type CloudRunSupervision,
  type CloudRunSupervisorAction,
} from './cloud-run-supervision';

export interface CloudRunSupervisionClaim {
  readonly key: number;
  readonly supervision: CloudRunSupervision;
  readonly version: number;
  readonly token: string;
}

export interface CloudRunSupervisionStore {
  adopt(now: Date): Promise<number>;
  claim(input: {
    readonly workerId: string;
    readonly limit: number;
    readonly ttlMs: number;
    readonly now: Date;
    readonly skip?: readonly number[];
  }): Promise<CloudRunSupervisionClaim[]>;
  save(input: {
    readonly workerId: string;
    readonly claim: CloudRunSupervisionClaim;
    readonly supervision: CloudRunSupervision;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<CloudRunSupervisionClaim | null>;
  extend(input: {
    readonly workerId: string;
    readonly key: number;
    readonly token: string;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<boolean>;
  extendHeld?(input: {
    readonly workerId: string;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<number>;
  release(input: {
    readonly workerId: string;
    readonly key: number;
    readonly token: string;
  }): Promise<void>;
}

export interface CloudRunRecordView {
  readonly status: OperationStatus;
  readonly statusReason?: string | null;
  readonly cancelRequested: boolean;
  readonly resumeRequested: boolean;
  readonly checkpointed?: boolean;
}

export interface CloudRunSupervisorRuns {
  read(operationId: string): Promise<CloudRunRecordView | null>;
  record(
    operationId: string,
    change: {
      readonly status:
        | 'running'
        | 'paused'
        | 'failed'
        | 'cancelled'
        | 'completed';
      readonly reason: string | null;
      readonly message?: string;
    },
  ): Promise<CloudRunActionOutcome>;
  finish(operationId: string): Promise<CloudRunActionOutcome>;
}

export interface CloudRunIncarnationRef {
  readonly operationId: string;
  readonly incarnation: number;
  readonly incarnationId: string;
  readonly resumes?: boolean;
  readonly placement?: CloudRunIncarnationPlacement | null;
  readonly budgetFloorCredits?: number;
  readonly sessionCeilingCredits?: number;
}

export interface CloudRunSupervisorLeases {
  begin(
    operationId: string,
    incarnation: number,
  ): Promise<CloudRunActionOutcome>;
  renew(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  end(
    incarnation: CloudRunIncarnationRef,
    reason: CloudRunReleaseIntent,
  ): Promise<CloudRunActionOutcome>;
}

export interface CloudRunSupervisorCore {
  place(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  createSandbox(
    incarnation: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome>;
  sandboxState(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunSandboxState>;
  deleteSandbox(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
    processId?: string | null,
  ): Promise<CloudRunActionOutcome>;
  startProcess(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunActionOutcome>;
  processState(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
    processId: string,
  ): Promise<CloudRunProcessObservation>;
}

export interface CloudRunSupervisorRunner {
  attached(incarnation: CloudRunIncarnationRef): boolean;
  execution(
    incarnation: CloudRunIncarnationRef,
  ): Promise<CloudRunRunnerExecution | null>;
  launch(
    incarnation: CloudRunIncarnationRef,
    mode: 'start' | 'resume',
  ): Promise<CloudRunActionOutcome>;
  resumeInPlace(
    incarnation: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome>;
  save(
    incarnation: CloudRunIncarnationRef,
    checkpoint: boolean,
    drainMs?: number,
  ): Promise<CloudRunActionOutcome>;
  cancel(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  keep?(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  close(incarnation: CloudRunIncarnationRef): void | Promise<void>;
  holds?(operationId: string): boolean;
  guarded?(incarnation: CloudRunIncarnationRef): Promise<boolean>;
}

export interface CloudRunSupervisorWaits {
  parked(
    operationId: string,
    now: Date,
    waitKeys: readonly string[],
  ): Promise<{ readonly due: boolean; readonly nextCheckAt: Date | null }>;
}

export interface CloudRunBudgetReadOptions {
  readonly fresh?: boolean;
  readonly floorCredits?: number;
}

export interface CloudRunSupervisorBudget {
  read(
    operationId: string,
    options?: CloudRunBudgetReadOptions,
  ): Promise<CloudRunBudgetObservation | null>;
}

export interface CloudRunSupervisorDeps {
  readonly store: CloudRunSupervisionStore;
  readonly runs: CloudRunSupervisorRuns;
  readonly leases: CloudRunSupervisorLeases;
  readonly core: CloudRunSupervisorCore;
  readonly runner: CloudRunSupervisorRunner;
  readonly waits?: CloudRunSupervisorWaits;
  readonly budget?: CloudRunSupervisorBudget;
  readonly now: () => Date;
  readonly claimTtlMs?: number;
  readonly claimLimit?: number;
  readonly maxStepsPerClaim?: number;
  readonly tickBudgetMs?: number;
  readonly keepalive?: (
    tick: () => Promise<void>,
    everyMs: number,
  ) => () => void;
  readonly log?: (event: string, data: Record<string, unknown>) => void;
}

export const CLOUD_RUN_SUPERVISOR_CLAIM_TTL_MS = 60_000;
export const CLOUD_RUN_SUPERVISOR_CLAIM_LIMIT = 16;
export const CLOUD_RUN_SUPERVISOR_MAX_STEPS = 32;
export const CLOUD_RUN_SUPERVISOR_TICK_BUDGET_MS = 5_000;

export interface CloudRunSupervisor {
  tick(workerId: string): Promise<number>;
  drain(): Promise<void>;
}

function intervalKeepalive(
  tick: () => Promise<void>,
  everyMs: number,
): () => void {
  const timer = setInterval(() => {
    void tick();
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createCloudRunSupervisor(
  deps: CloudRunSupervisorDeps,
): CloudRunSupervisor {
  const claimTtlMs = deps.claimTtlMs ?? CLOUD_RUN_SUPERVISOR_CLAIM_TTL_MS;
  const claimLimit = deps.claimLimit ?? CLOUD_RUN_SUPERVISOR_CLAIM_LIMIT;
  const maxSteps = deps.maxStepsPerClaim ?? CLOUD_RUN_SUPERVISOR_MAX_STEPS;
  const keepalive = deps.keepalive ?? intervalKeepalive;
  const tickBudgetMs = deps.tickBudgetMs ?? CLOUD_RUN_SUPERVISOR_TICK_BUDGET_MS;
  const inFlight = new Map<number, Promise<void>>();
  const log = deps.log ?? ((): void => undefined);

  function refOf(
    supervision: CloudRunSupervision,
  ): CloudRunIncarnationRef | null {
    return supervision.incarnationId === null
      ? null
      : {
          operationId: supervision.operationId,
          incarnation: supervision.incarnation,
          incarnationId: supervision.incarnationId,
          placement: supervision.placement,
          resumes: supervision.checkpointed,
          budgetFloorCredits: supervision.budgetFloor?.spentCredits ?? 0,
          ...(supervision.sessionCeilingCredits == null
            ? {}
            : { sessionCeilingCredits: supervision.sessionCeilingCredits }),
        };
  }

  async function observe(
    supervision: CloudRunSupervision,
    run: CloudRunRecordView,
  ): Promise<CloudRunObservation> {
    const now = deps.now();
    const ref = refOf(supervision);
    const sandbox =
      ref === null || supervision.sandboxId === null
        ? null
        : await deps.core
            .sandboxState(ref, supervision.sandboxId)
            .catch((): CloudRunSandboxState => 'unknown');
    const process =
      ref === null ||
      supervision.sandboxId === null ||
      supervision.processId === null
        ? null
        : await deps.core
            .processState(ref, supervision.sandboxId, supervision.processId)
            .catch((): CloudRunProcessObservation => ({ state: 'unknown' }));
    const live = ref !== null && supervision.release?.incarnationEnded !== true;
    const attached = live && deps.runner.attached(ref);
    const execution =
      ref !== null && attached && supervision.launched
        ? await deps.runner.execution(ref).catch(() => null)
        : null;
    const waits =
      supervision.phase === 'paused' &&
      supervision.waitParked === true &&
      deps.waits !== undefined
        ? await deps.waits
            .parked(
              supervision.operationId,
              now,
              supervision.parkedWaitKeys ?? [],
            )
            .catch(() => ({ due: false, nextCheckAt: null }))
        : null;
    let budgetUnread = false;
    const budget =
      deps.budget !== undefined &&
      (supervision.phase === 'running' ||
        supervision.phase === 'provisioning' ||
        supervision.phase === 'launching' ||
        supervision.phase === 'pending' ||
        supervision.phase === 'releasing' ||
        (supervision.phase === 'paused' &&
          (run.resumeRequested || supervision.waitParked === true)))
        ? await deps.budget
            .read(supervision.operationId, {
              fresh:
                (supervision.phase === 'running' &&
                  cloudRunUsageLimitPause(execution)) ||
                (supervision.phase === 'paused' && run.resumeRequested),
              floorCredits: supervision.budgetFloor?.spentCredits ?? 0,
            })
            .catch((): null => {
              budgetUnread = true;
              return null;
            })
        : null;
    return {
      now,
      budget,
      ...(budgetUnread ? { budgetUnread: true } : {}),
      run: {
        status: run.status,
        ...(run.statusReason === undefined
          ? {}
          : { statusReason: run.statusReason }),
        cancelRequested: run.cancelRequested,
        resumeRequested: run.resumeRequested,
        ...(run.checkpointed === undefined
          ? {}
          : { checkpointed: run.checkpointed }),
      },
      sandbox,
      process,
      runner: {
        attached,
        execution,
        guarded:
          ref === null ||
          !attached ||
          (await deps.runner.guarded?.(ref).catch(() => true)) !== false,
      },
      waits,
    };
  }

  async function perform(
    supervision: CloudRunSupervision,
    action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  ): Promise<CloudRunActionOutcome> {
    const ref = refOf(supervision);
    const missing: CloudRunActionOutcome = {
      ok: false,
      error: 'refused',
      message: `No incarnation for ${action.kind}.`,
    };
    switch (action.kind) {
      case 'begin_incarnation':
        return deps.leases.begin(supervision.operationId, action.incarnation);
      case 'place':
        return ref === null ? missing : deps.core.place(ref);
      case 'create_sandbox':
        return ref === null ? missing : deps.core.createSandbox(ref);
      case 'start_process':
        return ref === null || supervision.sandboxId === null
          ? missing
          : deps.core.startProcess(ref, supervision.sandboxId);
      case 'launch_run':
        return ref === null ? missing : deps.runner.launch(ref, action.mode);
      case 'renew_lease':
        return ref === null ? missing : deps.leases.renew(ref);
      case 'resume_in_place':
        return ref === null ? missing : deps.runner.resumeInPlace(ref);
      case 'save_run':
        return ref === null
          ? missing
          : deps.runner.save(ref, action.checkpoint, action.drainMs);
      case 'keep_run':
        return ref === null || deps.runner.keep === undefined
          ? { ok: true }
          : deps.runner.keep(ref);
      case 'cancel_run':
        return ref === null ? missing : deps.runner.cancel(ref);
      case 'end_incarnation': {
        if (ref === null) return { ok: true };
        await deps.runner.close(ref);
        return deps.leases.end(ref, action.reason);
      }
      case 'delete_sandbox': {
        if (ref === null) return { ok: true };
        if (supervision.sandboxId !== null)
          return deps.core.deleteSandbox(
            ref,
            supervision.sandboxId,
            supervision.processId,
          );
        if (
          ref.placement?.location !== undefined &&
          ref.placement.location.kind !== 'project'
        )
          return { ok: true };
        const created = await deps.core.createSandbox(ref);
        if (!created.ok)
          return created.error === 'refused' || created.error === 'limit'
            ? { ok: true }
            : created;
        return created.sandboxId === undefined
          ? { ok: true }
          : deps.core.deleteSandbox(ref, created.sandboxId);
      }
      case 'record_run':
        return deps.runs.record(supervision.operationId, {
          status: action.status,
          reason: action.reason,
          ...(action.message === undefined || action.message === null
            ? {}
            : { message: action.message }),
        });
      case 'finish':
        return deps.runs.finish(supervision.operationId);
    }
  }

  interface KeptOutcome {
    readonly outcome: CloudRunActionOutcome;
    readonly renewed: CloudRunLeaseRenewal | null;
  }

  async function performKept(
    workerId: string,
    claim: CloudRunSupervisionClaim,
    supervision: CloudRunSupervision,
    action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  ): Promise<KeptOutcome> {
    const ref = refOf(supervision);
    let renewAt = supervision.leaseRenewAt;
    let expiresAt = supervision.leaseExpiresAt ?? null;
    let renewed: CloudRunLeaseRenewal | null = null;
    const givenUp = renewAt === null && supervision.phase === 'releasing';
    const ticking = new Set<Promise<void>>();
    const tick = async (): Promise<void> => {
      await deps.store
        .extend({
          workerId,
          key: claim.key,
          token: claim.token,
          ttlMs: claimTtlMs,
          now: deps.now(),
        })
        .catch(() => false);
      if (
        ref !== null &&
        action.kind !== 'renew_lease' &&
        action.kind !== 'end_incarnation' &&
        supervision.phase !== 'pending' &&
        supervision.release?.incarnationEnded !== true &&
        (renewAt === null
          ? givenUp && expiresAt !== null && deps.now() < expiresAt
          : deps.now() >= renewAt)
      ) {
        const outcome = await deps.leases.renew(ref).catch(() => null);
        if (outcome?.ok === true && outcome.leaseRenewAt !== undefined) {
          renewAt = outcome.leaseRenewAt;
          expiresAt = outcome.leaseExpiresAt ?? expiresAt;
          renewed = {
            leaseRenewAt: outcome.leaseRenewAt,
            leaseExpiresAt: expiresAt,
          };
        }
      }
    };
    const stop = keepalive(
      () => {
        const running = tick();
        ticking.add(running);
        void running.finally(() => ticking.delete(running));
        return running;
      },
      Math.max(1_000, Math.floor(claimTtlMs / 3)),
    );
    let outcome: CloudRunActionOutcome;
    try {
      outcome = await perform(supervision, action).catch(
        (error: unknown): CloudRunActionOutcome => ({
          ok: false,
          error: 'transient',
          message: messageOf(error),
          cause: error,
        }),
      );
    } finally {
      stop();
      await Promise.allSettled([...ticking]);
    }
    return { outcome, renewed };
  }

  async function step(
    workerId: string,
    claimed: CloudRunSupervisionClaim,
  ): Promise<void> {
    let claim = claimed;
    for (let steps = 0; steps < maxSteps; steps += 1) {
      const run = await deps.runs.read(claim.supervision.operationId);
      if (run === null) {
        const saved = await deps.store.save({
          workerId,
          claim,
          supervision: { ...claim.supervision, phase: 'ended' },
          ttlMs: claimTtlMs,
          now: deps.now(),
        });
        if (saved !== null) claim = saved;
        return;
      }
      const observation = await observe(claim.supervision, run);
      const decided = decideCloudRunSupervision(claim.supervision, observation);
      const { action } = decided;
      if (action.kind !== 'wait') {
        const decidedSave = await deps.store.save({
          workerId,
          claim,
          supervision: decided.supervision,
          ttlMs: claimTtlMs,
          now: deps.now(),
        });
        if (decidedSave === null) return;
        claim =
          decidedSave.version === claim.version + 1
            ? decidedSave
            : { ...decidedSave, version: claim.version };
      }
      const { outcome, renewed }: KeptOutcome =
        action.kind === 'wait'
          ? { outcome: { ok: true }, renewed: null }
          : await performKept(workerId, claim, decided.supervision, action);
      const applied = applyCloudRunActionOutcome(
        decided.supervision,
        action,
        outcome,
        deps.now(),
        observation,
      );
      const next =
        renewed === null ? applied : keepCloudRunLeaseRenewal(applied, renewed);
      if (action.kind !== 'wait')
        log('cloud_run_supervisor.action', {
          operationId: next.operationId,
          incarnation: next.incarnation,
          phase: next.phase,
          action: action.kind,
          ok: outcome.ok,
          ...(outcome.ok ? {} : { error: outcome.error }),
          ...(outcome.ok || outcome.cause === undefined
            ? {}
            : { cause: webCoreCauseLogField(outcome.cause) }),
        });
      const saved = await deps.store.save({
        workerId,
        claim,
        supervision: next,
        ttlMs: claimTtlMs,
        now: deps.now(),
      });
      if (saved === null) return;
      claim = saved;
      if (saved.supervision.wakeAt > deps.now()) return;
    }
  }

  return {
    async drain() {
      await Promise.all([...inFlight.values()]);
    },

    async tick(workerId) {
      await deps.store.adopt(deps.now());
      const claims = await deps.store.claim({
        workerId,
        limit: claimLimit,
        ttlMs: claimTtlMs,
        now: deps.now(),
        skip: [...inFlight.keys()],
      });
      const started: Array<Promise<void>> = [];
      for (const claim of claims) {
        if (inFlight.has(claim.key)) continue;
        const stepping = (async (): Promise<void> => {
          try {
            await step(workerId, claim);
          } catch (error) {
            log('cloud_run_supervisor.step_failed', {
              operationId: claim.supervision.operationId,
              ...safeErrorMeta(error),
            });
          } finally {
            if (deps.runner.holds?.(claim.supervision.operationId) !== true)
              await deps.store
                .release({ workerId, key: claim.key, token: claim.token })
                .catch(() => undefined);
          }
        })().finally(() => inFlight.delete(claim.key));
        inFlight.set(claim.key, stepping);
        started.push(stepping);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(started),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, tickBudgetMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      return started.length;
    },
  };
}
