import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CORE_INITIATED_WORK_RUN_KIND,
  initiatedWorkGateErrorCode,
  type InitiatedWorkArtifact,
  type InitiatedWorkGateOutcome,
  type InitiatedWorkHookOriginContext,
  type InitiatedWorkRunRecord,
  type OperationFailure,
  type OperationOrigin,
  type OperationOwner,
} from '@canopy/protocol/canopy-core';
import {
  isHookTriggerName,
  type HookTriggerName,
} from '@canopy/protocol/hook-triggers';
import type { WebCoreSession } from './connections';
import {
  cloudHookTemplateValues,
  interpolateCloudHookInputs,
  type CloudHookAction,
  type CloudHookTemplateFacts,
} from './cloud-hook-config';
import type { CloudRunStartRequest } from './cloud-run-service';
import { WebCoreError } from './operations';

export const CLOUD_HOOK_CALLER = 'cloud-hooks';
export const CLOUD_HOOK_LAUNCH_LEASE_MS = 2 * 60_000;
export const CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX = 8;
const CLOUD_HOOK_RETRY_BASE_MS = 30_000;
const CLOUD_HOOK_RETRY_MAX_MS = 30 * 60_000;
export const CLOUD_HOOK_DRAIN_WORKTREES_MAX = 100;
export const CLOUD_HOOK_SWEEP_MAX = 200;
export const CLOUD_HOOK_RECHECK_MS = 30_000;
export const CLOUD_HOOK_ORPHAN_GRACE_MS = 2 * 60_000;
export const CLOUD_HOOK_EVENT_ATTEMPTS_MAX = 8;
export const CLOUD_HOOK_EVENTS_MAX = 100;
export const CLOUD_HOOK_DRAIN_INTERVAL_MS = 15_000;

export interface CloudHookEvent {
  readonly worktreeId: string;
  readonly triggerName: HookTriggerName;
  readonly occurrenceKey: string;
  readonly pullRequest?: CloudHookTemplateFacts['pullRequest'];
  readonly precommit?: CloudHookTemplateFacts['precommit'];
}

const PullRequestFactsSchema = z.strictObject({
  repository: z.string().min(3).max(201),
  number: z.int().min(1),
  url: z.string().max(2048),
  branch: z.string().max(512),
  baseBranch: z.string().max(512),
});

export const CloudHookEventSchema = z.strictObject({
  worktreeId: z.string().min(1).max(64),
  triggerName: z.custom<HookTriggerName>(
    (value) => typeof value === 'string' && isHookTriggerName(value),
  ),
  occurrenceKey: z.string().min(1).max(512),
  pullRequest: PullRequestFactsSchema.optional(),
  precommit: z
    .strictObject({
      error: z.string().max(256 * 1024),
      commitMessage: z.string().max(64 * 1024),
    })
    .optional(),
});

export interface CloudHookWorktree {
  readonly worktreeId: string;
  readonly projectId: string;
  readonly name: string | null;
  readonly userId: number;
  readonly principalId: string;
  readonly runOwner: string;
  readonly operationOwner: OperationOwner;
  readonly projectOwner: InitiatedWorkHookOriginContext['projectOwner'];
}

export type CloudHookFiringStatus =
  | 'waiting'
  | 'launching'
  | 'launched'
  | 'skipped'
  | 'refused'
  | 'failed';

export interface CloudHookStoredLaunch {
  readonly definitionId: string;
  readonly runOwner: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly origin: OperationOrigin;
}

export interface CloudHookFiring {
  readonly id: string;
  readonly operationId: string;
  readonly actionIndex: number;
  readonly worktreeId: string;
  readonly projectId: string;
  readonly userId: number;
  readonly status: CloudHookFiringStatus;
  readonly allowConcurrency: boolean;
  readonly launch: CloudHookStoredLaunch | null;
  readonly executionId: string | null;
  readonly waited: boolean;
  readonly attempts: number;
  readonly nextAttemptAt: Date | null;
  readonly leaseExpiresAt: Date | null;
  readonly claimToken: string | null;
  readonly message: string | null;
  readonly failureCode: string | null;
}

export interface CloudHookFiringDraft {
  readonly actionIndex: number;
  readonly status: 'waiting' | 'skipped' | 'refused';
  readonly allowConcurrency: boolean;
  readonly launch: CloudHookStoredLaunch | null;
  readonly message: string | null;
  readonly failureCode: string | null;
}

export type CloudHookFiringChange =
  | { readonly status: 'launched'; readonly executionId: string }
  | {
      readonly status: 'refused' | 'failed';
      readonly message: string;
      readonly failureCode: string;
    }
  | {
      readonly status: 'waiting';
      readonly attempts: number;
      readonly nextAttemptAt: Date;
      readonly message: string;
    };

export interface CloudHookLaunchPlan {
  readonly launch: readonly string[];
  readonly wait: readonly string[];
}

export type CloudHookLaunchPlanner = (input: {
  readonly firings: readonly CloudHookFiring[];
  readonly activeRunKeys: readonly (string | null)[];
  readonly now: Date;
}) => CloudHookLaunchPlan;

export interface CloudHookStore {
  worktree(worktreeId: string): Promise<CloudHookWorktree | null>;
  recordRun(input: {
    readonly receiptKey: string;
    readonly worktree: CloudHookWorktree;
    readonly origin: OperationOrigin;
    readonly drafts: readonly CloudHookFiringDraft[];
    readonly now: Date;
  }): Promise<{ readonly operationId: string; readonly created: boolean }>;
  firingsOf(operationId: string): Promise<CloudHookFiring[]>;
  unsettledRuns(limit: number): Promise<string[]>;
  restoreOrphans(cutoff: Date, limit: number): Promise<number>;
  enqueueEvent(input: {
    readonly receiptKey: string;
    readonly event: CloudHookEvent;
    readonly now: Date;
  }): Promise<void>;
  dueEvents(now: Date, limit: number): Promise<CloudHookPendingEvent[]>;
  settleEvent(receiptKey: string, change: CloudHookEventChange): Promise<void>;
  dueWorktrees(now: Date, limit: number): Promise<string[]>;
  claim(input: {
    readonly worktreeId: string;
    readonly now: Date;
    readonly leaseUntil: Date;
    readonly recheckAt: Date;
    readonly plan: CloudHookLaunchPlanner;
  }): Promise<CloudHookFiring[]>;
  settle(
    firing: Pick<CloudHookFiring, 'id' | 'claimToken'>,
    change: CloudHookFiringChange,
  ): Promise<boolean>;
  recordedRunOf(
    firing: Pick<CloudHookFiring, 'id' | 'worktreeId'>,
  ): Promise<string | null>;
  completeRun(input: {
    readonly operationId: string;
    readonly record: InitiatedWorkRunRecord;
    readonly failure: OperationFailure | null;
    readonly now: Date;
  }): Promise<void>;
  sweepExpired(now: Date, limit: number): Promise<number>;
}

export interface CloudHookDeps {
  readonly store: CloudHookStore;
  enabled(worktree: CloudHookWorktree): Promise<boolean>;
  actions(
    worktree: CloudHookWorktree,
    triggerName: HookTriggerName,
  ): Promise<CloudHookAction[] | null>;
  session(firing: CloudHookFiring): Promise<WebCoreSession | null>;
  start(
    session: WebCoreSession,
    request: CloudRunStartRequest,
  ): Promise<string>;
  now(): Date;
  log?(event: string, data: Record<string, unknown>): void;
}

export type CloudHookFireResult =
  | { readonly kind: 'unknown_worktree' }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'no_hooks' }
  | { readonly kind: 'recorded'; readonly operationId: string }
  | { readonly kind: 'duplicate'; readonly operationId: string };

export interface CloudHookPendingEvent {
  readonly receiptKey: string;
  readonly event: CloudHookEvent | null;
  readonly attempts: number;
}

export type CloudHookEventChange =
  | { readonly status: 'dispatched' }
  | { readonly status: 'failed'; readonly message: string }
  | {
      readonly status: 'pending';
      readonly attempts: number;
      readonly nextAttemptAt: Date;
      readonly message: string;
    };

export interface CloudHooks {
  fire(event: CloudHookEvent): Promise<CloudHookFireResult>;
  enqueue(event: CloudHookEvent): Promise<void>;
  dispatchEvents(): Promise<number>;
  drain(worktreeId?: string): Promise<number>;
  sweep(): Promise<number>;
}

const TERMINAL: ReadonlySet<CloudHookFiringStatus> = new Set([
  'launched',
  'skipped',
  'refused',
  'failed',
]);

export function isCloudHookFiringEnded(firing: {
  readonly status: CloudHookFiringStatus;
}): boolean {
  return TERMINAL.has(firing.status);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function cloudHookStartKey(firingId: string): string {
  return `cloud-hook:${firingId}`;
}

export function cloudHookKey(triggerName: HookTriggerName): string {
  return `project:${triggerName}`;
}

export function cloudHookReceiptKey(
  worktreeId: string,
  hookKey: string,
  occurrenceKey: string,
): string {
  return `cloud-hook:${sha256(
    JSON.stringify([worktreeId.toLowerCase(), hookKey, occurrenceKey]),
  )}`;
}

export function cloudHookEventReceiptKey(
  event: Pick<CloudHookEvent, 'worktreeId' | 'triggerName' | 'occurrenceKey'>,
): string {
  return cloudHookReceiptKey(
    event.worktreeId,
    cloudHookKey(event.triggerName),
    event.occurrenceKey,
  );
}

function claimLive(firing: CloudHookFiring, now: Date): boolean {
  return (
    firing.status === 'launching' &&
    firing.leaseExpiresAt !== null &&
    firing.leaseExpiresAt.getTime() > now.getTime()
  );
}

export const planCloudHookLaunches: CloudHookLaunchPlanner = ({
  firings,
  activeRunKeys,
  now,
}) => {
  const launch: string[] = [];
  const wait: string[] = [];
  let claimed = firings.some((firing) => claimLive(firing, now));
  let blocked = false;
  for (const firing of firings) {
    if (claimLive(firing, now)) continue;
    if (firing.status !== 'waiting' && firing.status !== 'launching') continue;
    const own = cloudHookStartKey(firing.id);
    const due =
      firing.status === 'launching' ||
      firing.nextAttemptAt === null ||
      firing.nextAttemptAt.getTime() <= now.getTime();
    if (due && (firing.allowConcurrency || activeRunKeys.includes(own))) {
      launch.push(firing.id);
      claimed = true;
      continue;
    }
    if (firing.allowConcurrency) continue;
    const runsBeside = activeRunKeys.some((key) => key !== own);
    if (claimed || blocked || runsBeside || !due) {
      if (due) wait.push(firing.id);
      blocked = true;
      continue;
    }
    launch.push(firing.id);
    claimed = true;
  }
  return { launch, wait };
};

export function cloudHookRetryDelayMs(attempts: number): number {
  return Math.min(
    CLOUD_HOOK_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    CLOUD_HOOK_RETRY_MAX_MS,
  );
}

const OWNER_REFUSAL = initiatedWorkGateErrorCode('owner');
const RUN_FAILED = 'core.initiatedWork.run.failed';

export function cloudHookRunRecord(
  firings: readonly CloudHookFiring[],
  decidedAt: Date,
): {
  readonly record: InitiatedWorkRunRecord;
  readonly failure: OperationFailure | null;
} {
  const at = decidedAt.toISOString();
  const gates: InitiatedWorkGateOutcome[] = [
    { gate: 'dedup', decision: 'passed', decidedAt: at },
  ];
  const ownerRefused = firings.find(
    (firing) => firing.failureCode === OWNER_REFUSAL,
  );
  gates.push(
    ownerRefused === undefined
      ? { gate: 'owner', decision: 'passed', decidedAt: at }
      : {
          gate: 'owner',
          decision: 'refused',
          decidedAt: at,
          ...(ownerRefused.message === null
            ? {}
            : { message: ownerRefused.message }),
        },
  );
  if (firings.some((firing) => firing.waited))
    gates.push({ gate: 'busyTarget', decision: 'waited', decidedAt: at });
  const artifacts: InitiatedWorkArtifact[] = firings.flatMap((firing) =>
    firing.status === 'launched' && firing.executionId !== null
      ? [
          {
            kind: 'pipelineExecution' as const,
            id: firing.executionId,
            actionIndex: firing.actionIndex,
          },
        ]
      : [],
  );
  const stopped = firings.find(
    (firing) => firing.status === 'refused' || firing.status === 'failed',
  );
  const disposition =
    artifacts.length > 0
      ? 'ran'
      : stopped !== undefined
        ? 'refused'
        : 'skipped';
  const record: InitiatedWorkRunRecord = {
    disposition,
    gates,
    artifacts,
    result: null,
  };
  if (disposition !== 'refused' || stopped === undefined)
    return { record, failure: null };
  return {
    record,
    failure: {
      kind: 'failed_precondition',
      message: stopped.message ?? "The hook's workflow didn't start.",
      retry: { kind: 'never' },
      code: stopped.failureCode ?? RUN_FAILED,
      details: record,
    },
  };
}

export function cloudHookFiringDrafts(input: {
  readonly actions: readonly CloudHookAction[];
  readonly worktree: CloudHookWorktree;
  readonly event: CloudHookEvent;
  readonly origin: OperationOrigin;
}): CloudHookFiringDraft[] {
  const values = cloudHookTemplateValues({
    projectId: input.worktree.projectId,
    worktreeName: input.worktree.name,
    ...(input.event.pullRequest === undefined
      ? {}
      : { pullRequest: input.event.pullRequest }),
    ...(input.event.precommit === undefined
      ? {}
      : { precommit: input.event.precommit }),
  });
  return input.actions.map((action, actionIndex): CloudHookFiringDraft => {
    if (action.kind === 'unsupported')
      return {
        actionIndex,
        status: 'skipped',
        allowConcurrency: false,
        launch: null,
        message: `Cloud hooks run workflows only; this ${action.type} action runs on desktop.`,
        failureCode: null,
      };
    if (action.definitionId === null)
      return {
        actionIndex,
        status: 'refused',
        allowConcurrency: action.allowConcurrency,
        launch: null,
        message: `The workflow ${action.label} runs only on desktop. Use a curated, shared or project workflow for cloud hooks.`,
        failureCode: 'core.pipeline.targetUnavailable',
      };
    return {
      actionIndex,
      status: 'waiting',
      allowConcurrency: action.allowConcurrency,
      launch: {
        definitionId: action.definitionId,
        runOwner: input.worktree.runOwner,
        inputs: interpolateCloudHookInputs(action.inputs, values),
        origin: input.origin,
      },
      message: null,
      failureCode: null,
    };
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createCloudHooks(deps: CloudHookDeps): CloudHooks {
  const { store } = deps;
  const log = deps.log ?? ((): void => undefined);

  async function settleRunIfDone(operationId: string): Promise<void> {
    const firings = await store.firingsOf(operationId);
    if (firings.length === 0 || !firings.every(isCloudHookFiringEnded)) return;
    const now = deps.now();
    const { record, failure } = cloudHookRunRecord(firings, now);
    await store.completeRun({ operationId, record, failure, now });
  }

  async function launch(firing: CloudHookFiring): Promise<boolean> {
    const start = firing.launch;
    if (start === null) {
      await store.settle(firing, {
        status: 'refused',
        message: 'This hook action has nothing to start.',
        failureCode: RUN_FAILED,
      });
      return false;
    }
    const session = await deps.session(firing);
    if (session === null) {
      await store.settle(firing, {
        status: 'refused',
        message: "The project's owner can't start cloud workflows.",
        failureCode: OWNER_REFUSAL,
      });
      return false;
    }
    try {
      const executionId = await deps.start(session, {
        definitionId: start.definitionId,
        owner: start.runOwner,
        inputs: { ...start.inputs },
        eventName: 'dispatch',
        origin: start.origin,
        place: { projectId: firing.projectId, worktreeId: firing.worktreeId },
        idempotencyKey: cloudHookStartKey(firing.id),
      });
      await store.settle(firing, { status: 'launched', executionId });
      return true;
    } catch (error) {
      if (
        error instanceof WebCoreError &&
        error.payload.retry.kind === 'never'
      ) {
        await store.settle(firing, {
          status: 'refused',
          message: error.payload.message,
          failureCode: error.payload.code ?? RUN_FAILED,
        });
        return false;
      }
      const attempts = firing.attempts + 1;
      log('cloud_hook.start_failed', {
        firingId: firing.id,
        operationId: firing.operationId,
        attempts,
        error: errorMessage(error),
      });
      if (attempts >= CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX) {
        const recorded = await store.recordedRunOf(firing);
        await store.settle(
          firing,
          recorded !== null
            ? { status: 'launched', executionId: recorded }
            : {
                status: 'failed',
                message: "The hook's workflow couldn't start.",
                failureCode: RUN_FAILED,
              },
        );
        return recorded !== null;
      }
      await store.settle(firing, {
        status: 'waiting',
        attempts,
        nextAttemptAt: new Date(
          deps.now().getTime() + cloudHookRetryDelayMs(attempts),
        ),
        message: "The hook's workflow couldn't start yet.",
      });
      return false;
    }
  }

  async function drainWorktree(worktreeId: string): Promise<number> {
    const now = deps.now();
    const claimed = await store.claim({
      worktreeId,
      now,
      leaseUntil: new Date(now.getTime() + CLOUD_HOOK_LAUNCH_LEASE_MS),
      recheckAt: new Date(now.getTime() + CLOUD_HOOK_RECHECK_MS),
      plan: planCloudHookLaunches,
    });
    let launched = 0;
    for (const firing of claimed) {
      if (await launch(firing)) launched += 1;
      await settleRunIfDone(firing.operationId);
    }
    return launched;
  }

  async function fire(event: CloudHookEvent): Promise<CloudHookFireResult> {
    const worktree = await store.worktree(event.worktreeId);
    if (worktree === null) return { kind: 'unknown_worktree' };
    if (!(await deps.enabled(worktree))) return { kind: 'disabled' };
    const actions = await deps.actions(worktree, event.triggerName);
    if (actions === null) {
      log('cloud_hook.config_unreadable', {
        worktreeId: worktree.worktreeId,
        triggerName: event.triggerName,
      });
      return { kind: 'no_hooks' };
    }
    if (actions.length === 0) return { kind: 'no_hooks' };
    const hookKey = cloudHookKey(event.triggerName);
    const context: InitiatedWorkHookOriginContext = {
      triggerName: event.triggerName,
      target: 'project',
      invocation: 'automatic',
      pause: 'enforce',
      ...(event.pullRequest === undefined
        ? {}
        : {
            pullRequest: {
              repository: event.pullRequest.repository,
              number: event.pullRequest.number,
            },
          }),
      projectOwner: worktree.projectOwner,
    };
    const origin: OperationOrigin = {
      kind: 'hook',
      sourceId: hookKey,
      occurrenceKey: event.occurrenceKey,
      context,
    };
    const recorded = await store.recordRun({
      receiptKey: cloudHookReceiptKey(
        worktree.worktreeId,
        hookKey,
        event.occurrenceKey,
      ),
      worktree,
      origin,
      drafts: cloudHookFiringDrafts({ actions, worktree, event, origin }),
      now: deps.now(),
    });
    await settleRunIfDone(recorded.operationId);
    if (!recorded.created)
      return { kind: 'duplicate', operationId: recorded.operationId };
    try {
      await drainWorktree(worktree.worktreeId);
    } catch (error) {
      log('cloud_hook.drain_failed', {
        worktreeId: worktree.worktreeId,
        error: errorMessage(error),
      });
    }
    return { kind: 'recorded', operationId: recorded.operationId };
  }

  return {
    fire,

    async enqueue(event) {
      await store.enqueueEvent({
        receiptKey: cloudHookEventReceiptKey(event),
        event,
        now: deps.now(),
      });
    },

    async dispatchEvents() {
      let settled = 0;
      for (const pending of await store.dueEvents(
        deps.now(),
        CLOUD_HOOK_EVENTS_MAX,
      )) {
        if (pending.event === null) {
          await store.settleEvent(pending.receiptKey, {
            status: 'failed',
            message: 'The event no longer reads as a hook event.',
          });
          settled += 1;
          continue;
        }
        try {
          await fire(pending.event);
          await store.settleEvent(pending.receiptKey, { status: 'dispatched' });
          settled += 1;
        } catch (error) {
          const attempts = pending.attempts + 1;
          log('cloud_hook.event_failed', {
            worktreeId: pending.event.worktreeId,
            triggerName: pending.event.triggerName,
            attempts,
            error: errorMessage(error),
          });
          await store.settleEvent(
            pending.receiptKey,
            attempts >= CLOUD_HOOK_EVENT_ATTEMPTS_MAX
              ? { status: 'failed', message: "The hook event couldn't fire." }
              : {
                  status: 'pending',
                  attempts,
                  nextAttemptAt: new Date(
                    deps.now().getTime() + cloudHookRetryDelayMs(attempts),
                  ),
                  message: "The hook event couldn't fire yet.",
                },
          );
        }
      }
      return settled;
    },

    async drain(worktreeId) {
      const worktrees =
        worktreeId === undefined
          ? await store.dueWorktrees(deps.now(), CLOUD_HOOK_DRAIN_WORKTREES_MAX)
          : [worktreeId];
      let launched = 0;
      for (const id of worktrees) {
        try {
          launched += await drainWorktree(id);
        } catch (error) {
          log('cloud_hook.drain_failed', {
            worktreeId: id,
            error: errorMessage(error),
          });
        }
      }
      return launched;
    },

    async sweep() {
      let changed = await store.restoreOrphans(
        new Date(deps.now().getTime() - CLOUD_HOOK_ORPHAN_GRACE_MS),
        CLOUD_HOOK_SWEEP_MAX,
      );
      for (const operationId of await store.unsettledRuns(
        CLOUD_HOOK_SWEEP_MAX,
      )) {
        try {
          await settleRunIfDone(operationId);
          changed += 1;
        } catch (error) {
          log('cloud_hook.settle_failed', {
            operationId,
            error: errorMessage(error),
          });
        }
      }
      return (
        changed + (await store.sweepExpired(deps.now(), CLOUD_HOOK_SWEEP_MAX))
      );
    },
  };
}

export const CLOUD_HOOK_RUN_KIND = CORE_INITIATED_WORK_RUN_KIND;
