import type { CloudRunLocation } from './cloud-run-location';
import type { OperationStatus } from '@canopy/protocol/canopy-core';

export const CLOUD_RUN_SUPERVISION_PHASES = [
  'pending',
  'provisioning',
  'launching',
  'running',
  'releasing',
  'paused',
  'ended',
] as const;
export type CloudRunSupervisionPhase =
  (typeof CLOUD_RUN_SUPERVISION_PHASES)[number];

export const CLOUD_RUN_RELEASE_INTENTS = [
  'rollover',
  'pause',
  'park',
  'host_lost',
  'cancel',
  'end',
  'abandon',
  'budget',
] as const;
export type CloudRunReleaseIntent = (typeof CLOUD_RUN_RELEASE_INTENTS)[number];

export const CLOUD_RUN_LEASE_SAFETY_MS = 60_000;

export const CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [
  30_000, 30_000, 60_000, 60_000, 120_000, 120_000, 240_000, 240_000, 480_000,
  480_000,
];
export const CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS =
  CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS.length;

export const CLOUD_RUN_BUDGET_DRAIN_MS = 60_000;

export const CLOUD_RUN_SUPERVISION_POLL_MS = 5_000;
export const CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS = 60_000;
export const CLOUD_RUN_SANDBOX_STUCK_MS = 5 * 60_000;
export const CLOUD_RUN_ATTACH_TIMEOUT_MS = 3 * 60_000;
export const CLOUD_RUN_RELEASE_ATTACH_TIMEOUT_MS = 5 * 60_000;
export const CLOUD_RUN_CANCEL_DRAIN_MS = 2 * 60_000;
export const CLOUD_RUN_MAX_ABANDONED_INCARNATIONS = 2;
export const CLOUD_RUN_MAX_HOST_LOSS_RESUMES = 1;
export const CLOUD_RUN_PROVIDER_STREAK_MS = 15 * 60_000;
export const CLOUD_RUN_PAUSED_WAKE_MS = 60 * 60_000;
export const CLOUD_RUN_WAIT_PARK_AFTER_MS = 2 * 60_000;
export const CLOUD_RUN_PARKED_WAKE_MS = 5 * 60_000;

export const CLOUD_RUN_SUPERVISOR_REASONS = {
  hostLost: 'host_lost',
  sandboxUnavailable: 'sandbox_unavailable',
  sandboxRefused: 'sandbox_refused',
  secretsRefused: 'secrets_refused',
  checkoutReleased: 'checkout_released',
  budgetExhausted: 'budget_exhausted',
} as const;

export const CLOUD_RUN_BUDGET_PAUSE_SHARE = 0.9;

export const CLOUD_RUN_FAIL_MESSAGE_MAX = 512;

export interface CloudRunRelease {
  readonly intent: CloudRunReleaseIntent;
  readonly saved: boolean;
  readonly cancelSent: boolean;
  readonly kept: boolean;
  readonly incarnationEnded: boolean;
  readonly sandboxDeleted: boolean;
  readonly failReason: string | null;
  readonly failMessage?: string | null;
  readonly reported: 'completed' | 'failed' | 'cancelled' | null;
}

export interface CloudRunIncarnationPlacement {
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly vcpus: 1 | 2 | 4 | 8 | null;
  readonly memoryBytes?: number | null;
  readonly runnerLayer: { readonly digest: string; readonly url: string };
  readonly location?: CloudRunLocation;
  readonly hostedMount?: string | null;
  readonly placedAt?: string;
}

export interface CloudRunRetry {
  readonly action: CloudRunSupervisorActionKind;
  readonly attempts: number;
  readonly dueAt: Date;
}

export interface CloudRunSupervision {
  readonly operationId: string;
  readonly phase: CloudRunSupervisionPhase;
  readonly incarnation: number;
  readonly incarnationId: string | null;
  readonly placement: CloudRunIncarnationPlacement | null;
  readonly sandboxId: string | null;
  readonly sandboxRetried: boolean;
  readonly sandboxRequested: boolean;
  readonly processId: string | null;
  readonly launched: boolean;
  readonly checkpointed: boolean;
  readonly release: CloudRunRelease | null;
  readonly hostLossResumes: number;
  readonly providerResumes: number;
  readonly providerResumedAt: Date | null;
  readonly abandoned: number;
  readonly retry: CloudRunRetry | null;
  readonly leaseRenewAt: Date | null;
  readonly leaseRenewFailures: number;
  readonly leaseExpiresAt?: Date | null;
  readonly waitingSince: Date | null;
  readonly idleSince?: Date | null;
  readonly waitParked?: boolean;
  readonly parkRetry?: boolean;
  readonly parkedWaitKeys?: readonly string[];
  readonly sandboxMs?: number;
  readonly sandboxSince?: Date | null;
  readonly budgetFloor?: CloudRunBudgetFloor | null;
  readonly budgetPaused?: boolean;
  readonly sessionCeilingCredits?: number | null;
  readonly wakeAt: Date;
  readonly lastError: string | null;
}

export interface CloudRunBudgetFloor {
  readonly spentCredits: number;
  readonly sandboxMs: number;
}

export function newCloudRunSupervision(
  operationId: string,
  now: Date,
): CloudRunSupervision {
  return {
    operationId,
    phase: 'pending',
    incarnation: 0,
    incarnationId: null,
    placement: null,
    sandboxId: null,
    sandboxRequested: false,
    sandboxRetried: false,
    processId: null,
    launched: false,
    checkpointed: false,
    release: null,
    hostLossResumes: 0,
    providerResumes: 0,
    providerResumedAt: null,
    abandoned: 0,
    retry: null,
    leaseRenewAt: null,
    leaseRenewFailures: 0,
    waitingSince: null,
    wakeAt: now,
    lastError: null,
  };
}

export type CloudRunSandboxState =
  | 'starting'
  | 'ready'
  | 'failed'
  | 'gone'
  | 'unknown';

export type CloudRunProcessEndCause =
  | 'owner'
  | 'deadline'
  | 'provider_stop'
  | 'crash'
  | 'exited'
  | 'daemon_lost'
  | 'start_failed'
  | 'supervision_lost';

export type CloudRunProcessObservation =
  | { readonly state: 'unknown' }
  | {
      readonly state: 'starting' | 'running' | 'stopping';
      readonly deadlineWarned: boolean;
    }
  | { readonly state: 'ended'; readonly cause: CloudRunProcessEndCause };

export interface CloudRunRunnerExecution {
  readonly status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  readonly statusReasonKinds: readonly string[];
  readonly onlyHostWaits?: boolean;
  readonly hostWaitKeys?: readonly string[];
}

export interface CloudRunObservation {
  readonly now: Date;
  readonly run: {
    readonly status: OperationStatus;
    readonly statusReason?: string | null;
    readonly cancelRequested: boolean;
    readonly resumeRequested: boolean;
    readonly checkpointed?: boolean;
  };
  readonly sandbox: CloudRunSandboxState | null;
  readonly process: CloudRunProcessObservation | null;
  readonly runner: {
    readonly attached: boolean;
    readonly execution: CloudRunRunnerExecution | null;
    readonly guarded?: boolean;
  };
  readonly waits?: {
    readonly due: boolean;
    readonly nextCheckAt: Date | null;
  } | null;
  readonly budget?: CloudRunBudgetObservation | null;
  readonly budgetUnread?: boolean;
}

export interface CloudRunBudgetObservation {
  readonly spentCredits: number;
  readonly spendCapCredits: number;
  readonly sandboxHoursCap: number;
  readonly session?: {
    readonly spentCredits: number;
    readonly exhausted: boolean;
  };
}

const HOUR_MS = 60 * 60_000;

export function cloudRunSandboxMs(
  supervision: CloudRunSupervision,
  now: Date,
): number {
  const since = supervision.sandboxSince ?? null;
  return (
    (supervision.sandboxMs ?? 0) +
    (since === null ? 0 : Math.max(0, now.getTime() - since.getTime()))
  );
}

function overBudget(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
  share = 1,
): boolean {
  const budget = observation.budget ?? null;
  if (budget === null) return false;
  const floor = supervision.budgetFloor ?? null;
  const spent = budget.spentCredits - (floor?.spentCredits ?? 0);
  const sandboxMs =
    cloudRunSandboxMs(supervision, observation.now) - (floor?.sandboxMs ?? 0);
  return (
    spent >= budget.spendCapCredits * share ||
    sandboxMs >= budget.sandboxHoursCap * HOUR_MS
  );
}

function ceilingPause(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): boolean {
  const session = observation.budget?.session;
  return session === undefined
    ? overBudget(supervision, observation, CLOUD_RUN_BUDGET_PAUSE_SHARE)
    : session.exhausted;
}

function startedBudgetRelease(
  supervision: CloudRunSupervision,
  now: Date,
): CloudRunSupervision {
  const next = startRelease(
    { ...supervision, budgetPaused: true },
    'budget',
    now,
  );
  return supervision.launched || next.release === null
    ? next
    : { ...next, release: { ...next.release, saved: true } };
}

function resumed(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): CloudRunSupervision {
  const forBudget =
    supervision.budgetPaused === true ||
    observation.run.statusReason ===
      CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted ||
    overBudget(supervision, observation) ||
    ceilingPause(supervision, observation);
  const budget = observation.budget ?? null;
  return {
    ...supervision,
    phase: 'pending',
    providerResumes: 0,
    retry: null,
    waitingSince: null,
    waitParked: false,
    budgetPaused: forBudget && budget === null,
    ...(forBudget && budget !== null
      ? {
          budgetFloor: {
            spentCredits: Math.max(
              budget.spentCredits,
              budget.session?.spentCredits ?? 0,
            ),
            sandboxMs: cloudRunSandboxMs(supervision, observation.now),
          },
        }
      : {}),
  };
}

function banked(
  supervision: CloudRunSupervision,
  now: Date,
): CloudRunSupervision {
  if ((supervision.sandboxSince ?? null) === null) return supervision;
  return {
    ...supervision,
    sandboxMs: cloudRunSandboxMs(supervision, now),
    sandboxSince: null,
  };
}

export type CloudRunSupervisorAction =
  | { readonly kind: 'wait'; readonly until: Date }
  | {
      readonly kind: 'begin_incarnation';
      readonly incarnation: number;
      readonly sessionCeilingCredits?: number | null;
    }
  | { readonly kind: 'place' }
  | {
      readonly kind: 'create_sandbox';
      readonly again?: true;
    }
  | { readonly kind: 'start_process' }
  | { readonly kind: 'launch_run'; readonly mode: 'start' | 'resume' }
  | { readonly kind: 'renew_lease' }
  | { readonly kind: 'resume_in_place' }
  | {
      readonly kind: 'save_run';
      readonly checkpoint: boolean;
      readonly drainMs?: number;
    }
  | { readonly kind: 'cancel_run' }
  | { readonly kind: 'keep_run' }
  | {
      readonly kind: 'end_incarnation';
      readonly reason: CloudRunReleaseIntent;
    }
  | { readonly kind: 'delete_sandbox' }
  | {
      readonly kind: 'record_run';
      readonly status:
        | 'running'
        | 'paused'
        | 'failed'
        | 'cancelled'
        | 'completed';
      readonly reason: string | null;
      readonly message?: string | null;
    }
  | { readonly kind: 'finish' };

export type CloudRunSupervisorActionKind = CloudRunSupervisorAction['kind'];

export type CloudRunActionOutcome =
  | {
      readonly ok: true;
      readonly incarnationId?: string;
      readonly placement?: CloudRunIncarnationPlacement;
      readonly sandboxId?: string;
      readonly memoryBytes?: number;
      readonly processId?: string;
      readonly leaseRenewAt?: Date;
      readonly leaseExpiresAt?: Date;
      readonly resumed?: boolean;
    }
  | {
      readonly ok: false;
      readonly error: 'transient' | 'limit' | 'refused' | 'lease_lost';
      readonly message: string;
      readonly shown?: true;
      readonly endsRun?: true;
      readonly cause?: unknown;
    };

function after(now: Date, ms: number): Date {
  return new Date(now.getTime() + ms);
}

function waitFor(now: Date, ms: number): CloudRunSupervisorAction {
  return { kind: 'wait', until: after(now, ms) };
}

function elapsed(since: Date | null, now: Date, ms: number): boolean {
  return since !== null && now.getTime() - since.getTime() >= ms;
}

function isTerminalRunStatus(status: OperationStatus): boolean {
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled'
  );
}

function runnerEnded(observation: CloudRunObservation): boolean {
  return runnerReported(observation) !== null;
}

function runnerReported(
  observation: CloudRunObservation,
): CloudRunRelease['reported'] {
  switch (observation.runner.execution?.status) {
    case 'success':
      return 'completed';
    case 'failure':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return null;
  }
}

function hostLost(observation: CloudRunObservation): boolean {
  return (
    observation.sandbox === 'gone' ||
    observation.sandbox === 'failed' ||
    observation.process?.state === 'ended'
  );
}

const TRANSIENT_PROVIDER_PAUSE = 'provider_temporarily_unavailable';

export function cloudRunUsageLimitPause(
  execution: CloudRunRunnerExecution | null | undefined,
): boolean {
  return (
    execution?.status === 'paused' &&
    execution.statusReasonKinds.length > 0 &&
    execution.statusReasonKinds.every((kind) => kind === 'provider_usage_limit')
  );
}

function transientProviderPause(execution: CloudRunRunnerExecution): boolean {
  return (
    execution.statusReasonKinds.length > 0 &&
    execution.statusReasonKinds.every(
      (kind) => kind === TRANSIENT_PROVIDER_PAUSE,
    )
  );
}

function checkpointPause(execution: CloudRunRunnerExecution): boolean {
  return (
    execution.statusReasonKinds.length > 0 &&
    execution.statusReasonKinds.every((kind) => kind === 'host_rollover')
  );
}

function park(
  cleared: CloudRunSupervision,
  now: Date,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction;
} {
  return {
    supervision: { ...cleared, phase: 'paused' },
    action: { kind: 'wait', until: now },
  };
}

function checkoutBound(supervision: CloudRunSupervision): boolean {
  return (
    supervision.launched && supervision.placement?.location?.kind === 'project'
  );
}

function startRelease(
  supervision: CloudRunSupervision,
  requested: CloudRunReleaseIntent,
  now: Date,
  requestedReason: string | null = null,
  reported: CloudRunRelease['reported'] = null,
  requestedMessage: string | null = null,
): CloudRunSupervision {
  const unmovable =
    (requested === 'pause' ||
      requested === 'rollover' ||
      requested === 'host_lost' ||
      requested === 'budget') &&
    checkoutBound(supervision);
  const intent: CloudRunReleaseIntent = unmovable ? 'end' : requested;
  const failReason = unmovable
    ? requested === 'budget'
      ? CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted
      : CLOUD_RUN_SUPERVISOR_REASONS.checkoutReleased
    : requestedReason;
  return {
    ...supervision,
    phase: 'releasing',
    release: {
      intent,
      saved: false,
      cancelSent: false,
      kept: false,
      incarnationEnded: supervision.incarnationId === null,
      sandboxDeleted:
        supervision.sandboxId === null && !supervision.sandboxRequested,
      failReason,
      failMessage:
        failReason === requestedReason && requestedMessage !== null
          ? requestedMessage.slice(0, CLOUD_RUN_FAIL_MESSAGE_MAX)
          : null,
      reported,
    },
    retry: null,
    waitingSince: now,
  };
}

export function observeCloudRunSupervision(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): CloudRunSupervision {
  const { now } = observation;
  if (supervision.phase === 'ended') return supervision;
  if (observation.run.checkpointed === true && !supervision.checkpointed)
    return observeCloudRunSupervision(
      { ...supervision, checkpointed: true },
      observation,
    );
  const released = supervision.release?.intent;
  if (
    released !== 'end' &&
    released !== 'cancel' &&
    (isTerminalRunStatus(observation.run.status) || runnerEnded(observation))
  )
    return startRelease(
      supervision,
      'end',
      now,
      null,
      runnerReported(observation),
    );
  if (
    observation.run.cancelRequested &&
    released !== 'end' &&
    released !== 'cancel'
  )
    return startRelease(supervision, 'cancel', now);
  if (
    supervision.phase === 'paused' &&
    observation.run.resumeRequested &&
    observation.budgetUnread !== true
  )
    return resumed(supervision, observation);
  return supervision;
}

export function decideCloudRunSupervision(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction;
} {
  const { now } = observation;
  let current = observeCloudRunSupervision(supervision, observation);
  if (leaseRenewDue(current, now))
    return { supervision: current, action: { kind: 'renew_lease' } };
  if (
    current.retry !== null &&
    (current.phase === 'provisioning' ||
      current.phase === 'launching' ||
      current.phase === 'running') &&
    overBudget(current, observation)
  )
    current = { ...current, retry: null };
  if (current.retry !== null && now < current.retry.dueAt)
    return {
      supervision: current,
      action: {
        kind: 'wait',
        until: capByBudget(
          current,
          observation,
          capByLease(current, current.retry.dueAt),
        ),
      },
    };
  for (let moves = 0; moves < CLOUD_RUN_SUPERVISION_PHASES.length; moves += 1) {
    const step = decidePhase(current, observation);
    if (step.action !== null) {
      const action =
        step.action.kind === 'wait'
          ? {
              kind: 'wait' as const,
              until: capByBudget(
                step.supervision,
                observation,
                capByLease(step.supervision, step.action.until),
              ),
            }
          : step.action;
      return { supervision: step.supervision, action };
    }
    current = step.supervision;
  }
  return {
    supervision: current,
    action: {
      kind: 'wait',
      until: capByLease(current, after(now, CLOUD_RUN_SUPERVISION_POLL_MS)),
    },
  };
}

function holdsLease(supervision: CloudRunSupervision): boolean {
  if (supervision.incarnationId === null || supervision.leaseRenewAt === null)
    return false;
  switch (supervision.phase) {
    case 'provisioning':
    case 'launching':
    case 'running':
      return true;
    case 'releasing':
      return supervision.release?.incarnationEnded === false;
    default:
      return false;
  }
}

function leaseRenewDue(supervision: CloudRunSupervision, now: Date): boolean {
  return (
    holdsLease(supervision) &&
    supervision.leaseRenewAt !== null &&
    now >= supervision.leaseRenewAt
  );
}

function capByBudget(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
  until: Date,
): Date {
  const budget = observation.budget ?? null;
  if (
    budget === null ||
    (supervision.sandboxSince ?? null) === null ||
    (supervision.phase !== 'provisioning' &&
      supervision.phase !== 'launching' &&
      supervision.phase !== 'running')
  )
    return until;
  const left =
    budget.sandboxHoursCap * HOUR_MS -
    (cloudRunSandboxMs(supervision, observation.now) -
      (supervision.budgetFloor?.sandboxMs ?? 0));
  if (left <= 0) return until;
  const at = after(observation.now, left);
  return at < until ? at : until;
}

function capByLease(supervision: CloudRunSupervision, until: Date): Date {
  return holdsLease(supervision) &&
    supervision.leaseRenewAt !== null &&
    supervision.leaseRenewAt < until
    ? supervision.leaseRenewAt
    : until;
}

function decidePhase(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction | null;
} {
  const { now } = observation;
  const act = (
    action: CloudRunSupervisorAction,
    next: CloudRunSupervision = supervision,
  ): {
    readonly supervision: CloudRunSupervision;
    readonly action: CloudRunSupervisorAction;
  } => ({ supervision: next, action });
  const move = (
    next: CloudRunSupervision,
  ): { readonly supervision: CloudRunSupervision; readonly action: null } => ({
    supervision: next,
    action: null,
  });

  switch (supervision.phase) {
    case 'ended':
      return act({ kind: 'wait', until: after(now, CLOUD_RUN_PAUSED_WAKE_MS) });

    case 'paused': {
      if (observation.run.resumeRequested) {
        if (observation.budgetUnread === true)
          return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
        return move(resumed(supervision, observation));
      }
      if (supervision.waitParked === true && observation.waits?.due === true)
        return move({
          ...supervision,
          phase: 'pending',
          providerResumes: 0,
          retry: null,
          waitingSince: null,
          waitParked: false,
        });
      if (supervision.waitParked !== true)
        return act({
          kind: 'wait',
          until: after(now, CLOUD_RUN_PAUSED_WAKE_MS),
        });
      const poll = after(now, CLOUD_RUN_PARKED_WAKE_MS);
      const deadline = observation.waits?.nextCheckAt ?? null;
      return act({
        kind: 'wait',
        until: deadline !== null && deadline < poll ? deadline : poll,
      });
    }

    case 'pending':
      if (observation.budgetUnread === true)
        return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
      if (overBudget(supervision, observation)) {
        if (
          observation.run.status === 'paused' &&
          observation.run.statusReason ===
            CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted
        )
          return move({
            ...supervision,
            phase: 'paused',
            waitingSince: null,
            budgetPaused: true,
          });
        return act(
          {
            kind: 'record_run',
            status: 'paused',
            reason: CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted,
          },
          { ...supervision, budgetPaused: true },
        );
      }
      if (observation.run.status === 'paused')
        return act({ kind: 'record_run', status: 'running', reason: null });
      return act({
        kind: 'begin_incarnation',
        incarnation: supervision.incarnation + 1,
        sessionCeilingCredits:
          observation.budget == null
            ? null
            : (supervision.budgetFloor?.spentCredits ?? 0) +
              observation.budget.spendCapCredits,
      });

    case 'provisioning': {
      if (overBudget(supervision, observation))
        return move(startedBudgetRelease(supervision, now));
      if (supervision.placement === null) return act({ kind: 'place' });
      if (supervision.sandboxId === null)
        return act(
          { kind: 'create_sandbox' },
          {
            ...supervision,
            sandboxRequested: true,
            sandboxSince: supervision.sandboxSince ?? now,
          },
        );
      const sandbox = observation.sandbox;
      if (sandbox === 'ready')
        return move({ ...supervision, phase: 'launching', waitingSince: now });
      const stuck =
        sandbox === 'starting' &&
        elapsed(supervision.waitingSince, now, CLOUD_RUN_SANDBOX_STUCK_MS);
      if (sandbox === 'failed' || stuck) {
        if (!supervision.sandboxRetried)
          return act({ kind: 'create_sandbox', again: true });
        return move(startRelease(supervision, 'abandon', now));
      }
      if (sandbox === 'gone')
        return move(startRelease(supervision, 'abandon', now));
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    }

    case 'launching': {
      if (overBudget(supervision, observation))
        return move(startedBudgetRelease(supervision, now));
      const lost = startRelease(
        supervision,
        supervision.launched ? 'host_lost' : 'abandon',
        now,
      );
      if (hostLost(observation)) return move(lost);
      if (supervision.processId === null) return act({ kind: 'start_process' });
      if (observation.runner.attached && observation.runner.guarded === false)
        return move(lost);
      if (observation.runner.attached)
        return act(
          {
            kind: 'launch_run',
            mode: supervision.checkpointed ? 'resume' : 'start',
          },
          { ...supervision, launched: true },
        );
      if (elapsed(supervision.waitingSince, now, CLOUD_RUN_ATTACH_TIMEOUT_MS))
        return move(lost);
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    }

    case 'running': {
      if (hostLost(observation))
        return move(startRelease(supervision, 'host_lost', now));
      const process = observation.process;
      if (
        process !== null &&
        (process.state === 'running' || process.state === 'starting') &&
        process.deadlineWarned
      )
        return move(startRelease(supervision, 'rollover', now));
      if (observation.runner.attached && observation.runner.guarded === false)
        return move(startRelease(supervision, 'rollover', now));
      const execution = observation.runner.execution;
      if (
        overBudget(supervision, observation) ||
        (cloudRunUsageLimitPause(execution) &&
          ceilingPause(supervision, observation))
      )
        return move(
          startRelease({ ...supervision, budgetPaused: true }, 'budget', now),
        );
      if (execution?.status === 'paused') {
        if (
          checkpointPause(execution) &&
          supervision.parkRetry === true &&
          (supervision.parkedWaitKeys?.length ?? 0) > 0 &&
          !checkoutBound(supervision)
        )
          return move(
            startRelease(
              { ...supervision, idleSince: null, parkRetry: false },
              'park',
              now,
            ),
          );
        if (transientProviderPause(execution)) {
          const current: CloudRunSupervision =
            supervision.waitingSince === null &&
            elapsed(
              supervision.providerResumedAt,
              now,
              CLOUD_RUN_PROVIDER_STREAK_MS,
            )
              ? { ...supervision, providerResumes: 0 }
              : supervision;
          if (current.providerResumes >= CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS)
            return move(startRelease(current, 'pause', now));
          const due = after(
            current.waitingSince ?? now,
            CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[current.providerResumes] ??
              CLOUD_RUN_SUPERVISION_POLL_MS,
          );
          if (current.waitingSince === null || now < due)
            return act(
              { kind: 'wait', until: due },
              { ...current, waitingSince: current.waitingSince ?? now },
            );
          return act({ kind: 'resume_in_place' }, current);
        }
        return move(startRelease(supervision, 'pause', now));
      }
      if (
        execution?.status === 'running' &&
        (observation.run.status === 'paused' ||
          observation.run.status === 'queued')
      )
        return act({ kind: 'record_run', status: 'running', reason: null });
      const seen =
        execution?.status === 'running' && supervision.waitingSince !== null
          ? { ...supervision, waitingSince: null }
          : supervision;
      const next =
        execution?.status === 'running' && seen.parkRetry === true
          ? { ...seen, parkRetry: false }
          : seen;
      if (
        execution?.status === 'running' &&
        execution.onlyHostWaits === true &&
        !checkoutBound(next)
      ) {
        const since = next.idleSince ?? now;
        if (elapsed(since, now, CLOUD_RUN_WAIT_PARK_AFTER_MS))
          return move(
            startRelease(
              {
                ...next,
                idleSince: null,
                parkedWaitKeys: execution.hostWaitKeys ?? [],
              },
              'park',
              now,
            ),
          );
        return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS), {
          ...next,
          idleSince: since,
        });
      }
      return act(
        waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS),
        next.idleSince === undefined || next.idleSince === null
          ? next
          : { ...next, idleSince: null },
      );
    }

    case 'releasing':
      return decideRelease(supervision, observation);
  }
}

function decideRelease(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction | null;
} {
  const { now } = observation;
  const release = supervision.release;
  if (release === null)
    return {
      supervision: startRelease(supervision, 'end', now),
      action: null,
    };
  const act = (
    action: CloudRunSupervisorAction,
    next: CloudRunSupervision = supervision,
  ): {
    readonly supervision: CloudRunSupervision;
    readonly action: CloudRunSupervisorAction;
  } => ({ supervision: next, action });
  const withRelease = (
    patch: Partial<CloudRunRelease>,
  ): CloudRunSupervision => ({
    ...supervision,
    release: { ...release, ...patch },
  });

  if (
    (release.intent === 'rollover' ||
      release.intent === 'pause' ||
      release.intent === 'park' ||
      release.intent === 'budget') &&
    !release.saved
  ) {
    const toHostLost = {
      supervision: {
        ...withRelease({ intent: 'host_lost' }),
        waitingSince: now,
      },
      action: null,
    };
    if (hostLost(observation)) return toHostLost;
    if (!observation.runner.attached) {
      if (
        elapsed(
          supervision.waitingSince,
          now,
          CLOUD_RUN_RELEASE_ATTACH_TIMEOUT_MS,
        )
      )
        return toHostLost;
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    }
    const status = observation.runner.execution?.status;
    return act({
      kind: 'save_run',
      checkpoint:
        release.intent === 'rollover' ||
        release.intent === 'park' ||
        status === 'running' ||
        status === 'pending',
      ...(release.intent === 'budget'
        ? { drainMs: CLOUD_RUN_BUDGET_DRAIN_MS }
        : {}),
    });
  }

  if (
    release.intent === 'cancel' &&
    supervision.launched &&
    !hostLost(observation)
  ) {
    if (!release.cancelSent) {
      if (observation.runner.attached) return act({ kind: 'cancel_run' });
      if (
        !elapsed(
          supervision.waitingSince,
          now,
          CLOUD_RUN_RELEASE_ATTACH_TIMEOUT_MS,
        )
      )
        return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    } else if (
      !runnerEnded(observation) &&
      !isTerminalRunStatus(observation.run.status) &&
      !elapsed(supervision.waitingSince, now, CLOUD_RUN_CANCEL_DRAIN_MS)
    )
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
  }

  if (
    (release.intent === 'end' || release.intent === 'cancel') &&
    !release.kept &&
    !release.incarnationEnded &&
    supervision.launched &&
    observation.runner.attached &&
    !hostLost(observation)
  )
    return act({ kind: 'keep_run' });

  if (!release.incarnationEnded)
    return act({ kind: 'end_incarnation', reason: release.intent });
  if (!release.sandboxDeleted) return act({ kind: 'delete_sandbox' });

  const cleared: CloudRunSupervision = {
    ...banked(supervision, now),
    release: null,
    incarnationId: null,
    placement: null,
    sandboxId: null,
    sandboxRequested: false,
    sandboxRetried: false,
    processId: null,
    launched: false,
    leaseRenewAt: null,
    leaseRenewFailures: 0,
    retry: null,
    waitingSince: null,
  };
  switch (release.intent) {
    case 'end': {
      if (!isTerminalRunStatus(observation.run.status))
        return act({
          kind: 'record_run',
          status: release.reported ?? 'failed',
          reason: release.reported === null ? release.failReason : null,
          message:
            release.reported === null ? (release.failMessage ?? null) : null,
        });
      return act({ kind: 'finish' });
    }
    case 'cancel':
      if (!isTerminalRunStatus(observation.run.status))
        return act({ kind: 'record_run', status: 'cancelled', reason: null });
      return act({ kind: 'finish' });
    case 'rollover':
      return { supervision: { ...cleared, phase: 'pending' }, action: null };
    case 'park':
      return park(
        { ...cleared, waitParked: true, idleSince: null, parkRetry: false },
        now,
      );
    case 'pause':
      if (observation.run.status !== 'paused')
        return act({ kind: 'record_run', status: 'paused', reason: null });
      return park(cleared, now);
    case 'budget':
      if (
        observation.run.status !== 'paused' ||
        observation.run.statusReason !==
          CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted
      )
        return act({
          kind: 'record_run',
          status: 'paused',
          reason: CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted,
        });
      return park(cleared, now);
    case 'abandon': {
      if (supervision.abandoned >= CLOUD_RUN_MAX_ABANDONED_INCARNATIONS)
        return act({
          kind: 'record_run',
          status: 'failed',
          reason: CLOUD_RUN_SUPERVISOR_REASONS.sandboxUnavailable,
        });
      return {
        supervision: {
          ...cleared,
          phase: 'pending',
          abandoned: supervision.abandoned + 1,
        },
        action: null,
      };
    }
    case 'host_lost': {
      if (
        supervision.checkpointed &&
        supervision.hostLossResumes < CLOUD_RUN_MAX_HOST_LOSS_RESUMES
      )
        return {
          supervision: {
            ...cleared,
            phase: 'pending',
            hostLossResumes: supervision.hostLossResumes + 1,
          },
          action: null,
        };
      if (
        observation.run.status !== 'paused' ||
        (observation.run.statusReason !== undefined &&
          observation.run.statusReason !==
            CLOUD_RUN_SUPERVISOR_REASONS.hostLost)
      )
        return act({
          kind: 'record_run',
          status: 'paused',
          reason: CLOUD_RUN_SUPERVISOR_REASONS.hostLost,
        });
      return park(cleared, now);
    }
  }
}

export interface CloudRunLeaseRenewal {
  readonly leaseRenewAt: Date;
  readonly leaseExpiresAt: Date | null;
}

export function keepCloudRunLeaseRenewal(
  supervision: CloudRunSupervision,
  renewed: CloudRunLeaseRenewal,
): CloudRunSupervision {
  if (
    supervision.incarnationId === null ||
    supervision.release?.incarnationEnded === true
  )
    return supervision;
  return {
    ...supervision,
    leaseRenewAt: renewed.leaseRenewAt,
    leaseExpiresAt:
      renewed.leaseExpiresAt ?? supervision.leaseExpiresAt ?? null,
    leaseRenewFailures: 0,
  };
}

export function applyCloudRunActionOutcome(
  supervision: CloudRunSupervision,
  action: CloudRunSupervisorAction,
  outcome: CloudRunActionOutcome,
  now: Date,
  observation?: CloudRunObservation,
): CloudRunSupervision {
  if (action.kind === 'wait') return { ...supervision, wakeAt: action.until };
  if (!outcome.ok) {
    const failed = applyFailure(supervision, action, outcome, now);
    return observation === undefined
      ? failed
      : {
          ...failed,
          wakeAt: capByBudget(failed, observation, failed.wakeAt),
        };
  }
  const ok: CloudRunSupervision = {
    ...supervision,
    retry: null,
    lastError: null,
    wakeAt: now,
  };
  const release = ok.release;
  switch (action.kind) {
    case 'begin_incarnation':
      return {
        ...ok,
        phase: 'provisioning',
        incarnation: action.incarnation,
        incarnationId: outcome.incarnationId ?? null,
        placement: null,
        sandboxId: null,
        sandboxRetried: false,
        sandboxRequested: false,
        processId: null,
        launched: false,
        leaseRenewAt: outcome.leaseRenewAt ?? null,
        leaseExpiresAt: outcome.leaseExpiresAt ?? null,
        leaseRenewFailures: 0,
        waitingSince: now,
        sessionCeilingCredits: action.sessionCeilingCredits ?? null,
      };
    case 'place':
      return { ...ok, placement: outcome.placement ?? null };
    case 'create_sandbox':
      return {
        ...ok,
        sandboxId: outcome.sandboxId ?? ok.sandboxId,
        sandboxRetried: ok.sandboxRetried || action.again === true,
        waitingSince: now,
        sandboxSince: ok.sandboxSince ?? now,
      };
    case 'start_process':
      return {
        ...ok,
        processId: outcome.processId ?? ok.processId,
        waitingSince: now,
      };
    case 'launch_run':
      return {
        ...ok,
        phase: 'running',
        launched: true,
        checkpointed: ok.checkpointed || outcome.resumed === true,
        abandoned: 0,
        waitingSince: null,
      };
    case 'renew_lease':
      return {
        ...ok,
        retry: supervision.retry,
        leaseRenewAt: outcome.leaseRenewAt ?? null,
        leaseExpiresAt:
          outcome.leaseExpiresAt ?? supervision.leaseExpiresAt ?? null,
        leaseRenewFailures: 0,
      };
    case 'resume_in_place':
      return {
        ...ok,
        providerResumes: ok.providerResumes + 1,
        providerResumedAt: now,
        waitingSince: null,
      };
    case 'save_run':
      return release === null
        ? ok
        : {
            ...ok,
            checkpointed: true,
            release: { ...release, saved: true },
          };
    case 'keep_run':
      return release === null
        ? ok
        : { ...ok, release: { ...release, kept: true } };
    case 'cancel_run':
      return release === null
        ? ok
        : {
            ...ok,
            release: { ...release, cancelSent: true },
            waitingSince: now,
          };
    case 'end_incarnation':
      return release === null
        ? ok
        : { ...ok, release: { ...release, incarnationEnded: true } };
    case 'delete_sandbox':
      return release === null
        ? banked(ok, now)
        : {
            ...banked(ok, now),
            release: { ...release, sandboxDeleted: true },
          };
    case 'record_run':
      if (action.status === 'running') return ok;
      return action.status === 'paused'
        ? {
            ...banked(ok, now),
            phase: 'paused',
            release: null,
            incarnationId: null,
            placement: null,
            sandboxId: null,
            sandboxRequested: false,
            processId: null,
            launched: false,
            leaseRenewAt: null,
            waitingSince: null,
          }
        : release === null
          ? ok
          : {
              ...ok,
              release: {
                ...release,
                intent: release.intent === 'cancel' ? 'cancel' : 'end',
              },
            };
    case 'finish':
      return {
        ...banked(ok, now),
        phase: 'ended',
        release: null,
        incarnationId: null,
        placement: null,
        sandboxId: null,
        sandboxRequested: false,
        sandboxRetried: false,
        processId: null,
        launched: false,
        leaseRenewAt: null,
        leaseRenewFailures: 0,
        waitingSince: null,
        wakeAt: after(now, CLOUD_RUN_PAUSED_WAKE_MS),
      };
  }
}

function applyFailure(
  supervision: CloudRunSupervision,
  action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  outcome: Extract<CloudRunActionOutcome, { ok: false }>,
  now: Date,
): CloudRunSupervision {
  const failed: CloudRunSupervision = {
    ...supervision,
    lastError: outcome.message.slice(0, 512),
  };
  if (outcome.error === 'limit')
    return {
      ...failed,
      ...(action.kind === 'create_sandbox' && failed.sandboxId === null
        ? { sandboxSince: null }
        : {}),
      retry: null,
      wakeAt: capByLease(failed, after(now, CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS)),
    };
  if (outcome.error === 'lease_lost' && supervision.incarnationId !== null) {
    const mayHaveRun = supervision.launched || action.kind === 'launch_run';
    const fenced: CloudRunSupervision = {
      ...failed,
      leaseRenewAt: null,
      launched: mayHaveRun,
    };
    return supervision.phase === 'releasing'
      ? releaseStepDone(fenced, action, now)
      : {
          ...startRelease(fenced, mayHaveRun ? 'host_lost' : 'abandon', now),
          wakeAt: now,
        };
  }
  if (outcome.error === 'refused') {
    if (action.kind === 'create_sandbox' || action.kind === 'place')
      return {
        ...startRelease(
          failed.sandboxId === null
            ? { ...failed, sandboxSince: null }
            : failed,
          'end',
          now,
          CLOUD_RUN_SUPERVISOR_REASONS.sandboxRefused,
          null,
          outcome.shown === true ? outcome.message : null,
        ),
        wakeAt: now,
      };
    if (action.kind === 'start_process' && outcome.endsRun === true)
      return {
        ...startRelease(
          failed,
          'end',
          now,
          CLOUD_RUN_SUPERVISOR_REASONS.secretsRefused,
          null,
          outcome.message,
        ),
        wakeAt: now,
      };
    if (action.kind === 'resume_in_place')
      return {
        ...startRelease(
          {
            ...failed,
            providerResumes: failed.providerResumes + 1,
            providerResumedAt: now,
          },
          'rollover',
          now,
        ),
        wakeAt: now,
      };
    return giveUp(failed, action, now);
  }
  if (action.kind === 'renew_lease') {
    const failures = supervision.leaseRenewFailures + 1;
    const delay = CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[failures - 1];
    const expires = supervision.leaseExpiresAt ?? null;
    const lastTry =
      expires === null
        ? null
        : new Date(expires.getTime() - CLOUD_RUN_LEASE_SAFETY_MS);
    if (
      delay === undefined ||
      (lastTry !== null && now.getTime() >= lastTry.getTime())
    )
      return giveUp(failed, action, now);
    const due = after(now, delay);
    return {
      ...failed,
      leaseRenewAt: lastTry !== null && lastTry < due ? lastTry : due,
      leaseRenewFailures: failures,
      wakeAt: now,
    };
  }
  const attempts =
    supervision.retry?.action === action.kind
      ? supervision.retry.attempts + 1
      : 1;
  const delay = CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[attempts - 1];
  if (delay !== undefined) {
    const dueAt = after(now, delay);
    return {
      ...failed,
      retry: { action: action.kind, attempts, dueAt },
      wakeAt: capByLease(failed, dueAt),
    };
  }
  return giveUp(failed, action, now);
}

function releaseStepDone(
  supervision: CloudRunSupervision,
  action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  now: Date,
): CloudRunSupervision {
  const release = supervision.release;
  if (release === null) return { ...supervision, wakeAt: now };
  const done: CloudRunSupervision = {
    ...supervision,
    retry: null,
    wakeAt: now,
  };
  switch (action.kind) {
    case 'save_run':
    case 'renew_lease':
      if (
        !release.saved &&
        release.intent === 'park' &&
        supervision.leaseRenewAt !== null
      )
        return {
          ...done,
          phase: 'running',
          release: null,
          idleSince: now,
          parkRetry: true,
          waitingSince: null,
        };
      return !release.saved &&
        (release.intent === 'rollover' ||
          release.intent === 'pause' ||
          release.intent === 'park' ||
          release.intent === 'budget')
        ? {
            ...done,
            release: { ...release, intent: 'host_lost' },
            waitingSince: now,
          }
        : done;
    case 'cancel_run':
      return { ...done, release: { ...release, cancelSent: true } };
    case 'keep_run':
      return { ...done, release: { ...release, kept: true } };
    case 'end_incarnation':
      return { ...done, release: { ...release, incarnationEnded: true } };
    default:
      return done;
  }
}

function giveUp(
  supervision: CloudRunSupervision,
  action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  now: Date,
): CloudRunSupervision {
  const longest =
    CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[
      CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS.length - 1
    ] ?? CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS;
  switch (action.kind) {
    case 'begin_incarnation':
    case 'place':
    case 'create_sandbox':
    case 'start_process':
      return { ...startRelease(supervision, 'abandon', now), wakeAt: now };
    case 'launch_run':
      return {
        ...startRelease({ ...supervision, launched: true }, 'host_lost', now),
        wakeAt: now,
      };
    case 'renew_lease':
    case 'resume_in_place': {
      const unrenewed: CloudRunSupervision = {
        ...supervision,
        leaseRenewAt: null,
        leaseRenewFailures: 0,
        retry: action.kind === 'renew_lease' ? supervision.retry : null,
        wakeAt: now,
      };
      return supervision.phase === 'releasing'
        ? unrenewed
        : { ...startRelease(unrenewed, 'pause', now), wakeAt: now };
    }
    case 'save_run':
    case 'cancel_run':
    case 'keep_run':
      return releaseStepDone(supervision, action, now);
    case 'end_incarnation':
      return releaseStepDone(supervision, action, now);
    case 'delete_sandbox':
    case 'record_run':
    case 'finish':
      return {
        ...supervision,
        retry: {
          action: action.kind,
          attempts: CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS,
          dueAt: after(now, longest),
        },
        wakeAt: capByLease(supervision, after(now, longest)),
      };
  }
}
