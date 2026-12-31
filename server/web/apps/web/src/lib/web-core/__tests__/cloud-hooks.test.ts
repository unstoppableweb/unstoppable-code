jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import type {
  WorkerPipelineHostRequest,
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

type StoreInput<K extends keyof CloudHookStore> = Parameters<
  CloudHookStore[K]
>[0];
type MemoryRun = StoreInput<'recordRun'> & {
  operationId: string;
  status: 'queued' | 'completed' | 'failed';
  record: StoreInput<'completeRun'>['record'] | null;
  failure: StoreInput<'completeRun'>['failure'];
};
function open(f: CloudHookFiring) {
  return f.status === 'waiting' || f.status === 'launching';
}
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

class MemoryHookStore implements CloudHookStore {
  readonly worktrees = new Map<string, CloudHookWorktree>();
  readonly runs = new Map<string, MemoryRun>();
  readonly firings: CloudHookFiring[] = [];
  readonly active = new Map<string, Map<string, string | null>>();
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
  completeFailures = 0;
  launchedSettleFailures = 0;
  readonly runsByKey = new Map<string, string>();
  private claims = 0;

  constructor(worktreeIds: readonly string[] = [WORKTREE]) {
    for (const id of worktreeIds) this.worktrees.set(id, worktreeOf(id));
  }

  async worktree(worktreeId: string): Promise<CloudHookWorktree | null> {
    return this.worktrees.get(worktreeId) ?? null;
  }

  async recordRun(input: StoreInput<'recordRun'>) {
    const known = [...this.runs.values()].find(
      (run) => run.receiptKey === input.receiptKey,
    );
    const operationId = known?.operationId ?? `op-${this.runs.size + 1}`;
    if (!known) {
      this.runs.set(operationId, {
        ...input,
        operationId,
        status: 'queued',
        record: null,
        failure: null,
      });
      if (this.crashAfterRecord) {
        this.crashAfterRecord = false;
        throw new Error('The process died.');
      }
    }
    this.addFirings(this.run(operationId));
    return { operationId, created: !known };
  }
  private addFirings({ operationId, worktree, drafts }: MemoryRun) {
    const { worktreeId, projectId, userId } = worktree;
    for (const draft of drafts) {
      if (
        this.firings.some(
          (f) =>
            f.operationId === operationId &&
            f.actionIndex === draft.actionIndex,
        )
      )
        continue;
      this.firings.push(
        firing(`firing-${this.firings.length + 1}`, {
          operationId,
          worktreeId,
          projectId,
          userId,
          ...draft,
        }),
      );
    }
  }
  private actionsOf(id: string) {
    return this.firings.filter((f) => f.operationId === id);
  }
  async firingsOf(id: string) {
    return this.actionsOf(id);
  }
  private queued(
    limit: number,
    match: (run: MemoryRun, actions: CloudHookFiring[]) => boolean,
  ) {
    return [...this.runs.values()]
      .filter(
        (run) =>
          run.status === 'queued' &&
          match(run, this.actionsOf(run.operationId)),
      )
      .slice(0, limit);
  }
  async unsettledRuns(limit: number) {
    return this.queued(
      limit,
      (_, actions) => actions.length > 0 && !actions.some(open),
    ).map((run) => run.operationId);
  }

  async dueWorktrees(now: Date, limit: number): Promise<string[]> {
    const due = new Map<string, number>();
    for (const [seq, firing] of this.firings.entries()) {
      if (!open(firing)) continue;
      const date =
        firing.status === 'waiting'
          ? firing.nextAttemptAt
          : firing.leaseExpiresAt;
      if (date ? date > now : firing.status === 'launching') continue;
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
    const missing = this.queued(
      limit,
      (run, actions) => run.now <= cutoff && !actions.length,
    );
    for (const run of missing) this.addFirings(run);
    return missing.length;
  }
  async enqueueEvent(input: StoreInput<'enqueueEvent'>) {
    if (this.events.has(input.receiptKey)) return;
    this.events.set(input.receiptKey, {
      event: input.event,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: null,
    });
  }

  async dueEvents(now: Date, limit: number): Promise<CloudHookPendingEvent[]> {
    return [...this.events]
      .filter(
        ([, e]) =>
          e.status === 'pending' &&
          (!e.nextAttemptAt || e.nextAttemptAt <= now),
      )
      .slice(0, limit)
      .map(([receiptKey, { event, attempts }]) => ({
        receiptKey,
        event,
        attempts,
      }));
  }

  async settleEvent(
    receiptKey: string,
    change: CloudHookEventChange,
  ): Promise<void> {
    const entry = this.events.get(receiptKey);
    if (entry === undefined || entry.status !== 'pending') return;
    Object.assign(entry, change);
  }

  async claim({
    worktreeId,
    plan,
    now,
    leaseUntil,
    recheckAt,
  }: StoreInput<'claim'>) {
    const firings = this.firings.filter(
      (f) => f.worktreeId === worktreeId && open(f),
    );
    const activeRunKeys = [
      ...new Set(this.active.get(worktreeId)?.values() ?? []),
    ];
    const { wait, launch } = plan({ firings, activeRunKeys, now });
    const claimToken = `claim-${++this.claims}`;
    const claimed: CloudHookFiring[] = [];
    for (const [i, f] of this.firings.entries()) {
      if (wait.includes(f.id))
        this.firings[i] = {
          ...f,
          status: 'waiting',
          leaseExpiresAt: null,
          claimToken: null,
          waited: true,
          nextAttemptAt: recheckAt,
        };
      if (launch.includes(f.id)) {
        const next: CloudHookFiring = {
          ...f,
          status: 'launching',
          leaseExpiresAt: leaseUntil,
          claimToken,
        };
        this.firings[i] = next;
        claimed.push(next);
      }
    }
    return claimed;
  }

  async settle(
    held: Pick<CloudHookFiring, 'id' | 'claimToken'>,
    change: CloudHookFiringChange,
  ): Promise<boolean> {
    const index = this.firings.findIndex((f) => f.id === held.id);
    const row = this.firings[index];
    if (!row) throw new Error('Missing firing');
    if (
      !held.claimToken ||
      row.status !== 'launching' ||
      row.claimToken !== held.claimToken
    )
      return false;
    if (change.status === 'launched' && this.launchedSettleFailures > 0) {
      this.launchedSettleFailures -= 1;
      throw new Error('database unavailable');
    }
    this.firings[index] = {
      ...row,
      leaseExpiresAt: null,
      claimToken: null,
      nextAttemptAt: null,
      message: null,
      ...change,
    };
    return true;
  }
  async completeRun(input: StoreInput<'completeRun'>) {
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
    const row = this.actionsOf(operationId).find(
      (f) => f.actionIndex === actionIndex,
    );
    if (!row) throw new Error('No such firing.');
    return row;
  }

  run(operationId: string): MemoryRun {
    const run = this.runs.get(operationId);
    if (run === undefined) throw new Error('No such run.');
    return run;
  }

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
  readonly starts: CloudRunStartRequest[];
  readonly recorded: Map<string, string>;
  configDown: boolean;
  actions: CloudHookAction[] | null;
  enabled: boolean;
  failures: unknown[];
  failuresAfterRecord: number;
  sessionless: boolean;
  clock: { now: Date };
}

function harness(
  options: {
    worktrees?: readonly string[];
    actions?: CloudHookAction[];
    start?: CloudHookDeps['start'];
  } = {},
): Harness {
  const store = new MemoryHookStore(options.worktrees);
  const starts: CloudRunStartRequest[] = [];
  const recorded = new Map<string, string>();
  const state: Omit<Harness, 'hooks'> = {
    store,
    starts,
    recorded,
    configDown: false,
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
    actions: async () => {
      if (state.configDown) throw new Error('GitHub unavailable');
      return state.actions;
    },
    session: async (firing) =>
      state.sessionless ? null : webCoreTestSession(firing.userId),
    start:
      options.start ??
      (async (_session, request) => {
        starts.push(request);
        const failure = state.failures.shift();
        if (failure !== undefined) throw failure;
        let executionId = recorded.get(request.idempotencyKey);
        if (executionId === undefined) {
          executionId = `run-${recorded.size + 1}`;
          recorded.set(request.idempotencyKey, executionId);
          store.activate(
            request.place?.worktreeId ?? '',
            executionId,
            request.idempotencyKey,
          );
        }
        if (state.failuresAfterRecord > 0) {
          state.failuresAfterRecord -= 1;
          throw new Error('admission failed');
        }
        return executionId;
      }),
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

async function drainRetries(h: Harness) {
  for (
    let attempt = 1;
    attempt < CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX;
    attempt += 1
  ) {
    later(h, cloudHookRetryDelayMs(attempt));
    await h.hooks.drain();
  }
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
    expect(run).toMatchObject({
      status: 'completed',
      record: {
        disposition: 'ran',
        artifacts: [{ kind: 'pipelineExecution', id: 'run-1', actionIndex: 0 }],
      },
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
    const fire = () => h.hooks.fire(checksFailed());
    await fire();
    const duplicate = { kind: 'duplicate', operationId: 'op-1' };
    expect(await fire()).toEqual(duplicate);
    expect(h.starts).toHaveLength(1);
    h.store.end('run-1');
    expect(await fire()).toEqual(duplicate);
    await h.hooks.drain();
    expect(h.starts).toHaveLength(1);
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
    const hook = 'project:pr:checks:fail';
    const occurrence = 'delivery-1';
    const key = cloudHookReceiptKey(WORKTREE, hook, occurrence);
    expect(cloudHookReceiptKey(WORKTREE.toUpperCase(), hook, occurrence)).toBe(
      key,
    );
    expect(cloudHookReceiptKey(OTHER_WORKTREE, hook, occurrence)).not.toBe(key);
    expect(
      cloudHookReceiptKey(WORKTREE, 'project:pr:merged', occurrence),
    ).not.toBe(key);
    expect(cloudHookReceiptKey(WORKTREE, hook, 'delivery-2')).not.toBe(key);
  });

  it('restores the actions a crash left unrecorded, as the event first named them', async () => {
    const h = harness();
    h.store.crashAfterRecord = true;
    await expect(h.hooks.fire(checksFailed())).rejects.toThrow(
      'The process died.',
    );
    expect(h.store.firings).toHaveLength(0);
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
    later(h, CLOUD_HOOK_RECHECK_MS);
    expect(await h.hooks.drain()).toBe(0);
    h.store.end(RUN);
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
    h.store.activate(OTHER_WORKTREE, 'other-run');
    await h.hooks.fire({ ...checksFailed(), worktreeId: OTHER_WORKTREE });
    h.store.end('other-run');
    later(h, CLOUD_HOOK_RECHECK_MS);
    expect(await h.hooks.drain()).toBe(1);
    expect(h.starts.map((start) => start.place?.worktreeId)).toEqual([
      OTHER_WORKTREE,
    ]);
  });

  it.each(['an active run', 'a lost launch write', 'a lost admission'])(
    'keeps workflows in order after %s',
    async (reason) => {
      const h = harness();
      const starts = () => h.starts.map((s) => s.origin.occurrenceKey);
      const drain = async (ms = CLOUD_HOOK_RECHECK_MS) => {
        later(h, ms);
        await h.hooks.drain();
      };
      if (reason === 'an active run') h.store.activate(WORKTREE, RUN);
      if (reason === 'a lost launch write') h.store.launchedSettleFailures = 1;
      if (reason === 'a lost admission')
        h.failuresAfterRecord = CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX;
      await h.hooks.fire(checksFailed('first'));
      await h.hooks.fire(checksFailed('second'));
      if (reason === 'an active run') {
        h.store.end(RUN);
        await drain();
        expect(starts()).toEqual(['first']);
        await drain();
        expect(starts()).toEqual(['first']);
      } else if (reason === 'a lost launch write') {
        expect(starts()).toEqual(['first']);
        await drain(cloudHookRetryDelayMs(1));
        expect(starts()).toEqual(['first', 'first']);
      } else await drainRetries(h);
      expect(h.recorded.size).toBe(1);
      expect(h.store.firing('op-1')).toMatchObject({
        status: 'launched',
        executionId: 'run-1',
      });
      expect(h.store.run('op-1').status).toBe('completed');
      const before = starts();
      expect(before).not.toContain('second');
      h.store.end('run-1');
      await drain();
      expect(starts()).toEqual([...before, 'second']);
    },
  );

  it('starts a workflow that allows concurrency at once, busy or not', async () => {
    const h = harness({
      actions: [pipeline('curated:reviewer', { allowConcurrency: true })],
    });
    h.store.activate(WORKTREE, RUN);
    await h.hooks.fire(checksFailed());
    expect(h.starts).toHaveLength(1);
    expect(h.store.run('op-1').record?.gates).toMatchObject([
      { gate: 'dedup', decision: 'passed' },
      { gate: 'owner', decision: 'passed' },
    ]);
    expect(h.store.run('op-1').status).toBe('completed');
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
    await h.hooks.fire(checksFailed());
    const firing = h.store.firing('op-1');
    expect(firing).toMatchObject({ status: 'waiting', attempts: 1 });
    later(h, cloudHookRetryDelayMs(1));
    const now = h.clock.now;
    const claimed = await h.store.claim({
      worktreeId: WORKTREE,
      now,
      leaseUntil: new Date(+now + CLOUD_HOOK_LAUNCH_LEASE_MS),
      recheckAt: new Date(+now + CLOUD_HOOK_RECHECK_MS),
      plan: planCloudHookLaunches,
    });
    expect(claimed).toHaveLength(1);
    h.recorded.set(`cloud-hook:${firing.id}`, 'run-earlier');
    later(h, CLOUD_HOOK_LAUNCH_LEASE_MS + 1);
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

  it.each(['recovery', 'exhaustion'])(
    'retries a failed hook start until %s',
    async (end) => {
      const h = harness();
      const attempts = end === 'recovery' ? 1 : CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX;
      h.failures = Array.from(
        { length: attempts },
        () => new Error('database unavailable'),
      );
      await h.hooks.fire(checksFailed());
      expect(h.store.firing('op-1')).toMatchObject({
        status: 'waiting',
        attempts: 1,
        nextAttemptAt: new Date(NOW.getTime() + cloudHookRetryDelayMs(1)),
      });
      expect(await h.hooks.drain()).toBe(0);
      if (end === 'recovery') {
        later(h, cloudHookRetryDelayMs(1));
        expect(await h.hooks.drain()).toBe(1);
        expect(h.store.run('op-1').status).toBe('completed');
        return;
      }
      await drainRetries(h);
      expect(h.store.firing('op-1')).toMatchObject({
        status: 'failed',
        failureCode: 'core.initiatedWork.run.failed',
      });
      expect(h.starts).toHaveLength(CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX);
      expect(h.store.run('op-1').status).toBe('failed');
    },
  );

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
      pipeline('project--ci/fix.yaml', {
        label: 'project/ci/fix.yaml',
        inputs: { pr: '{{CANOPY_PR_NUMBER}}' },
        allowConcurrency: true,
      }),
      pipeline('curated:review', { label: 'curated/curated:review' }),
      pipeline(null, { label: 'bundled/bundled-code-review-multi-provider' }),
      pipeline(null, { label: 'local/my-local' }),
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
    const invalid: Parameters<typeof cloudHookDefinitionId>[0][] = [
      { source: 'curated', id: 'review' },
      { source: 'project', id: '../escape.yaml' },
      { source: 'project', id: 'notes.txt' },
    ];
    for (const input of invalid)
      expect(cloudHookDefinitionId(input)).toBeNull();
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
    const read = (file = source.file) =>
      readCloudHookActions(
        { ...source, file },
        { userId: 7, worktreeId: WORKTREE },
        'pr:merged',
      );
    expect(await read()).toEqual([{ kind: 'unsupported', type: 'command' }]);
    expect(reads[0]).toBe('acme/widgets:canopy.json@a');
    expect(await read(async () => null)).toEqual([]);
    expect(await read(async () => new Uint8Array([0xff, 0xfe]))).toBeNull();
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
    return { location: CloudRunLocationSchema.parse(location) };
  }
  const folder = { kind: 'cowork', projectId: PROJECT };
  const local = {
    ...WORKTREE_START.location,
    head: { branch: 'main', headSha: 'b'.repeat(40) },
  };
  const base = {
    operationId: RUN,
    origin: userOrigin,
    sourceEventId: 'precommit:abc',
    repositories: REPOSITORIES,
    start: startOf(WORKTREE_START.location),
  };
  const hookOrigin = (triggerName: HookTriggerName): OperationOrigin => ({
    kind: 'hook',
    sourceId: `project:${triggerName}`,
    context: { triggerName },
  });
  it('fires nothing for a global, folder or local worktree run, or a run a pre-commit hook started', () => {
    for (const start of [null, startOf(folder), startOf(local)])
      expect(cloudRunPrecommitHookEvent({ ...base, start })).toBeNull();
    const fromHook = (name: HookTriggerName) =>
      cloudRunPrecommitHookEvent({ ...base, origin: hookOrigin(name) });
    expect(fromHook('worktree:precommit:failure')).toBeNull();
    expect(fromHook('pr:checks:fail')).not.toBeNull();
  });

  it.each(['accepted', 'stale lease', 'delivery failed', 'secret'])(
    'records a pre-commit failure before accepting the event (%s)',
    async (scenario) => {
      const steps: string[] = [];
      const report: WorkerPipelineHostRequest = {
        requestId: 'report',
        executionId: RUN,
        childExecutionId: null,
        owner: null,
        deadlineAt: NOW.toISOString(),
        jobId: 'build',
        stepId: 'commit',
        attempt: 1,
        iteration: 0,
        request: {
          action: 'owner.precommit.failure',
          repositories: REPOSITORIES,
        },
      };
      const secret = scenario === 'secret';
      const answers = cloudRunPrecommitAnswers({
        record: async () => {
          if (scenario === 'stale lease') throw new Error('superseded');
          steps.push('record');
        },
        guard: { carriesSecret: () => secret, bytesCarrySecret: () => secret },
        fire: async () => {
          if (scenario === 'delivery failed')
            throw new Error('database unavailable');
          steps.push('accept');
        },
        now: () => NOW,
      });
      const answer = answers['owner.precommit.failure']?.(report);
      if (scenario === 'stale lease')
        await expect(answer).rejects.toThrow('superseded');
      else
        expect(await answer).toEqual({
          status: 'owner',
          value: { kind: 'precommit.failure', recorded: !secret },
        });
      expect(steps).toEqual(
        scenario === 'accepted'
          ? ['record', 'accept']
          : scenario === 'delivery failed'
            ? ['record']
            : [],
      );
    },
  );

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
          logged('folder-run', folder),
          logged('local-run', local),
          logged(
            'hook-run',
            WORKTREE_START.location,
            hookOrigin('worktree:precommit:failure'),
          ),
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
    const event = cloudRunPrecommitHookEvent({ ...base, repositories });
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
        ...base,
        repositories: [
          { repoName: 'repo', error: 'commit failed', precommitFailureError },
        ],
      })?.precommit?.error ?? '';
    const cut = outputOf(`${'x'.repeat(kept - 1)}\u{1F600}${'y'.repeat(100)}`);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.startsWith(`${'x'.repeat(kept - 1)}\n`)).toBe(true);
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
    const event = cloudRunPrecommitHookEvent(base);
    if (event === null) throw new Error('Expected an event.');
    h.store.activate(WORKTREE, RUN);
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
    h.configDown = true;
    const event = checksFailed('delivery-9');
    await h.hooks.enqueue(event);
    expect(await h.hooks.dispatchEvents()).toBe(0);
    expect([...h.store.events.values()][0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      nextAttemptAt: new Date(h.clock.now.getTime() + 30_000),
    });
    expect(await h.hooks.dispatchEvents()).toBe(0);
    later(h, cloudHookRetryDelayMs(1));
    h.configDown = false;
    expect(await h.hooks.dispatchEvents()).toBe(1);
    expect(h.store.runs.size).toBe(1);
    await h.hooks.enqueue(event);
    expect(await h.hooks.dispatchEvents()).toBe(0);
    expect(h.store.runs.size).toBe(1);

    const doomed = checksFailed('delivery-10');
    h.configDown = true;
    await h.hooks.enqueue(doomed);
    for (
      let attempt = 1;
      attempt <= CLOUD_HOOK_EVENT_ATTEMPTS_MAX;
      attempt += 1
    ) {
      await h.hooks.dispatchEvents();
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
  const laterAt = new Date(+NOW + 1000);
  const concurrent = { allowConcurrency: true };
  const expired: Partial<CloudHookFiring> = {
    status: 'launching',
    leaseExpiresAt: new Date(+NOW - 1),
  };
  const own = [cloudHookStartKey('a')];
  const retry = { attempts: 1, nextAttemptAt: laterAt };
  const b = firing('b');
  const both = ['a', 'b'];
  it.each<[string, CloudHookFiring[], (string | null)[], string[], string[]]>([
    [
      'backoff',
      [firing('a', { nextAttemptAt: laterAt }), b, firing('c', concurrent)],
      [],
      ['c'],
      ['b'],
    ],
    ['concurrent first', [firing('a', concurrent), b], [], ['a'], ['b']],
    [
      'live claim',
      [
        firing('a', { status: 'launching', leaseExpiresAt: laterAt }),
        firing('b', { waited: true }),
        firing('c'),
      ],
      [],
      [],
      ['b', 'c'],
    ],
    [
      'reclaimed concurrent launch',
      [firing('a', { ...expired, ...concurrent }), b],
      [],
      ['a'],
      ['b'],
    ],
    ['expired with another run', [firing('a', expired), b], [null], [], both],
    ['expired with own run', [firing('a', expired), b], own, ['a'], ['b']],
    ['retry in backoff', [firing('a', retry), b], own, [], ['b']],
    [
      'retry due',
      [firing('a', { ...retry, nextAttemptAt: NOW }), b],
      own,
      ['a'],
      ['b'],
    ],
    ['active retry alone', [b], own, [], ['b']],
  ])('plans launches for %s', (_name, firings, activeRunKeys, launch, wait) => {
    expect(planCloudHookLaunches({ firings, activeRunKeys, now: NOW })).toEqual(
      { launch, wait },
    );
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
    let refuseFirst: (error: unknown) => void = () => undefined;
    const hanging = new Promise<string>((_, reject) => {
      refuseFirst = reject;
    });
    let calls = 0;
    const h = harness({
      start: async () => (++calls === 1 ? hanging : 'run-retaken'),
    });
    const { hooks } = h;
    const firstFire = hooks.fire(checksFailed());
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
