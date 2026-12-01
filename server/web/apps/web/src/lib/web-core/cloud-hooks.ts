// ---------------------------------------------------------------------------
// Cloud worktree hooks (CAN-6882, plan CP-48): a cloud worktree's hook
// workflows start in the cloud when their trigger fires, as desktop starts a
// local worktree's.
//
// - An event names its worktree, its trigger and an occurrence key that
//   names the event once however often it is reported: a pull request state
//   advance, a run's step attempt, or a webhook delivery. It is the receipt
//   of one `core.initiatedWork.run` operation per worktree, hook and
//   occurrence (CAN-4144), so an event reported again records nothing new
//   and starts nothing.
// - The run's origin is the hook (`project:<trigger>`), its owner the
//   project's owner, and its actions are read from the worktree's project
//   configuration (`cloud-hook-config.ts`) and frozen with the event's
//   values.
// - Each action is a durable firing (`web_core_cloud_hook_firings`). A
//   workflow action that doesn't allow concurrency waits until no cloud run
//   of the worktree is active and no earlier firing of it waits, as desktop
//   queues one behind its active runs; one that allows it starts at once.
//   The supervisor worker drains the waits (`drain`); a start is keyed by
//   its firing, so a retried or lapsed start answers the run it recorded.
// - A refused start (the definition, the owner, the trigger it doesn't
//   declare) ends its firing; any other failure retries with backoff until
//   it gives up. The operation ends once every action has: its record lists
//   the gates, the runs it started as artifacts, and why it stopped.
// - Nothing is recorded while the project's person can't run cloud
//   workflows, or when the trigger runs no action.
// ---------------------------------------------------------------------------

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

/** The receipt caller of every hook run the cloud records. */
export const CLOUD_HOOK_CALLER = 'cloud-hooks';
/** How long a claimed start holds its firing before another drain retries it. */
export const CLOUD_HOOK_LAUNCH_LEASE_MS = 2 * 60_000;
/** The starts a firing tries before it fails. */
export const CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX = 8;
const CLOUD_HOOK_RETRY_BASE_MS = 30_000;
const CLOUD_HOOK_RETRY_MAX_MS = 30 * 60_000;
/** The most worktrees one drain decides for. */
export const CLOUD_HOOK_DRAIN_WORKTREES_MAX = 100;
/** The most ended hook runs one sweep deletes. */
export const CLOUD_HOOK_SWEEP_MAX = 200;
/** How long a firing waiting behind other work waits before it is decided again. */
export const CLOUD_HOOK_RECHECK_MS = 30_000;
/** How old a hook run with no actions must be before the sweep restores them. */
export const CLOUD_HOOK_ORPHAN_GRACE_MS = 2 * 60_000;
/** The tries a pending event gets before it fails. */
export const CLOUD_HOOK_EVENT_ATTEMPTS_MAX = 8;
/** The most pending events one dispatch fires. */
export const CLOUD_HOOK_EVENTS_MAX = 100;
/** How often the supervisor worker drains the waits. */
export const CLOUD_HOOK_DRAIN_INTERVAL_MS = 15_000;

/** One trigger firing on one cloud worktree. */
export interface CloudHookEvent {
  /** The cloud worktree's external id. */
  readonly worktreeId: string;
  readonly triggerName: HookTriggerName;
  /** Names the event once, however often it is reported. */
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

/** A `CloudHookEvent` as an accepted event stores it. */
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

/** A cloud worktree a hook can fire on, and who its runs belong to. */
export interface CloudHookWorktree {
  readonly worktreeId: string;
  readonly projectId: string;
  readonly name: string | null;
  /** The project's person, whose session starts the runs. */
  readonly userId: number;
  readonly principalId: string;
  /** The run owner a start names: `personal` or `org:<uuid>`. */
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

/** A workflow action's start, frozen when its event fired. */
export interface CloudHookStoredLaunch {
  readonly definitionId: string;
  readonly runOwner: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly origin: OperationOrigin;
}

/** One action of a firing, as recorded. */
export interface CloudHookFiring {
  /** The firing's external id: its start's idempotency key. */
  readonly id: string;
  /** The hook run's operation id. */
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
  /** The claim it is launching under; null while it isn't launching. */
  readonly claimToken: string | null;
  readonly message: string | null;
  readonly failureCode: string | null;
}

/** What a new firing records for one action. */
export interface CloudHookFiringDraft {
  readonly actionIndex: number;
  readonly status: 'waiting' | 'skipped' | 'refused';
  readonly allowConcurrency: boolean;
  readonly launch: CloudHookStoredLaunch | null;
  readonly message: string | null;
  readonly failureCode: string | null;
}

/** How a claimed or waiting firing changes. */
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

/** What a launch decision does with a worktree's open firings. */
export interface CloudHookLaunchPlan {
  /** Firings to claim and start now. */
  readonly launch: readonly string[];
  /**
   * Due firings that wait behind other work of the worktree: decided again
   * after `CLOUD_HOOK_RECHECK_MS`, so the drain moves on to other worktrees.
   */
  readonly wait: readonly string[];
}

export type CloudHookLaunchPlanner = (input: {
  readonly firings: readonly CloudHookFiring[];
  /**
   * The start keys of the worktree's cloud runs not yet ended, null for a
   * run started without one: a firing's own run (`cloudHookStartKey`) is
   * answered again by its keyed start, any other blocks it.
   */
  readonly activeRunKeys: readonly (string | null)[];
  readonly now: Date;
}) => CloudHookLaunchPlan;

export interface CloudHookStore {
  /** The worktree when a hook may fire on it now, else null. */
  worktree(worktreeId: string): Promise<CloudHookWorktree | null>;
  /**
   * Records the hook run once per receipt key, with its actions' drafts in
   * the same write, then makes sure each recorded draft has its firing. A
   * retry answers the run the first recorded (`created: false`) and
   * restores only that run's drafts, whatever the configuration says now.
   */
  recordRun(input: {
    readonly receiptKey: string;
    readonly worktree: CloudHookWorktree;
    readonly origin: OperationOrigin;
    readonly drafts: readonly CloudHookFiringDraft[];
    readonly now: Date;
  }): Promise<{ readonly operationId: string; readonly created: boolean }>;
  firingsOf(operationId: string): Promise<CloudHookFiring[]>;
  /** Hook runs not yet ended whose every action has; at most `limit`. */
  unsettledRuns(limit: number): Promise<string[]>;
  /**
   * Adds the firings of hook runs recorded before `cutoff` that have none
   * (a write lost after the record), from their recorded drafts; answers
   * how many runs it restored.
   */
  restoreOrphans(cutoff: Date, limit: number): Promise<number>;
  /** Accepts an event once per receipt key; an accepted one is kept as it is. */
  enqueueEvent(input: {
    readonly receiptKey: string;
    readonly event: CloudHookEvent;
    readonly now: Date;
  }): Promise<void>;
  /** Pending events due to fire, oldest first. */
  dueEvents(now: Date, limit: number): Promise<CloudHookPendingEvent[]>;
  settleEvent(receiptKey: string, change: CloudHookEventChange): Promise<void>;
  /**
   * Worktrees with a firing due or a start whose claim lapsed, the one
   * waiting longest first, so no worktree waits behind others forever.
   */
  dueWorktrees(now: Date, limit: number): Promise<string[]>;
  /**
   * Under the worktree's lock: its open firings, oldest first, and its
   * active cloud runs go through `plan`; the launches are claimed until
   * `leaseUntil`, and the waits marked and put off until `recheckAt`.
   * Answers the claimed firings.
   */
  claim(input: {
    readonly worktreeId: string;
    readonly now: Date;
    readonly leaseUntil: Date;
    readonly recheckAt: Date;
    readonly plan: CloudHookLaunchPlanner;
  }): Promise<CloudHookFiring[]>;
  /**
   * Settles a launching firing, only while the claim it was handed still
   * holds it; answers false when another drain has reclaimed it since.
   */
  settle(
    firing: Pick<CloudHookFiring, 'id' | 'claimToken'>,
    change: CloudHookFiringChange,
  ): Promise<boolean>;
  /**
   * The cloud run a firing's keyed start recorded in its worktree, if any:
   * a start can record its run and still fail (its admission, or the
   * answer), so a firing that gives up keeps that run as its own.
   */
  recordedRunOf(
    firing: Pick<CloudHookFiring, 'id' | 'worktreeId'>,
  ): Promise<string | null>;
  /** Ends the hook run with its record, unless it already ended. */
  completeRun(input: {
    readonly operationId: string;
    readonly record: InitiatedWorkRunRecord;
    readonly failure: OperationFailure | null;
    readonly now: Date;
  }): Promise<void>;
  /** Deletes ended hook runs past their retention; answers how many. */
  sweepExpired(now: Date, limit: number): Promise<number>;
}

export interface CloudHookDeps {
  readonly store: CloudHookStore;
  /** Whether cloud workflows are on for the worktree's person. */
  enabled(worktree: CloudHookWorktree): Promise<boolean>;
  /**
   * The actions `triggerName` runs on the worktree; null when its project
   * configuration can't be read as one. Throws when it can't be read now.
   */
  actions(
    worktree: CloudHookWorktree,
    triggerName: HookTriggerName,
  ): Promise<CloudHookAction[] | null>;
  /** The firing's person's session for the start; null when they can't start runs. */
  session(firing: CloudHookFiring): Promise<WebCoreSession | null>;
  /** Starts a cloud run; answers its execution id. */
  start(
    session: WebCoreSession,
    request: CloudRunStartRequest,
  ): Promise<string>;
  now(): Date;
  log?(event: string, data: Record<string, unknown>): void;
}

/** What a reported event came to. */
export type CloudHookFireResult =
  | { readonly kind: 'unknown_worktree' }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'no_hooks' }
  | { readonly kind: 'recorded'; readonly operationId: string }
  | { readonly kind: 'duplicate'; readonly operationId: string };

/** An accepted event that hasn't fired yet. */
export interface CloudHookPendingEvent {
  readonly receiptKey: string;
  /** Null when its stored value no longer reads as an event. */
  readonly event: CloudHookEvent | null;
  readonly attempts: number;
}

/** How a pending event changes. */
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
  /** Records the event's hook run once and starts what can start now. */
  fire(event: CloudHookEvent): Promise<CloudHookFireResult>;
  /**
   * Accepts an event durably, before its reporter is answered;
   * `dispatchEvents` fires it, until its hooks are recorded.
   */
  enqueue(event: CloudHookEvent): Promise<void>;
  /** Fires the pending events that are due; answers how many it settled. */
  dispatchEvents(): Promise<number>;
  /** Starts the firings whose turn came, on one worktree or every due one. */
  drain(worktreeId?: string): Promise<number>;
  /**
   * Restores the actions of hook runs a lost write left without any, ends
   * the ones a failed completion left open, and deletes ended runs and
   * dispatched events past their retention; answers how many it changed.
   */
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

/** The idempotency key a firing starts its cloud run with. */
export function cloudHookStartKey(firingId: string): string {
  return `cloud-hook:${firingId}`;
}

/** The hook key a project-scoped trigger fires, as desktop names it. */
export function cloudHookKey(triggerName: HookTriggerName): string {
  return `project:${triggerName}`;
}

/** The receipt key of one hook run: the worktree, hook and occurrence. */
export function cloudHookReceiptKey(
  worktreeId: string,
  hookKey: string,
  occurrenceKey: string,
): string {
  return `cloud-hook:${sha256(
    JSON.stringify([worktreeId.toLowerCase(), hookKey, occurrenceKey]),
  )}`;
}

/** The receipt an event is accepted and recorded under: once per occurrence. */
export function cloudHookEventReceiptKey(
  event: Pick<CloudHookEvent, 'worktreeId' | 'triggerName' | 'occurrenceKey'>,
): string {
  return cloudHookReceiptKey(
    event.worktreeId,
    cloudHookKey(event.triggerName),
    event.occurrenceKey,
  );
}

/** A claimed start that lapsed is decided again, as if it waited. */
function claimLive(firing: CloudHookFiring, now: Date): boolean {
  return (
    firing.status === 'launching' &&
    firing.leaseExpiresAt !== null &&
    firing.leaseExpiresAt.getTime() > now.getTime()
  );
}

/**
 * Which of a worktree's open firings (oldest first) start now: one that
 * allows concurrency once due; one that doesn't only while no other run of
 * the worktree is active or claimed to start and no earlier such firing
 * waits, so they start one at a time in order. A firing whose run already
 * exists starts again once due: its start is keyed, so it only answers or
 * admits that run. A lapsed claim is due at once, and one that recorded no
 * run waits like any other.
 */
export const planCloudHookLaunches: CloudHookLaunchPlanner = ({
  firings,
  activeRunKeys,
  now,
}) => {
  const launch: string[] = [];
  const wait: string[] = [];
  // A claim still held, or a start decided here, keeps the rest waiting.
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
      // Its run is active once started: a later one that runs alone waits.
      claimed = true;
      continue;
    }
    if (firing.allowConcurrency) continue;
    const runsBeside = activeRunKeys.some((key) => key !== own);
    if (claimed || blocked || runsBeside || !due) {
      // A due one is decided again later; one in backoff keeps its time.
      if (due) wait.push(firing.id);
      blocked = true;
      continue;
    }
    launch.push(firing.id);
    claimed = true;
  }
  return { launch, wait };
};

/** The backoff before a failed start's next try. */
export function cloudHookRetryDelayMs(attempts: number): number {
  return Math.min(
    CLOUD_HOOK_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    CLOUD_HOOK_RETRY_MAX_MS,
  );
}

const OWNER_REFUSAL = initiatedWorkGateErrorCode('owner');
const RUN_FAILED = 'core.initiatedWork.run.failed';

/**
 * A hook run's record once every action ended: its gates, the runs it
 * started, and how it ended. It ran when any action started its run; else
 * it was refused when any was refused or failed, and skipped otherwise.
 */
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

/** The firing drafts an event's actions record. */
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
        // A hook starts its workflow by hand, as desktop's does.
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
        // A run its start recorded is its own: the run service admits it as
        // any waiting run, and the worktree waits for it, not for nothing.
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
    // A replay restores the actions its first record named, never the
    // configuration's actions now.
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
      // The firings are recorded; the worker's next drain starts them.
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
          // A no-hooks or disabled answer is final too: nothing to fire.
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
          // One worktree's failure never holds back the others.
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

/** The operation kind a hook run is recorded as. */
export const CLOUD_HOOK_RUN_KIND = CORE_INITIATED_WORK_RUN_KIND;
