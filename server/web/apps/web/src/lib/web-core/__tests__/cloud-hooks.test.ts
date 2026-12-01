// CAN-6882 (cloud pipelines CP-48): a cloud worktree's hook workflows start
// in the cloud when their trigger fires. Each event records one
// `core.initiatedWork.run` per worktree, hook and occurrence, so an event
// reported again (a redelivered webhook, a replayed pre-commit report)
// records nothing new and starts nothing; its workflow actions wait their
// turn on the worktree durably and start their cloud run once; and the run's
// record lists its gates, the runs it started, and why it stopped.

// The store and the run service are reached only through the ports below.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import type {
  InitiatedWorkRunRecord,
  OperationFailure,
  OperationOrigin,
} from '@canopy/protocol/canopy-core';
import type { HookTriggerName } from '@canopy/protocol/hook-triggers';
import {
  cloudHookActionsFor,
  cloudHookDefinitionId,
  readCloudHookActions,
  cloudHookTemplateValues,
  interpolateCloudHookInputs,
  type CloudHookAction,
} from '../cloud-hook-config';
import {
  CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX,
  CLOUD_HOOK_EVENT_ATTEMPTS_MAX,
  CLOUD_HOOK_LAUNCH_LEASE_MS,
  CLOUD_HOOK_ORPHAN_GRACE_MS,
  CLOUD_HOOK_RECHECK_MS,
  cloudHookReceiptKey,
  cloudHookStartKey,
  cloudHookRetryDelayMs,
  createCloudHooks,
  planCloudHookLaunches,
  type CloudHookDeps,
  type CloudHookEvent,
  type CloudHookEventChange,
  type CloudHookFiring,
  type CloudHookPendingEvent,
  type CloudHookFiringChange,
  type CloudHookFiringDraft,
  type CloudHookStore,
  type CloudHookWorktree,
} from '../cloud-hooks';
import type { CloudRunProjectFileSource } from '../cloud-run-project-definitions';
import { createCloudPullRequestHookObserver } from '../cloud-pull-request-hooks';
import {
  CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX,
  CLOUD_RUN_PRECOMMIT_RECONCILE_WINDOW_MS,
  cloudRunPrecommitAnswers,
  cloudRunPrecommitHookEvent,
  reconcileCloudRunPrecommitHooks,
} from '../cloud-run-precommit';
import type { CloudRunStartRequest } from '../cloud-run-service';
import {
  CloudRunLocationSchema,
  type CloudRunLocation,
} from '../cloud-run-location';
import { refuse } from '../operations';
import { webCoreTestSession } from './outcome';
import { runCloudHookLoop } from '../../../worker/cloud-run-supervisor-worker';

const NOW = new Date('2026-11-14T12:00:00.000Z');
const WORKTREE = '11111111-1111-4111-8111-111111111111';
const OTHER_WORKTREE = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const ORG = '44444444-4444-4444-8444-444444444444';
const RUN = '55555555-5555-4555-8555-555555555555';

const PULL_REQUEST = {
  repository: 'acme/widgets',
  number: 42,
  url: 'https://github.com/acme/widgets/pull/42',
  branch: 'feature/hooks',
  baseBranch: 'main',
};

function worktreeOf(worktreeId: string): CloudHookWorktree {
  return {
    worktreeId,
    projectId: PROJECT,
    name: 'otter',
    userId: 7,
    principalId: 'user:u-7',
    runOwner: 'personal',
    operationOwner: { kind: 'principal', id: 'user:u-7' },
    projectOwner: { kind: 'personal' },
  };
}

function pipeline(
  definitionId: string | null,
  options: {
    inputs?: Record<string, string>;
    allowConcurrency?: boolean;
    label?: string;
  } = {},
): CloudHookAction {
  return {
    kind: 'pipeline',
    definitionId,
    label: options.label ?? definitionId ?? 'bundled/review',
    inputs: options.inputs ?? {},
    allowConcurrency: options.allowConcurrency ?? false,
  };
}

interface MemoryRun {
  readonly operationId: string;
  readonly receiptKey: string;
  readonly origin: OperationOrigin;
  /** The drafts recorded with the receipt. */
  readonly drafts: readonly CloudHookFiringDraft[];
  readonly worktree: CloudHookWorktree;
  readonly createdAt: Date;
  status: 'queued' | 'completed' | 'failed';
  record: InitiatedWorkRunRecord | null;
  failure: OperationFailure | null;
}

interface MemoryFiring {
  seq: number;
  firing: CloudHookFiring;
}

/** The store's semantics in memory: receipts, firings and the worktree's runs. */
class MemoryHookStore implements CloudHookStore {
  readonly worktrees = new Map<string, CloudHookWorktree>();
  readonly runs = new Map<string, MemoryRun>();
  readonly receipts = new Map<string, string>();
  readonly firings: MemoryFiring[] = [];
  /** The worktree's active cloud runs: their start keys by execution id. */
  readonly active = new Map<string, Map<string, string | null>>();
  /** The process dies after the next record, before its firings. */
  crashAfterRecord = false;
  readonly events = new Map<
    string,
    {
      event: CloudHookEvent;
      status: 'pending' | 'dispatched' | 'failed';
      attempts: number;
      nextAttemptAt: Date | null;
    }
  >();
  /** The next completions fail. */
  completeFailures = 0;
  /** Fails the next writes that record a start. */
  launchedSettleFailures = 0;
  /** The hook runs recorded, by their start keys. */
  readonly runsByKey = new Map<string, string>();
  private claims = 0;
  private seq = 0;

  constructor(worktreeIds: readonly string[] = [WORKTREE]) {
    for (const id of worktreeIds) this.worktrees.set(id, worktreeOf(id));
  }

  async worktree(worktreeId: string): Promise<CloudHookWorktree | null> {
    return this.worktrees.get(worktreeId) ?? null;
  }

  async recordRun(input: {
    receiptKey: string;
    worktree: CloudHookWorktree;
    origin: OperationOrigin;
    drafts: readonly CloudHookFiringDraft[];
    now: Date;
  }): Promise<{ operationId: string; created: boolean }> {
    const known = this.receipts.get(input.receiptKey);
    const operationId = known ?? `op-${this.runs.size + 1}`;
    if (known === undefined) {
      this.receipts.set(input.receiptKey, operationId);
      this.runs.set(operationId, {
        operationId,
        receiptKey: input.receiptKey,
        origin: input.origin,
        drafts: input.drafts,
        worktree: input.worktree,
        createdAt: input.now,
        status: 'queued',
        record: null,
        failure: null,
      });
      if (this.crashAfterRecord) {
        this.crashAfterRecord = false;
        throw new Error('The process died.');
      }
    }
    // Firings come from the recorded drafts, never the caller's.
    this.addFirings(operationId, input.worktree, this.run(operationId).drafts);
    return { operationId, created: known === undefined };
  }

  private addFirings(
    operationId: string,
    worktree: CloudHookWorktree,
    drafts: readonly CloudHookFiringDraft[],
  ): void {
    for (const draft of drafts) {
      if (
        this.firings.some(
          (entry) =>
            entry.firing.operationId === operationId &&
            entry.firing.actionIndex === draft.actionIndex,
        )
      )
        continue;
      this.seq += 1;
      this.firings.push({
        seq: this.seq,
        firing: {
          id: `firing-${this.seq}`,
          operationId,
          actionIndex: draft.actionIndex,
          worktreeId: worktree.worktreeId,
          projectId: worktree.projectId,
          userId: worktree.userId,
          status: draft.status,
          allowConcurrency: draft.allowConcurrency,
          launch: draft.launch,
          executionId: null,
          waited: false,
          attempts: 0,
          nextAttemptAt: null,
          leaseExpiresAt: null,
          claimToken: null,
          message: draft.message,
          failureCode: draft.failureCode,
        },
      });
    }
  }

  async firingsOf(operationId: string): Promise<CloudHookFiring[]> {
    return this.firings
      .filter((entry) => entry.firing.operationId === operationId)
      .map((entry) => entry.firing);
  }

  async unsettledRuns(limit: number): Promise<string[]> {
    return [...this.runs.values()]
      .filter((run) => {
        if (run.status !== 'queued') return false;
        const firings = this.firings.filter(
          (entry) => entry.firing.operationId === run.operationId,
        );
        return (
          firings.length > 0 &&
          firings.every(
            (entry) =>
              entry.firing.status !== 'waiting' &&
              entry.firing.status !== 'launching',
          )
        );
      })
      .map((run) => run.operationId)
      .slice(0, limit);
  }

  async dueWorktrees(now: Date, limit: number): Promise<string[]> {
    // The worktree whose due firing waited longest first.
    const due = new Map<string, number>();
    for (const { seq, firing } of this.firings) {
      const waiting =
        firing.status === 'waiting' &&
        (firing.nextAttemptAt === null ||
          firing.nextAttemptAt.getTime() <= now.getTime());
      const lapsed =
        firing.status === 'launching' &&
        firing.leaseExpiresAt !== null &&
        firing.leaseExpiresAt.getTime() <= now.getTime();
      if (!waiting && !lapsed) continue;
      const at =
        firing.nextAttemptAt?.getTime() ??
        firing.leaseExpiresAt?.getTime() ??
        seq;
      due.set(
        firing.worktreeId,
        Math.min(due.get(firing.worktreeId) ?? at, at),
      );
    }
    return [...due.entries()]
      .sort((left, right) => left[1] - right[1])
      .map(([worktreeId]) => worktreeId)
      .slice(0, limit);
  }

  async restoreOrphans(cutoff: Date, limit: number): Promise<number> {
    let restored = 0;
    for (const run of this.runs.values()) {
      if (restored >= limit) break;
      if (
        run.status !== 'queued' ||
        run.createdAt.getTime() > cutoff.getTime() ||
        this.firings.some(
          (entry) => entry.firing.operationId === run.operationId,
        )
      )
        continue;
      this.addFirings(run.operationId, run.worktree, run.drafts);
      restored += 1;
    }
    return restored;
  }

  async enqueueEvent(input: {
    receiptKey: string;
    event: CloudHookEvent;
    now: Date;
  }): Promise<void> {
    if (this.events.has(input.receiptKey)) return;
    this.events.set(input.receiptKey, {
      event: input.event,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: null,
    });
  }

  async dueEvents(now: Date, limit: number): Promise<CloudHookPendingEvent[]> {
    return [...this.events.entries()]
      .filter(
        ([, entry]) =>
          entry.status === 'pending' &&
          (entry.nextAttemptAt === null ||
            entry.nextAttemptAt.getTime() <= now.getTime()),
      )
      .slice(0, limit)
      .map(([receiptKey, entry]) => ({
        receiptKey,
        event: entry.event,
        attempts: entry.attempts,
      }));
  }

  async settleEvent(
    receiptKey: string,
    change: CloudHookEventChange,
  ): Promise<void> {
    const entry = this.events.get(receiptKey);
    if (entry === undefined || entry.status !== 'pending') return;
    if (change.status === 'pending') {
      entry.attempts = change.attempts;
      entry.nextAttemptAt = change.nextAttemptAt;
      return;
    }
    entry.status = change.status;
  }

  async claim(input: {
    worktreeId: string;
    now: Date;
    leaseUntil: Date;
    recheckAt: Date;
    plan: typeof planCloudHookLaunches;
  }): Promise<CloudHookFiring[]> {
    const open = this.firings
      .filter(
        (entry) =>
          entry.firing.worktreeId === input.worktreeId &&
          (entry.firing.status === 'waiting' ||
            entry.firing.status === 'launching'),
      )
      .sort((left, right) => left.seq - right.seq);
    const decided = input.plan({
      firings: open.map((entry) => entry.firing),
      activeRunKeys: [
        ...new Set(this.active.get(input.worktreeId)?.values() ?? []),
      ],
      now: input.now,
    });
    const claimed: CloudHookFiring[] = [];
    this.claims += 1;
    const claimToken = `claim-${this.claims}`;
    for (const entry of open) {
      if (decided.wait.includes(entry.firing.id))
        entry.firing = {
          ...entry.firing,
          status: 'waiting',
          leaseExpiresAt: null,
          claimToken: null,
          waited: true,
          nextAttemptAt: input.recheckAt,
        };
      if (decided.launch.includes(entry.firing.id)) {
        entry.firing = {
          ...entry.firing,
          status: 'launching',
          leaseExpiresAt: input.leaseUntil,
          claimToken,
        };
        claimed.push(entry.firing);
      }
    }
    return claimed;
  }

  async settle(
    held: Pick<CloudHookFiring, 'id' | 'claimToken'>,
    change: CloudHookFiringChange,
  ): Promise<boolean> {
    const entry = this.firings.find(
      (candidate) => candidate.firing.id === held.id,
    );
    if (entry === undefined) throw new Error(`No firing ${held.id}.`);
    // A claim another drain took over since settles nothing.
    if (
      held.claimToken === null ||
      entry.firing.status !== 'launching' ||
      entry.firing.claimToken !== held.claimToken
    )
      return false;
    if (change.status === 'launched' && this.launchedSettleFailures > 0) {
      this.launchedSettleFailures -= 1;
      throw new Error('database unavailable');
    }
    const released = { leaseExpiresAt: null, claimToken: null };
    switch (change.status) {
      case 'launched':
        entry.firing = {
          ...entry.firing,
          ...released,
          status: 'launched',
          executionId: change.executionId,
          nextAttemptAt: null,
          message: null,
        };
        return true;
      case 'refused':
      case 'failed':
        entry.firing = {
          ...entry.firing,
          ...released,
          status: change.status,
          message: change.message,
          failureCode: change.failureCode,
          nextAttemptAt: null,
        };
        return true;
      case 'waiting':
        entry.firing = {
          ...entry.firing,
          ...released,
          status: 'waiting',
          attempts: change.attempts,
          nextAttemptAt: change.nextAttemptAt,
          message: change.message,
        };
        return true;
    }
  }

  async completeRun(input: {
    operationId: string;
    record: InitiatedWorkRunRecord;
    failure: OperationFailure | null;
    now: Date;
  }): Promise<void> {
    if (this.completeFailures > 0) {
      this.completeFailures -= 1;
      throw new Error('database unavailable');
    }
    const run = this.runs.get(input.operationId);
    if (run === undefined || run.status !== 'queued') return;
    run.status = input.failure === null ? 'completed' : 'failed';
    run.record = input.record;
    run.failure = input.failure;
  }

  async sweepExpired(): Promise<number> {
    return 0;
  }

  firing(operationId: string, actionIndex = 0): CloudHookFiring {
    const entry = this.firings.find(
      (candidate) =>
        candidate.firing.operationId === operationId &&
        candidate.firing.actionIndex === actionIndex,
    );
    if (entry === undefined) throw new Error('No such firing.');
    return entry.firing;
  }

  run(operationId: string): MemoryRun {
    const run = this.runs.get(operationId);
    if (run === undefined) throw new Error('No such run.');
    return run;
  }

  /** A cloud run of the worktree, a hook's when started with its key. */
  activate(
    worktreeId: string,
    executionId: string,
    startKey: string | null = null,
  ): void {
    const runs =
      this.active.get(worktreeId) ?? new Map<string, string | null>();
    runs.set(executionId, startKey);
    this.active.set(worktreeId, runs);
    if (startKey !== null) this.runsByKey.set(startKey, executionId);
  }

  async recordedRunOf(
    firing: Pick<CloudHookFiring, 'id' | 'worktreeId'>,
  ): Promise<string | null> {
    return this.runsByKey.get(cloudHookStartKey(firing.id)) ?? null;
  }

  end(executionId: string): void {
    for (const runs of this.active.values()) runs.delete(executionId);
  }
}

interface Harness {
  readonly store: MemoryHookStore;
  readonly hooks: ReturnType<typeof createCloudHooks>;
  /** Every start the service was asked for, in order. */
  readonly starts: CloudRunStartRequest[];
  /** The runs the service recorded, by idempotency key. */
  readonly recorded: Map<string, string>;
  actions: CloudHookAction[] | null;
  enabled: boolean;
  /** Fails the next starts with this error. */
  failures: unknown[];
  /** Fails the next starts after they recorded their run. */
  failuresAfterRecord: number;
  sessionless: boolean;
  clock: { now: Date };
}

function harness(
  options: { worktrees?: readonly string[]; actions?: CloudHookAction[] } = {},
): Harness {
  const store = new MemoryHookStore(options.worktrees);
  const starts: CloudRunStartRequest[] = [];
  const recorded = new Map<string, string>();
  // The deps read this object, so a test's changes to it apply at once.
  const state: Omit<Harness, 'hooks'> = {
    store,
    starts,
    recorded,
    actions: options.actions ?? [pipeline('curated:ci-fixer')],
    enabled: true,
    failures: [],
    failuresAfterRecord: 0,
    sessionless: false,
    clock: { now: NOW },
  };
  const deps: CloudHookDeps = {
    store,
    enabled: async () => state.enabled,
    actions: async () => state.actions,
    session: async (firing) =>
      state.sessionless ? null : webCoreTestSession(firing.userId),
    start: async (_session, request) => {
      starts.push(request);
      const failure = state.failures.shift();
      if (failure !== undefined) throw failure;
      // The run service's receipt: a resend answers the run it recorded.
      let executionId = recorded.get(request.idempotencyKey);
      if (executionId === undefined) {
        executionId = `run-${recorded.size + 1}`;
        recorded.set(request.idempotencyKey, executionId);
        // A started run is active in its worktree until it ends.
        store.activate(
          request.place?.worktreeId ?? '',
          executionId,
          request.idempotencyKey,
        );
      }
      // The run is recorded before admission, which can still fail.
      if (state.failuresAfterRecord > 0) {
        state.failuresAfterRecord -= 1;
        throw new Error('admission failed');
      }
      return executionId;
    },
    now: () => state.clock.now,
  };
  return Object.assign(state, { hooks: createCloudHooks(deps) });
}

function checksFailed(
  occurrenceKey = 'github:acme/widgets#42:pr:checks:fail:1',
): CloudHookEvent {
  return {
    worktreeId: WORKTREE,
    triggerName: 'pr:checks:fail',
    occurrenceKey,
    pullRequest: PULL_REQUEST,
  };
}

function later(h: Harness, ms: number): void {
  h.clock.now = new Date(h.clock.now.getTime() + ms);
}

describe('a hook firing on a cloud worktree', () => {
  it('starts its workflow in the worktree as the project owner when checks fail', async () => {
    const h = harness({
      actions: [
        pipeline('curated:ci-fixer', {
          inputs: {
            pr: '{{CANOPY_PR_NUMBER}}',
            url: 'See {{CANOPY_PR_URL}}',
            note: '{{CANOPY_PR_CURRENT_FILE}}',
            typo: '{{CANOPY_NOT_A_VALUE}}',
          },
        }),
      ],
    });
    const result = await h.hooks.fire(checksFailed());
    expect(result).toEqual({ kind: 'recorded', operationId: 'op-1' });
    expect(h.starts).toHaveLength(1);
    const [start] = h.starts;
    expect(start).toMatchObject({
      definitionId: 'curated:ci-fixer',
      owner: 'personal',
      eventName: 'dispatch',
      place: { projectId: PROJECT, worktreeId: WORKTREE },
      idempotencyKey: `cloud-hook:${h.store.firing('op-1').id}`,
      inputs: {
        pr: '42',
        url: 'See https://github.com/acme/widgets/pull/42',
        typo: '{{CANOPY_NOT_A_VALUE}}',
      },
    });
    // A local path means nothing in the cloud: the placeholder-only input goes.
    expect(start?.inputs).not.toHaveProperty('note');
    expect(start?.origin).toEqual({
      kind: 'hook',
      sourceId: 'project:pr:checks:fail',
      occurrenceKey: 'github:acme/widgets#42:pr:checks:fail:1',
      context: {
        triggerName: 'pr:checks:fail',
        target: 'project',
        invocation: 'automatic',
        pause: 'enforce',
        pullRequest: { repository: 'acme/widgets', number: 42 },
        projectOwner: { kind: 'personal' },
      },
    });
    const run = h.store.run('op-1');
    expect(run.status).toBe('completed');
    expect(run.record).toEqual({
      disposition: 'ran',
      gates: [
        { gate: 'dedup', decision: 'passed', decidedAt: NOW.toISOString() },
        { gate: 'owner', decision: 'passed', decidedAt: NOW.toISOString() },
      ],
      artifacts: [{ kind: 'pipelineExecution', id: 'run-1', actionIndex: 0 }],
      result: null,
    });
    expect(run.receiptKey).toBe(
      cloudHookReceiptKey(
        WORKTREE,
        'project:pr:checks:fail',
        'github:acme/widgets#42:pr:checks:fail:1',
      ),
    );
  });

  it('records and starts nothing for a redelivered or duplicated event', async () => {
    const h = harness();
    await h.hooks.fire(checksFailed());
    const again = await h.hooks.fire(checksFailed());
    expect(again).toEqual({ kind: 'duplicate', operationId: 'op-1' });
    expect(h.starts).toHaveLength(1);
    // A redelivery after the run ended starts nothing either.
    h.store.end('run-1');
    expect(await h.hooks.fire(checksFailed())).toEqual({
      kind: 'duplicate',
      operationId: 'op-1',
    });
    await h.hooks.drain();
    expect(h.starts).toHaveLength(1);
    // Two deliveries of one event arriving together record it once.
    const [first, second] = await Promise.all([
      h.hooks.fire(checksFailed('delivery-7')),
      h.hooks.fire(checksFailed('delivery-7')),
    ]);
    expect([first.kind, second.kind].sort()).toEqual(['duplicate', 'recorded']);
    expect(h.store.runs.size).toBe(2);
    expect(h.starts).toHaveLength(2);
    expect(new Set(h.recorded.values()).size).toBe(2);
    await h.hooks.drain();
    expect(h.starts).toHaveLength(2);
  });

  it('keys one occurrence per worktree and hook', () => {
    const occurrence = 'delivery-1';
    const key = cloudHookReceiptKey(
      WORKTREE,
      'project:pr:checks:fail',
      occurrence,
    );
    expect(
      cloudHookReceiptKey(
        WORKTREE.toUpperCase(),
        'project:pr:checks:fail',
        occurrence,
      ),
    ).toBe(key);
    expect(
      cloudHookReceiptKey(OTHER_WORKTREE, 'project:pr:checks:fail', occurrence),
    ).not.toBe(key);
    expect(
      cloudHookReceiptKey(WORKTREE, 'project:pr:merged', occurrence),
    ).not.toBe(key);
    expect(
      cloudHookReceiptKey(WORKTREE, 'project:pr:checks:fail', 'delivery-2'),
    ).not.toBe(key);
  });

  it('restores the actions a crash left unrecorded, as the event first named them', async () => {
    const h = harness();
    // The run was recorded, but the process died before its actions were.
    h.store.crashAfterRecord = true;
    await expect(h.hooks.fire(checksFailed())).rejects.toThrow(
      'The process died.',
    );
    expect(h.store.firings).toHaveLength(0);
    // The configuration changed since: the redelivery restores the first.
    h.actions = [pipeline('curated:other'), pipeline('curated:another')];
    expect(await h.hooks.fire(checksFailed())).toEqual({
      kind: 'duplicate',
      operationId: 'op-1',
    });
    expect(h.store.firings).toHaveLength(1);
    expect(h.store.firing('op-1').status).toBe('waiting');
    await h.hooks.drain();
    expect(h.starts.map((start) => start.definitionId)).toEqual([
      'curated:ci-fixer',
    ]);
    expect(h.store.run('op-1').status).toBe('completed');
  });

  it('never starts an action added to the configuration after the event', async () => {
    const h = harness();
    await h.hooks.fire(checksFailed());
    h.store.end('run-1');
    h.actions = [pipeline('curated:ci-fixer'), pipeline('curated:added-later')];
    expect(await h.hooks.fire(checksFailed())).toEqual({
      kind: 'duplicate',
      operationId: 'op-1',
    });
    await h.hooks.drain();
    expect(h.starts.map((start) => start.definitionId)).toEqual([
      'curated:ci-fixer',
    ]);
    expect(h.store.run('op-1').record?.artifacts).toHaveLength(1);
  });

  it('ends a run whose completion failed on the next sweep', async () => {
    const h = harness();
    h.store.completeFailures = 1;
    await h.hooks.fire(checksFailed());
    expect(h.store.firing('op-1').status).toBe('launched');
    expect(h.store.run('op-1').status).toBe('queued');
    // Nothing is left to drain: the sweep ends it.
    expect(await h.hooks.drain()).toBe(0);
    expect(await h.hooks.sweep()).toBe(1);
    expect(h.store.run('op-1')).toMatchObject({
      status: 'completed',
      record: { disposition: 'ran' },
    });
    expect(await h.hooks.sweep()).toBe(0);
  });

  it('records nothing while cloud workflows are off, with no hook, or for an unknown worktree', async () => {
    const h = harness();
    h.enabled = false;
    expect(await h.hooks.fire(checksFailed())).toEqual({ kind: 'disabled' });
    h.enabled = true;
    h.actions = [];
    expect(await h.hooks.fire(checksFailed())).toEqual({ kind: 'no_hooks' });
    h.actions = null;
    expect(await h.hooks.fire(checksFailed())).toEqual({ kind: 'no_hooks' });
    h.actions = [pipeline('curated:ci-fixer')];
    expect(
      await h.hooks.fire({ ...checksFailed(), worktreeId: OTHER_WORKTREE }),
    ).toEqual({ kind: 'unknown_worktree' });
    expect(h.store.runs.size).toBe(0);
    expect(h.starts).toHaveLength(0);
  });

  it('skips chat and command actions and refuses workflows only the desktop has', async () => {
    const h = harness({
      actions: [
        { kind: 'unsupported', type: 'chat' },
        pipeline(null, { label: 'bundled/bundled-code-review-multi-provider' }),
        { kind: 'unsupported', type: 'command' },
      ],
    });
    await h.hooks.fire(checksFailed());
    expect(h.starts).toHaveLength(0);
    expect(h.store.firing('op-1', 0).status).toBe('skipped');
    expect(h.store.firing('op-1', 1)).toMatchObject({
      status: 'refused',
      failureCode: 'core.pipeline.targetUnavailable',
    });
    const run = h.store.run('op-1');
    expect(run.status).toBe('failed');
    expect(run.record?.disposition).toBe('refused');
    expect(run.failure).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.pipeline.targetUnavailable',
      retry: { kind: 'never' },
    });
  });

  it('is skipped when it runs no workflow at all', async () => {
    const h = harness({ actions: [{ kind: 'unsupported', type: 'chat' }] });
    await h.hooks.fire(checksFailed());
    expect(h.store.run('op-1')).toMatchObject({
      status: 'completed',
      record: { disposition: 'skipped', artifacts: [] },
    });
  });
});

describe('a hook workflow waiting its turn on the worktree', () => {
  it('waits while a run of the worktree is active and starts once it ended', async () => {
    const h = harness();
    h.store.activate(WORKTREE, RUN);
    await h.hooks.fire(checksFailed());
    expect(h.starts).toHaveLength(0);
    expect(h.store.firing('op-1')).toMatchObject({
      status: 'waiting',
      waited: true,
    });
    // Still busy: it is decided again after the recheck, and waits again.
    later(h, CLOUD_HOOK_RECHECK_MS);
    expect(await h.hooks.drain()).toBe(0);
    h.store.end(RUN);
    // Not decided again before its recheck.
    expect(await h.hooks.drain()).toBe(0);
    later(h, CLOUD_HOOK_RECHECK_MS);
    expect(await h.hooks.drain()).toBe(1);
    expect(h.store.run('op-1').record?.gates).toContainEqual({
      gate: 'busyTarget',
      decision: 'waited',
      decidedAt: h.clock.now.toISOString(),
    });
  });

  it('puts off a waiting worktree so the drain reaches the others', async () => {
    const h = harness({ worktrees: [WORKTREE, OTHER_WORKTREE] });
    h.store.activate(WORKTREE, RUN);
    await h.hooks.fire(checksFailed());
    // The blocked worktree has left the due set until its recheck.
    expect(await h.store.dueWorktrees(h.clock.now, 1)).toEqual([]);
    h.store.activate(OTHER_WORKTREE, 'other-run');
    await h.hooks.fire({ ...checksFailed(), worktreeId: OTHER_WORKTREE });
    h.store.end('other-run');
    later(h, CLOUD_HOOK_RECHECK_MS);
    // Both are due; the one that waited longest comes first, then the other.
    expect(await h.store.dueWorktrees(h.clock.now, 2)).toEqual([
      WORKTREE,
      OTHER_WORKTREE,
    ]);
    expect(await h.hooks.drain()).toBe(1);
    expect(h.starts.map((start) => start.place?.worktreeId)).toEqual([
      OTHER_WORKTREE,
    ]);
  });

  it('starts waiting workflows one at a time, in the order they fired', async () => {
    const h = harness();
    h.store.activate(WORKTREE, RUN);
    await h.hooks.fire(checksFailed('first'));
    await h.hooks.fire(checksFailed('second'));
    h.store.end(RUN);
    later(h, CLOUD_HOOK_RECHECK_MS);
    await h.hooks.drain();
    expect(h.starts.map((start) => start.origin.occurrenceKey)).toEqual([
      'first',
    ]);
    // The first hook's run is active now: the second waits for it.
    later(h, CLOUD_HOOK_RECHECK_MS);
    await h.hooks.drain();
    expect(h.starts).toHaveLength(1);
    h.store.end('run-1');
    later(h, CLOUD_HOOK_RECHECK_MS);
    await h.hooks.drain();
    expect(h.starts.map((start) => start.origin.occurrenceKey)).toEqual([
      'first',
      'second',
    ]);
  });

  it('keeps a started run in the way when recording its start failed', async () => {
    const h = harness();
    h.store.launchedSettleFailures = 1;
    await h.hooks.fire(checksFailed('first'));
    await h.hooks.fire(checksFailed('second'));
    // The first started, but its firing retries: the second still waits.
    expect(h.starts.map((start) => start.origin.occurrenceKey)).toEqual([
      'first',
    ]);
    later(h, cloudHookRetryDelayMs(1));
    await h.hooks.drain();
    // The retry answers the run it started, nothing new.
    expect(h.starts.map((start) => start.origin.occurrenceKey)).toEqual([
      'first',
      'first',
    ]);
    expect(h.recorded.size).toBe(1);
    expect((await h.store.firingsOf('op-1'))[0]?.status).toBe('launched');
    h.store.end('run-1');
    later(h, CLOUD_HOOK_RECHECK_MS);
    await h.hooks.drain();
    expect(h.starts.map((start) => start.origin.occurrenceKey)).toEqual([
      'first',
      'first',
      'second',
    ]);
  });

  it('keeps the run a start recorded when the firing gives up', async () => {
    const h = harness();
    h.failuresAfterRecord = CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX;
    await h.hooks.fire(checksFailed('first'));
    await h.hooks.fire(checksFailed('second'));
    for (
      let attempt = 1;
      attempt < CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX;
      attempt += 1
    ) {
      later(h, cloudHookRetryDelayMs(attempt));
      await h.hooks.drain();
    }
    // Every try answered the one run; the last kept it as the firing's.
    expect(h.recorded.size).toBe(1);
    expect((await h.store.firingsOf('op-1'))[0]).toMatchObject({
      status: 'launched',
      executionId: 'run-1',
    });
    expect(h.store.run('op-1').status).toBe('completed');
    // The next hook waits for that run, then starts.
    expect(
      h.starts.filter((start) => start.origin.occurrenceKey === 'second'),
    ).toHaveLength(0);
    h.store.end('run-1');
    later(h, CLOUD_HOOK_RECHECK_MS);
    await h.hooks.drain();
    expect(
      h.starts.filter((start) => start.origin.occurrenceKey === 'second'),
    ).toHaveLength(1);
  });

  it('starts a workflow that allows concurrency at once, busy or not', async () => {
    const h = harness({
      actions: [pipeline('curated:reviewer', { allowConcurrency: true })],
    });
    h.store.activate(WORKTREE, RUN);
    await h.hooks.fire(checksFailed());
    expect(h.starts).toHaveLength(1);
    expect(h.store.run('op-1').record?.gates.map((gate) => gate.gate)).toEqual([
      'dedup',
      'owner',
    ]);
  });

  it('keeps each worktree its own line', async () => {
    const h = harness({ worktrees: [WORKTREE, OTHER_WORKTREE] });
    h.store.activate(WORKTREE, RUN);
    await h.hooks.fire(checksFailed());
    await h.hooks.fire({ ...checksFailed(), worktreeId: OTHER_WORKTREE });
    expect(h.starts.map((start) => start.place?.worktreeId)).toEqual([
      OTHER_WORKTREE,
    ]);
  });

  it('starts again a claim that lapsed, answering the run it recorded', async () => {
    const h = harness();
    h.failures.push(new Error('connection reset'));
    // A drain claimed it and died mid-start: the claim lapses, and the next
    // drain's resend of the same key answers what the first recorded.
    const firing = await (async () => {
      await h.hooks.fire(checksFailed());
      return h.store.firing('op-1');
    })();
    expect(firing).toMatchObject({ status: 'waiting', attempts: 1 });
    const claimed = await h.store.claim({
      worktreeId: WORKTREE,
      now: new Date(NOW.getTime() + cloudHookRetryDelayMs(1)),
      leaseUntil: new Date(
        NOW.getTime() + cloudHookRetryDelayMs(1) + CLOUD_HOOK_LAUNCH_LEASE_MS,
      ),
      recheckAt: new Date(
        NOW.getTime() + cloudHookRetryDelayMs(1) + CLOUD_HOOK_RECHECK_MS,
      ),
      plan: planCloudHookLaunches,
    });
    expect(claimed).toHaveLength(1);
    h.recorded.set(`cloud-hook:${firing.id}`, 'run-earlier');
    later(h, cloudHookRetryDelayMs(1) + CLOUD_HOOK_LAUNCH_LEASE_MS + 1);
    expect(await h.hooks.drain()).toBe(1);
    expect(h.store.firing('op-1')).toMatchObject({
      status: 'launched',
      executionId: 'run-earlier',
    });
    expect(new Set(h.starts.map((start) => start.idempotencyKey)).size).toBe(1);
  });
});

describe('a hook workflow whose start fails', () => {
  it('ends refused when the start is refused, with the reason', async () => {
    const h = harness();
    h.failures.push(
      refuse('failed_precondition', "This workflow can't be started by hand.", {
        code: 'core.pipeline.cloudRunRefused',
      }),
    );
    await h.hooks.fire(checksFailed());
    expect(h.store.firing('op-1')).toMatchObject({
      status: 'refused',
      message: "This workflow can't be started by hand.",
      failureCode: 'core.pipeline.cloudRunRefused',
    });
    expect(h.store.run('op-1')).toMatchObject({
      status: 'failed',
      failure: { code: 'core.pipeline.cloudRunRefused' },
    });
  });

  it('is refused at the owner gate when the project owner cannot start runs', async () => {
    const h = harness();
    h.sessionless = true;
    await h.hooks.fire(checksFailed());
    expect(h.starts).toHaveLength(0);
    const run = h.store.run('op-1');
    expect(run.failure?.code).toBe('core.initiatedWork.gate.owner');
    expect(run.record?.gates).toContainEqual(
      expect.objectContaining({ gate: 'owner', decision: 'refused' }),
    );
  });

  it('retries a failed start with backoff and starts it later', async () => {
    const h = harness();
    h.failures.push(new Error('database unavailable'));
    await h.hooks.fire(checksFailed());
    expect(h.store.firing('op-1')).toMatchObject({
      status: 'waiting',
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() + cloudHookRetryDelayMs(1)),
    });
    // Not due yet.
    expect(await h.hooks.drain()).toBe(0);
    later(h, cloudHookRetryDelayMs(1));
    expect(await h.hooks.drain()).toBe(1);
    expect(h.store.run('op-1').status).toBe('completed');
  });

  it('gives up after its last try', async () => {
    const h = harness();
    for (
      let attempt = 0;
      attempt < CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX;
      attempt += 1
    )
      h.failures.push(new Error('still down'));
    await h.hooks.fire(checksFailed());
    for (
      let attempt = 1;
      attempt < CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX;
      attempt += 1
    ) {
      later(h, cloudHookRetryDelayMs(attempt));
      await h.hooks.drain();
    }
    expect(h.store.firing('op-1')).toMatchObject({
      status: 'failed',
      failureCode: 'core.initiatedWork.run.failed',
    });
    expect(h.starts).toHaveLength(CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX);
    expect(h.store.run('op-1').status).toBe('failed');
  });

  it('backs off longer each time, up to a cap', () => {
    expect(cloudHookRetryDelayMs(1)).toBe(30_000);
    expect(cloudHookRetryDelayMs(2)).toBe(60_000);
    expect(cloudHookRetryDelayMs(20)).toBe(30 * 60_000);
  });
});

describe("a cloud worktree's hook configuration", () => {
  const CONFIG = JSON.stringify({
    version: 1,
    hooks: {
      'pr:checks:fail': [
        {
          type: 'pipeline',
          source: 'project',
          id: 'ci/fix.yaml',
          inputs: { pr: '{{CANOPY_PR_NUMBER}}', skip: 3 },
          allowPipelineConcurrency: true,
        },
        { type: 'pipeline', source: 'curated', id: 'curated:review' },
        {
          type: 'pipeline',
          source: 'bundled',
          id: 'bundled-code-review-multi-provider',
        },
        { type: 'pipeline', source: 'local', id: 'my-local' },
        { type: 'chat', prompt: 'Fix it' },
        { type: 'mystery' },
      ],
      'pr:merged': [{ type: 'command', command: 'echo done' }],
    },
  });

  it("reads a trigger's actions as the cloud runs them", () => {
    expect(cloudHookActionsFor(CONFIG, 'pr:checks:fail')).toEqual([
      {
        kind: 'pipeline',
        definitionId: 'project--ci/fix.yaml',
        label: 'project/ci/fix.yaml',
        inputs: { pr: '{{CANOPY_PR_NUMBER}}' },
        allowConcurrency: true,
      },
      {
        kind: 'pipeline',
        definitionId: 'curated:review',
        label: 'curated/curated:review',
        inputs: {},
        allowConcurrency: false,
      },
      {
        kind: 'pipeline',
        definitionId: null,
        label: 'bundled/bundled-code-review-multi-provider',
        inputs: {},
        allowConcurrency: false,
      },
      {
        kind: 'pipeline',
        definitionId: null,
        label: 'local/my-local',
        inputs: {},
        allowConcurrency: false,
      },
      { kind: 'unsupported', type: 'chat' },
    ]);
    expect(cloudHookActionsFor(CONFIG, 'pr:merged')).toEqual([
      { kind: 'unsupported', type: 'command' },
    ]);
    expect(cloudHookActionsFor(CONFIG, 'pr:create')).toEqual([]);
    expect(cloudHookActionsFor('not json', 'pr:create')).toBeNull();
    expect(cloudHookActionsFor('[]', 'pr:create')).toBeNull();
  });

  it('names only definitions the cloud serves', () => {
    expect(
      cloudHookDefinitionId({ source: 'curated', id: 'review' }),
    ).toBeNull();
    expect(
      cloudHookDefinitionId({ source: 'project', id: '../escape.yaml' }),
    ).toBeNull();
    expect(
      cloudHookDefinitionId({ source: 'project', id: 'notes.txt' }),
    ).toBeNull();
    expect(
      cloudHookDefinitionId({
        source: 'bundled',
        id: 'shared:canopy-cloud:abc',
      }),
    ).toBe('shared:canopy-cloud:abc');
  });

  it('fills in the values the cloud knows under every brand prefix', () => {
    const values = cloudHookTemplateValues({
      projectId: PROJECT,
      worktreeName: 'otter',
      pullRequest: PULL_REQUEST,
    });
    expect(values.CANOPY_PR_REPO_OWNER).toBe('acme');
    expect(values.CANOPY_PR_REPO_NAME).toBe('widgets');
    expect(values.CANOPY_PR_BRANCH).toBe('feature/hooks');
    expect(values.CANOPY_WORKSPACE_ID).toBe(PROJECT);
    expect(values.CANOPY_WORKTREE_DATA_DIR).toBe('');
    expect(
      interpolateCloudHookInputs(
        { a: '{{ CANOPY_PR_ID }}', b: '', c: '{{CANOPY_PR_QUEUE_ENTRY_ID}}' },
        values,
      ),
    ).toEqual({ a: '42', b: '' });
  });

  it('is read from the root repository at the worktree head, the first brand file it holds', async () => {
    const reads: string[] = [];
    const source: CloudRunProjectFileSource = {
      worktreeHead: async () => ({
        repository: 'acme/widgets',
        commitSha: 'a'.repeat(40),
      }),
      file: async (_userId, repository, path, commitSha) => {
        reads.push(`${repository}:${path}@${commitSha.slice(0, 1)}`);
        return path === 'canopy.json' ? new TextEncoder().encode(CONFIG) : null;
      },
    };
    const actions = await readCloudHookActions(
      source,
      { userId: 7, worktreeId: WORKTREE },
      'pr:merged',
    );
    expect(actions).toEqual([{ kind: 'unsupported', type: 'command' }]);
    expect(reads[0]).toBe('acme/widgets:canopy.json@a');
    const missing = await readCloudHookActions(
      { ...source, file: async () => null },
      { userId: 7, worktreeId: WORKTREE },
      'pr:merged',
    );
    expect(missing).toEqual([]);
    const binary = await readCloudHookActions(
      { ...source, file: async () => new Uint8Array([0xff, 0xfe]) },
      { userId: 7, worktreeId: WORKTREE },
      'pr:merged',
    );
    expect(binary).toBeNull();
  });
});

describe("a cloud run's pre-commit failure", () => {
  const WORKTREE_START = {
    location: { kind: 'worktree', projectId: PROJECT, worktreeId: WORKTREE },
  } as const;
  const REPOSITORIES = [
    {
      repoName: 'widgets',
      error: 'commit failed',
      precommitFailureError: 'lint: 2 errors',
    },
    {
      repoName: 'docs',
      error: 'commit failed',
      precommitFailureError: 'prettier',
    },
  ];
  const userOrigin: OperationOrigin = { kind: 'client', sourceId: 'user:u-7' };

  function startOf(location: unknown): { location: CloudRunLocation } {
    // The event reads only the start's location.
    return { location: CloudRunLocationSchema.parse(location) };
  }

  it("fires the worktree's pre-commit hooks once per step attempt", () => {
    const event = cloudRunPrecommitHookEvent({
      operationId: RUN,
      start: startOf(WORKTREE_START.location),
      origin: userOrigin,
      sourceEventId: 'precommit:abc',
      repositories: REPOSITORIES,
    });
    expect(event).toEqual({
      worktreeId: WORKTREE,
      triggerName: 'worktree:precommit:failure',
      occurrenceKey: `precommit:${RUN}:precommit:abc`,
      precommit: { error: 'lint: 2 errors\n\nprettier', commitMessage: '' },
    });
  });

  it('fires nothing for a global, folder or local worktree run, or a run a pre-commit hook started', () => {
    const base = {
      operationId: RUN,
      origin: userOrigin,
      sourceEventId: 'precommit:abc',
      repositories: REPOSITORIES,
    };
    expect(cloudRunPrecommitHookEvent({ ...base, start: null })).toBeNull();
    expect(
      cloudRunPrecommitHookEvent({
        ...base,
        start: startOf({ kind: 'cowork', projectId: PROJECT }),
      }),
    ).toBeNull();
    expect(
      cloudRunPrecommitHookEvent({
        ...base,
        start: startOf({
          ...WORKTREE_START.location,
          head: { branch: 'main', headSha: 'b'.repeat(40) },
        }),
      }),
    ).toBeNull();
    const hookOrigin = (triggerName: HookTriggerName): OperationOrigin => ({
      kind: 'hook',
      sourceId: `project:${triggerName}`,
      context: { triggerName },
    });
    expect(
      cloudRunPrecommitHookEvent({
        ...base,
        start: startOf(WORKTREE_START.location),
        origin: hookOrigin('worktree:precommit:failure'),
      }),
    ).toBeNull();
    // A pull request hook's run still fires them.
    expect(
      cloudRunPrecommitHookEvent({
        ...base,
        start: startOf(WORKTREE_START.location),
        origin: hookOrigin('pr:checks:fail'),
      }),
    ).not.toBeNull();
  });

  it('records the failure under the fence first, then accepts its hook event', async () => {
    const steps: string[] = [];
    const report = {
      jobId: 'build',
      stepId: 'commit',
      attempt: 1,
      iteration: 0,
      request: {
        action: 'owner.precommit.failure' as const,
        repositories: REPOSITORIES,
      },
    };
    type Report = Parameters<
      NonNullable<
        ReturnType<typeof cloudRunPrecommitAnswers>['owner.precommit.failure']
      >
    >[0];
    const answers = cloudRunPrecommitAnswers({
      record: async () => {
        steps.push('record');
      },
      guard: { carriesSecret: () => false, bytesCarrySecret: () => false },
      fire: async () => {
        steps.push('accept');
      },
      now: () => NOW,
    });
    expect(
      await answers['owner.precommit.failure']?.(report as Report),
    ).toEqual({
      status: 'owner',
      value: { kind: 'precommit.failure', recorded: true },
    });
    expect(steps).toEqual(['record', 'accept']);

    // A superseded incarnation's record is refused: nothing is accepted.
    const stale = cloudRunPrecommitAnswers({
      record: async () => {
        throw new Error('The lease epoch was superseded.');
      },
      guard: { carriesSecret: () => false, bytesCarrySecret: () => false },
      fire: async () => {
        steps.push('accept');
      },
    });
    await expect(
      stale['owner.precommit.failure']?.(report as Report),
    ).rejects.toThrow('superseded');
    expect(steps).toEqual(['record', 'accept']);

    // A recorded failure whose event couldn't be accepted is answered
    // recorded: the reconciler accepts it from the log.
    const down = cloudRunPrecommitAnswers({
      record: async () => {
        steps.push('record');
      },
      guard: { carriesSecret: () => false, bytesCarrySecret: () => false },
      fire: async () => {
        throw new Error('database unavailable');
      },
    });
    expect(await down['owner.precommit.failure']?.(report as Report)).toEqual({
      status: 'owner',
      value: { kind: 'precommit.failure', recorded: true },
    });

    // A report that carries a secret is neither recorded nor fired.
    const secret = cloudRunPrecommitAnswers({
      record: async () => {
        steps.push('secret-record');
      },
      guard: { carriesSecret: () => true, bytesCarrySecret: () => true },
      fire: async () => {
        steps.push('secret-accept');
      },
    });
    expect(await secret['owner.precommit.failure']?.(report as Report)).toEqual(
      {
        status: 'owner',
        value: { kind: 'precommit.failure', recorded: false },
      },
    );
    expect(steps).toEqual(['record', 'accept', 'record']);
  });

  it('accepts the events of recorded failures none was accepted for', async () => {
    const h = harness();
    const logged = (
      operationId: string,
      location: unknown,
      origin: OperationOrigin = userOrigin,
    ) => ({
      operationId,
      sourceEventId: 'precommit:abc',
      payload: { attempt: 1, iteration: 0, repositories: REPOSITORIES },
      origin,
      startParams: { version: 1, location },
    });
    const reads: Date[] = [];
    const accepted = await reconcileCloudRunPrecommitHooks({
      read: async (since) => {
        reads.push(since);
        return [
          logged(RUN, WORKTREE_START.location),
          // Fires nothing: a folder run, a local worktree's run, a run a
          // pre-commit hook started, and a payload that doesn't read.
          logged('folder-run', { kind: 'cowork', projectId: PROJECT }),
          logged('local-run', {
            ...WORKTREE_START.location,
            head: { branch: 'main', headSha: 'b'.repeat(40) },
          }),
          logged('hook-run', WORKTREE_START.location, {
            kind: 'hook',
            sourceId: 'project:worktree:precommit:failure',
            context: { triggerName: 'worktree:precommit:failure' },
          }),
          { ...logged('broken-run', WORKTREE_START.location), payload: {} },
        ];
      },
      enqueue: (event) => h.hooks.enqueue(event),
      now: NOW,
    });
    expect(accepted).toBe(1);
    expect(reads).toEqual([
      new Date(NOW.getTime() - CLOUD_RUN_PRECOMMIT_RECONCILE_WINDOW_MS),
    ]);
    expect([...h.store.events.values()].map((entry) => entry.event)).toEqual([
      expect.objectContaining({
        worktreeId: WORKTREE,
        triggerName: 'worktree:precommit:failure',
        occurrenceKey: `precommit:${RUN}:precommit:abc`,
        precommit: { error: 'lint: 2 errors\n\nprettier', commitMessage: '' },
      }),
    ]);
  });

  it('keeps the hook output within what a workflow input takes', () => {
    const repositories = Array.from({ length: 4 }, (_, index) => ({
      repoName: `repo-${index}`,
      error: 'commit failed',
      precommitFailureError: 'x'.repeat(16_384),
    }));
    const event = cloudRunPrecommitHookEvent({
      operationId: RUN,
      start: startOf(WORKTREE_START.location),
      origin: userOrigin,
      sourceEventId: 'precommit:abc',
      repositories,
    });
    const output = event?.precommit?.error ?? '';
    expect(output.length).toBe(CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX);
    expect(output.endsWith('[Output truncated]')).toBe(true);
    expect(CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX).toBeLessThan(65_536);
  });

  it('keeps the hook output to whole characters JSONB takes', () => {
    const kept =
      CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX - '\n\n[Output truncated]'.length;
    const outputOf = (precommitFailureError: string) =>
      cloudRunPrecommitHookEvent({
        operationId: RUN,
        start: startOf(WORKTREE_START.location),
        origin: userOrigin,
        sourceEventId: 'precommit:abc',
        repositories: [
          { repoName: 'repo', error: 'commit failed', precommitFailureError },
        ],
      })?.precommit?.error ?? '';
    // An emoji across the cut is dropped whole.
    const cut = outputOf(`${'x'.repeat(kept - 1)}\u{1F600}${'y'.repeat(100)}`);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.startsWith(`${'x'.repeat(kept - 1)}\n`)).toBe(true);
    // A lone surrogate or NUL from the hook never reaches the event.
    const raw = outputOf('bad \ud800 byte \u0000 end');
    expect(raw.isWellFormed()).toBe(true);
    expect(raw).not.toContain('\u0000');
    expect(JSON.parse(JSON.stringify(raw))).toBe(raw);
  });

  it('starts a pre-commit hook workflow with the hook output', async () => {
    const h = harness({
      actions: [
        pipeline('project--fix-precommit.yaml', {
          inputs: { output: '{{CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR}}' },
        }),
      ],
    });
    const event = cloudRunPrecommitHookEvent({
      operationId: RUN,
      start: startOf(WORKTREE_START.location),
      origin: userOrigin,
      sourceEventId: 'precommit:abc',
      repositories: REPOSITORIES,
    });
    if (event === null) throw new Error('Expected an event.');
    // The run that failed its commit is still active: the hook waits for it.
    h.store.activate(WORKTREE, RUN);
    // Accepted before the report is answered; a replayed report adds nothing.
    await h.hooks.enqueue(event);
    await h.hooks.enqueue(event);
    expect(h.store.events.size).toBe(1);
    expect(h.store.runs.size).toBe(0);
    expect(await h.hooks.dispatchEvents()).toBe(1);
    expect(await h.hooks.dispatchEvents()).toBe(0);
    expect(h.store.runs.size).toBe(1);
    h.store.end(RUN);
    later(h, CLOUD_HOOK_RECHECK_MS);
    await h.hooks.drain();
    expect(h.starts).toHaveLength(1);
    expect(h.starts[0]?.inputs).toEqual({
      output: 'lint: 2 errors\n\nprettier',
    });
  });
});

describe('an accepted hook event', () => {
  it('fires until its hooks are recorded, and gives up after its last try', async () => {
    const h = harness();
    let configDown = true;
    const deps = h.hooks;
    // The configuration can't be read for a while.
    h.actions = null;
    const event = checksFailed('delivery-9');
    await deps.enqueue(event);
    const failing = createCloudHooks({
      store: h.store,
      enabled: async () => true,
      actions: async () => {
        if (configDown) throw new Error('GitHub unavailable');
        return [pipeline('curated:ci-fixer')];
      },
      session: async (firing) => webCoreTestSession(firing.userId),
      start: async () => 'run-late',
      now: () => h.clock.now,
    });
    expect(await failing.dispatchEvents()).toBe(0);
    expect(
      h.store.events.get([...h.store.events.keys()][0] ?? ''),
    ).toMatchObject({
      status: 'pending',
      attempts: 1,
    });
    // Not due before its backoff.
    expect(await failing.dispatchEvents()).toBe(0);
    later(h, cloudHookRetryDelayMs(1));
    configDown = false;
    expect(await failing.dispatchEvents()).toBe(1);
    expect(h.store.runs.size).toBe(1);
    // Accepted again after it fired: nothing new.
    await failing.enqueue(event);
    expect(await failing.dispatchEvents()).toBe(0);
    expect(h.store.runs.size).toBe(1);

    const doomed = checksFailed('delivery-10');
    configDown = true;
    await failing.enqueue(doomed);
    for (
      let attempt = 1;
      attempt <= CLOUD_HOOK_EVENT_ATTEMPTS_MAX;
      attempt += 1
    ) {
      await failing.dispatchEvents();
      later(h, cloudHookRetryDelayMs(attempt));
    }
    const settled = [...h.store.events.values()].map((entry) => entry.status);
    expect(settled).toEqual(['dispatched', 'failed']);
  });

  it('is dispatched when its worktree runs no hook for it', async () => {
    const h = harness();
    h.actions = [];
    await h.hooks.enqueue(checksFailed('delivery-11'));
    expect(await h.hooks.dispatchEvents()).toBe(1);
    expect(h.store.runs.size).toBe(0);
    expect([...h.store.events.values()][0]?.status).toBe('dispatched');
  });
});

describe('a hook run a lost write left without actions', () => {
  it('gets its recorded actions back from the sweep after the grace', async () => {
    const h = harness();
    h.store.crashAfterRecord = true;
    await expect(h.hooks.fire(checksFailed())).rejects.toThrow(
      'The process died.',
    );
    expect(await h.hooks.sweep()).toBe(0);
    expect(h.store.firings).toHaveLength(0);
    later(h, CLOUD_HOOK_ORPHAN_GRACE_MS);
    expect(await h.hooks.sweep()).toBe(1);
    expect(h.store.firing('op-1').status).toBe('waiting');
    expect(await h.hooks.drain()).toBe(1);
    expect(h.store.run('op-1').status).toBe('completed');
  });
});

describe('the launch plan', () => {
  function firing(
    id: string,
    overrides: Partial<CloudHookFiring> = {},
  ): CloudHookFiring {
    return {
      id,
      operationId: 'op',
      actionIndex: 0,
      worktreeId: WORKTREE,
      projectId: PROJECT,
      userId: 7,
      status: 'waiting',
      allowConcurrency: false,
      launch: null,
      executionId: null,
      waited: false,
      attempts: 0,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      claimToken: null,
      message: null,
      failureCode: null,
      ...overrides,
    };
  }

  it('lets a backoff hold the line for later workflows that must run alone', () => {
    expect(
      planCloudHookLaunches({
        firings: [
          firing('a', { nextAttemptAt: new Date(NOW.getTime() + 1000) }),
          firing('b'),
          firing('c', { allowConcurrency: true }),
        ],
        activeRunKeys: [],
        now: NOW,
      }),
    ).toEqual({ launch: ['c'], wait: ['b'] });
  });

  it('makes a workflow that runs alone wait for one that allows concurrency started before it', () => {
    expect(
      planCloudHookLaunches({
        firings: [firing('a', { allowConcurrency: true }), firing('b')],
        activeRunKeys: [],
        now: NOW,
      }),
    ).toEqual({ launch: ['a'], wait: ['b'] });
  });

  it('treats a live claim as busy and puts off every due firing behind it', () => {
    expect(
      planCloudHookLaunches({
        firings: [
          firing('a', {
            status: 'launching',
            leaseExpiresAt: new Date(NOW.getTime() + 1000),
          }),
          firing('b', { waited: true }),
          firing('c'),
        ],
        activeRunKeys: [],
        now: NOW,
      }),
    ).toEqual({ launch: [], wait: ['b', 'c'] });
  });

  it('treats a reclaimed launch as busy even when it allows concurrency', () => {
    expect(
      planCloudHookLaunches({
        firings: [
          firing('a', {
            status: 'launching',
            allowConcurrency: true,
            leaseExpiresAt: new Date(NOW.getTime() - 1),
          }),
          firing('b'),
        ],
        activeRunKeys: [],
        now: NOW,
      }),
    ).toEqual({ launch: ['a'], wait: ['b'] });
  });
  it('makes a lapsed claim that recorded no run wait for another active run', () => {
    expect(
      planCloudHookLaunches({
        firings: [
          firing('a', {
            status: 'launching',
            leaseExpiresAt: new Date(NOW.getTime() - 1),
          }),
          firing('b'),
        ],
        activeRunKeys: [null],
        now: NOW,
      }),
    ).toEqual({ launch: [], wait: ['a', 'b'] });
  });

  it('starts a lapsed claim again when its own run is the active one', () => {
    expect(
      planCloudHookLaunches({
        firings: [
          firing('a', {
            status: 'launching',
            leaseExpiresAt: new Date(NOW.getTime() - 1),
          }),
          firing('b'),
        ],
        activeRunKeys: [cloudHookStartKey('a')],
        now: NOW,
      }),
    ).toEqual({ launch: ['a'], wait: ['b'] });
  });

  it("keeps a retrying firing's run in the way of the others", () => {
    const retrying = firing('a', {
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() + 1000),
    });
    // Its run started, but recording that failed: it retries in backoff.
    expect(
      planCloudHookLaunches({
        firings: [retrying, firing('b')],
        activeRunKeys: [cloudHookStartKey('a')],
        now: NOW,
      }),
    ).toEqual({ launch: [], wait: ['b'] });
    // Once due, its keyed start answers that run, still ahead of the next.
    expect(
      planCloudHookLaunches({
        firings: [{ ...retrying, nextAttemptAt: NOW }, firing('b')],
        activeRunKeys: [cloudHookStartKey('a')],
        now: NOW,
      }),
    ).toEqual({ launch: ['a'], wait: ['b'] });
    // Another firing's run blocks one that runs alone, whatever its order.
    expect(
      planCloudHookLaunches({
        firings: [firing('b')],
        activeRunKeys: [cloudHookStartKey('a')],
        now: NOW,
      }),
    ).toEqual({ launch: [], wait: ['b'] });
  });
});

describe('the supervisor worker hooks loop', () => {
  it('drains on its interval until shutdown, logging a failed drain', async () => {
    const controller = new AbortController();
    const logged: string[] = [];
    let drains = 0;
    await runCloudHookLoop({
      signal: controller.signal,
      intervalMs: 15_000,
      logger: {
        info: (event: string) => logged.push(event),
        error: (event: string) => logged.push(event),
        warn: () => undefined,
        debug: () => undefined,
      } as never,
      drain: async () => {
        drains += 1;
        if (drains === 1) throw new Error('database unavailable');
        return { launched: 1, expired: 0 };
      },
      sleep: async () => {
        if (drains >= 2) controller.abort();
      },
    });
    expect(drains).toBe(2);
    expect(logged).toEqual(['cloud_hooks.loop_error', 'cloud_hooks.drained']);
  });
});

describe('the organization a hook run belongs to', () => {
  it('starts an organization project hook under the organization', async () => {
    const h = harness();
    h.store.worktrees.set(WORKTREE, {
      ...worktreeOf(WORKTREE),
      runOwner: `org:${ORG}`,
      operationOwner: { kind: 'organization', id: ORG },
      projectOwner: { kind: 'organization', organizationId: ORG },
    });
    await h.hooks.fire(checksFailed());
    expect(h.starts[0]?.owner).toBe(`org:${ORG}`);
    expect(h.starts[0]?.origin.context).toMatchObject({
      projectOwner: { kind: 'organization', organizationId: ORG },
    });
  });
});

describe('a start that outlived its claim', () => {
  it('settles nothing once another drain took the firing over', async () => {
    const h = harness();
    // The first drain's start hangs past its claim, then is refused.
    let refuseFirst: (error: unknown) => void = () => undefined;
    const hanging = new Promise<string>((_, reject) => {
      refuseFirst = reject;
    });
    let calls = 0;
    const hooks = createCloudHooks({
      store: h.store,
      enabled: async () => true,
      actions: async () => [pipeline('curated:ci-fixer')],
      session: async (firing) => webCoreTestSession(firing.userId),
      start: async () => {
        calls += 1;
        return calls === 1 ? hanging : 'run-retaken';
      },
      now: () => h.clock.now,
    });
    const firstFire = hooks.fire(checksFailed());
    // Let the first drain claim and start.
    await new Promise((resolve) => setImmediate(resolve));
    later(h, CLOUD_HOOK_LAUNCH_LEASE_MS + 1);
    expect(await hooks.drain()).toBe(1);
    expect(h.store.firing('op-1')).toMatchObject({
      status: 'launched',
      executionId: 'run-retaken',
    });
    refuseFirst(refuse('failed_precondition', 'Refused late.'));
    await firstFire;
    expect(h.store.firing('op-1')).toMatchObject({
      status: 'launched',
      executionId: 'run-retaken',
    });
    expect(h.store.run('op-1')).toMatchObject({
      status: 'completed',
      record: { disposition: 'ran' },
    });
  });
});

describe('the PR sweep firing a cloud worktree hook', () => {
  it('launches the hook pipeline when checks fail on the PR, once', async () => {
    const h = harness({
      actions: [
        pipeline('curated:ci-fixer', {
          inputs: { pr: '{{CANOPY_PR_NUMBER}}' },
        }),
      ],
    });
    const stored = new Map<string, unknown>();
    const hooks = createCloudPullRequestHookObserver({
      store: {
        read: async (id) => stored.get(id) ?? null,
        // The sweep accepts the events with the state; the worker fires them.
        commit: async (id, { state, events }) => {
          for (const event of events) await h.hooks.enqueue(event);
          stored.set(id, state);
          return true;
        },
      },
    });
    const sweepLook = async (status: 'pending' | 'failure') => {
      const checkpoint = await hooks.checkpoint('repository-row');
      if (checkpoint === null) throw new Error('No checkpoint.');
      await hooks.observe({
        worktreeExternalId: WORKTREE,
        checkpoint,
        observed: {
          repository: PULL_REQUEST.repository,
          number: PULL_REQUEST.number,
          url: PULL_REQUEST.url,
          state: 'open',
          headSha: 'a'.repeat(40),
          openedAt: '2026-11-01T00:00:00.000Z',
          headBranch: PULL_REQUEST.branch,
          baseBranch: PULL_REQUEST.baseBranch,
          checks: [{ key: 'run:1:build', name: 'build', status, run: null }],
          checksComplete: true,
          hasConflicts: false,
        },
      });
      await h.hooks.dispatchEvents();
    };
    await sweepLook('pending');
    expect(h.starts).toHaveLength(0);
    await sweepLook('failure');
    await sweepLook('failure');
    expect(h.starts).toHaveLength(1);
    expect(h.starts[0]).toMatchObject({
      definitionId: 'curated:ci-fixer',
      inputs: { pr: '42' },
      place: { projectId: PROJECT, worktreeId: WORKTREE },
      origin: { kind: 'hook', sourceId: 'project:pr:checks:fail' },
    });
  });
});
