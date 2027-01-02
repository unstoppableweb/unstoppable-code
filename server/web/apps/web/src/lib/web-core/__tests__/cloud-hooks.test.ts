jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { standIn } from '@/test/stand-in';
import type {
  InitiatedWorkRunRecord,
  OperationFailure,
  OperationOrigin,
} from '@canopy/protocol/canopy-core';
import { runCloudHookLoop } from '../../../worker/cloud-run-supervisor-worker';
import {
  readCloudHookActions,
  type CloudHookAction,
} from '../cloud-hook-config';
import {
  CLOUD_HOOK_EVENT_ATTEMPTS_MAX,
  CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX,
  CLOUD_HOOK_LAUNCH_LEASE_MS,
  CLOUD_HOOK_ORPHAN_GRACE_MS,
  CLOUD_HOOK_RECHECK_MS,
  cloudHookRetryDelayMs,
  cloudHookStartKey,
  createCloudHooks,
  planCloudHookLaunches,
  type CloudHookEvent,
  type CloudHookFiring,
  type CloudHookFiringDraft,
  type CloudHookPendingEvent,
  type CloudHooks,
  type CloudHookStore,
  type CloudHookWorktree,
} from '../cloud-hooks';
import { CloudRunLocationSchema } from '../cloud-run-location';
import {
  CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX,
  cloudRunPrecommitAnswers,
  cloudRunPrecommitHookEvent,
  reconcileCloudRunPrecommitHooks,
} from '../cloud-run-precommit';
import type { CloudRunStartRequest } from '../cloud-run-service';
import { refuse } from '../operations';
import { webCoreTestSession } from './outcome';

const WORKTREE = '11111111-1111-4111-8111-11111111111a';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const ORG = '44444444-4444-4444-8444-444444444444';
const RUN = '55555555-5555-4555-8555-555555555555';

interface Run {
  readonly worktree: CloudHookWorktree;
  readonly origin: OperationOrigin;
  readonly drafts: readonly CloudHookFiringDraft[];
  readonly createdAt: Date;
  status: 'queued' | 'completed' | 'failed';
  record?: InitiatedWorkRunRecord;
  failure?: OperationFailure | null;
}
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
interface Accepted extends Mutable<CloudHookPendingEvent> {
  status: string;
  nextAttemptAt: Date | null;
}

let now: Date;
let worktrees: Map<string, CloudHookWorktree>;
let actions: CloudHookAction[] | null;
let runs: Map<string, Run>;
let firings: Mutable<CloudHookFiring>[];
let accepted: Accepted[];
let active: { worktreeId: string; id: string; key: string | null }[];
let recorded: Map<string, string>;
let starts: CloudRunStartRequest[];
let broken: string[];
let startFailures: unknown[];
let enabled: boolean;
let ownerCanStart: boolean;
let hooks: CloudHooks;

const breaks = (part: string): void => {
  const at = broken.indexOf(part);
  if (at < 0) return;
  broken.splice(at, 1);
  throw new Error(`${part} is down`);
};
const due = (at: Date | null): boolean => at === null || at <= now;

function addFirings(operationId: string, run: Run): void {
  if (firings.some((firing) => firing.operationId === operationId)) return;
  for (const draft of run.drafts)
    firings.push({
      ...draft,
      id: `firing-${firings.length + 1}`,
      operationId,
      worktreeId: run.worktree.worktreeId,
      projectId: run.worktree.projectId,
      userId: run.worktree.userId,
      executionId: null,
      waited: false,
      attempts: 0,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      claimToken: null,
    });
}

const store: CloudHookStore = {
  worktree: async (id) => worktrees.get(id) ?? null,
  recordRun: async ({ receiptKey, now: createdAt, ...input }) => {
    const known = runs.get(receiptKey);
    const run: Run = known ?? { ...input, createdAt, status: 'queued' };
    runs.set(receiptKey, run);
    if (known === undefined) breaks('recordRun');
    addFirings(receiptKey, run);
    return { operationId: receiptKey, created: known === undefined };
  },
  firingsOf: async (id) => firings.filter((one) => one.operationId === id),
  unsettledRuns: async () =>
    [...runs].flatMap(([id, run]) => (run.status === 'queued' ? [id] : [])),
  restoreOrphans: async (cutoff) => {
    const orphans = [...runs].filter(
      ([id, run]) =>
        run.createdAt <= cutoff && !firings.some((f) => f.operationId === id),
    );
    for (const [id, run] of orphans) addFirings(id, run);
    return orphans.length;
  },
  enqueueEvent: async ({ receiptKey, event }) => {
    if (accepted.some((one) => one.receiptKey === receiptKey)) return;
    accepted.push({
      receiptKey,
      event,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: null,
    });
  },
  dueEvents: async () =>
    accepted.filter(
      (one) => one.status === 'pending' && due(one.nextAttemptAt),
    ),
  settleEvent: async (receiptKey, change) => {
    for (const one of accepted)
      if (one.receiptKey === receiptKey) Object.assign(one, change);
  },
  dueWorktrees: async () => [
    ...new Set(
      firings
        .filter((firing) =>
          firing.status === 'waiting'
            ? due(firing.nextAttemptAt)
            : firing.status === 'launching' && due(firing.leaseExpiresAt),
        )
        .map((firing) => firing.worktreeId),
    ),
  ],
  claim: async ({ worktreeId, leaseUntil, recheckAt, plan }) => {
    const here = firings.filter((firing) => firing.worktreeId === worktreeId);
    const { launch, wait } = plan({
      firings: here,
      activeRunKeys: active
        .filter((run) => run.worktreeId === worktreeId)
        .map((run) => run.key),
      now,
    });
    for (const firing of here) {
      if (wait.includes(firing.id))
        Object.assign(firing, {
          status: 'waiting',
          waited: true,
          nextAttemptAt: recheckAt,
        });
      if (launch.includes(firing.id))
        Object.assign(firing, {
          status: 'launching',
          leaseExpiresAt: leaseUntil,
          claimToken: `${firing.id}@${now.getTime()}`,
        });
    }
    return here
      .filter((firing) => launch.includes(firing.id))
      .map((firing) => ({ ...firing }));
  },
  settle: async (held, change) => {
    const firing = firings.find((one) => one.id === held.id);
    if (!firing?.claimToken || firing.claimToken !== held.claimToken)
      return false;
    if (change.status === 'launched') breaks('settle');
    Object.assign(firing, { leaseExpiresAt: null, claimToken: null }, change);
    return true;
  },
  recordedRunOf: async ({ id }) => recorded.get(cloudHookStartKey(id)) ?? null,
  completeRun: async ({ operationId, record, failure }) => {
    breaks('completeRun');
    const run = runs.get(operationId);
    if (run?.status === 'queued')
      Object.assign(run, {
        record,
        failure,
        status: failure === null ? 'completed' : 'failed',
      });
  },
  sweepExpired: async () => 0,
};

const workflow = (
  definitionId: string | null = 'curated:ci-fixer',
  options: Partial<Extract<CloudHookAction, { kind: 'pipeline' }>> = {},
): CloudHookAction => ({
  kind: 'pipeline',
  definitionId,
  label: definitionId ?? 'bundled/review',
  inputs: {},
  allowConcurrency: false,
  ...options,
});
const checksFailed = (
  occurrenceKey = 'first',
  worktreeId = WORKTREE,
): CloudHookEvent => ({
  worktreeId,
  triggerName: 'pr:checks:fail',
  occurrenceKey,
  pullRequest: {
    repository: 'acme/widgets',
    number: 42,
    url: 'https://github.com/acme/widgets/pull/42',
    branch: 'feature/hooks',
    baseBranch: 'main',
  },
});
const after = (ms: number): Promise<number> => {
  now = new Date(now.getTime() + ms);
  return hooks.drain();
};
const end = (id: string): void => {
  active = active.filter((run) => run.id !== id);
};
const started = (): (string | undefined)[] =>
  starts.map((start) => start.origin.occurrenceKey);
const run = (index = 0): Run => [...runs.values()][index];

beforeEach(() => {
  now = new Date('2026-11-14T12:00:00.000Z');
  worktrees = new Map(
    [WORKTREE, OTHER, WORKTREE.toUpperCase()].map(
      (worktreeId): [string, CloudHookWorktree] => [
        worktreeId,
        {
          worktreeId,
          projectId: PROJECT,
          name: 'otter',
          userId: 7,
          principalId: 'user:u-7',
          runOwner: 'personal',
          operationOwner: { kind: 'principal', id: 'user:u-7' },
          projectOwner: { kind: 'personal' },
        },
      ],
    ),
  );
  actions = [workflow()];
  runs = new Map();
  recorded = new Map();
  firings = [];
  accepted = [];
  active = [];
  starts = [];
  broken = [];
  startFailures = [];
  enabled = true;
  ownerCanStart = true;
  hooks = createCloudHooks({
    store,
    enabled: async () => enabled,
    actions: async () => {
      breaks('config');
      return actions;
    },
    session: async (firing) =>
      ownerCanStart ? webCoreTestSession(firing.userId) : null,
    start: async (_session, request) => {
      starts.push(request);
      const failure = startFailures.shift();
      if (failure !== undefined) throw failure;
      const key = request.idempotencyKey;
      const id = recorded.get(key) ?? `run-${recorded.size + 1}`;
      if (!recorded.has(key))
        active.push({ worktreeId: request.place?.worktreeId ?? '', id, key });
      recorded.set(key, id);
      breaks('admission');
      return id;
    },
    now: () => now,
  });
});

it.each([
  ['the person', 'personal', { kind: 'personal' }],
  ['the team', `org:${ORG}`, { kind: 'organization', organizationId: ORG }],
] as const)(
  "starts a hook's workflow in the worktree for %s who owns the project",
  async (_who, runOwner, projectOwner) => {
    const worktree = worktrees.get(WORKTREE);
    if (worktree)
      worktrees.set(WORKTREE, { ...worktree, runOwner, projectOwner });
    actions = [
      workflow('curated:ci-fixer', {
        inputs: {
          pr: '{{ CANOPY_PR_NUMBER }}',
          url: 'See {{CANOPY_PR_URL}}',
          repo: '{{CANOPY_PR_REPO_OWNER}} {{CANOPY_PR_REPO_NAME}} {{CANOPY_PR_BRANCH}}',
          where: '{{CANOPY_WORKSPACE_ID}}{{CANOPY_WORKTREE_DATA_DIR}}',
          blank: '',
          unknownHere: '{{CANOPY_PR_CURRENT_FILE}}',
          typo: '{{CANOPY_NOT_A_VALUE}}',
        },
      }),
    ];
    expect(await hooks.fire(checksFailed())).toMatchObject({
      kind: 'recorded',
    });
    expect(starts).toEqual([
      {
        definitionId: 'curated:ci-fixer',
        owner: runOwner,
        eventName: 'dispatch',
        place: { projectId: PROJECT, worktreeId: WORKTREE },
        idempotencyKey: 'cloud-hook:firing-1',
        inputs: {
          pr: '42',
          url: 'See https://github.com/acme/widgets/pull/42',
          repo: 'acme widgets feature/hooks',
          where: PROJECT,
          blank: '',
          typo: '{{CANOPY_NOT_A_VALUE}}',
        },
        origin: {
          kind: 'hook',
          sourceId: 'project:pr:checks:fail',
          occurrenceKey: 'first',
          context: {
            triggerName: 'pr:checks:fail',
            target: 'project',
            invocation: 'automatic',
            pause: 'enforce',
            pullRequest: { repository: 'acme/widgets', number: 42 },
            projectOwner,
          },
        },
      },
    ]);
    const decidedAt = now.toISOString();
    expect(run()).toMatchObject({
      status: 'completed',
      failure: null,
      record: {
        disposition: 'ran',
        gates: [
          { gate: 'dedup', decision: 'passed', decidedAt },
          { gate: 'owner', decision: 'passed', decidedAt },
        ],
        artifacts: [{ kind: 'pipelineExecution', id: 'run-1', actionIndex: 0 }],
      },
    });
  },
);

it('starts once per event, worktree and trigger, however often it is delivered', async () => {
  await hooks.fire(checksFailed());
  end('run-1');
  actions = [workflow(), workflow('curated:added-later')];
  for (const worktreeId of [WORKTREE, WORKTREE.toUpperCase()])
    expect(await hooks.fire(checksFailed('first', worktreeId))).toMatchObject({
      kind: 'duplicate',
    });
  await hooks.drain();
  expect(starts).toHaveLength(1);
  actions = [workflow()];
  const both = await Promise.all([
    hooks.fire(checksFailed('second')),
    hooks.fire(checksFailed('second')),
  ]);
  expect(both.map((one) => one.kind).sort()).toEqual(['duplicate', 'recorded']);
  end('run-2');
  await hooks.fire(checksFailed('first', OTHER));
  await hooks.fire({ ...checksFailed(), triggerName: 'pr:merged' });
  expect(starts).toHaveLength(4);
});

it('starts nothing while workflows are off, without a readable hook, or for an unknown worktree', async () => {
  enabled = false;
  expect(await hooks.fire(checksFailed())).toEqual({ kind: 'disabled' });
  enabled = true;
  expect(await hooks.fire(checksFailed('first', RUN))).toEqual({
    kind: 'unknown_worktree',
  });
  for (const none of [[], null]) {
    actions = none;
    expect(await hooks.fire(checksFailed())).toEqual({ kind: 'no_hooks' });
  }
  expect(runs.size).toBe(0);
});

it('says why a hook started nothing', async () => {
  const chat: CloudHookAction = { kind: 'unsupported', type: 'chat' };
  const outcome = async (
    ...configured: CloudHookAction[]
  ): Promise<unknown[]> => {
    actions = configured;
    await hooks.fire(checksFailed(`event-${runs.size}`));
    const { status, record, failure } = run(runs.size - 1);
    return [status, record?.disposition, failure?.code];
  };
  const refused = (code: string): string[] => ['failed', 'refused', code];
  expect(await outcome(chat)).toEqual(['completed', 'skipped', undefined]);
  expect(await outcome(chat, workflow(null))).toEqual(
    refused('core.pipeline.targetUnavailable'),
  );
  ownerCanStart = false;
  expect(await outcome(workflow())).toEqual(
    refused('core.initiatedWork.gate.owner'),
  );
  expect(run(2).record?.gates).toContainEqual(
    expect.objectContaining({ gate: 'owner', decision: 'refused' }),
  );
  expect(starts).toEqual([]);
  ownerCanStart = true;
  startFailures = [
    refuse('failed_precondition', "Can't be started by hand.", {
      code: 'core.pipeline.cloudRunRefused',
    }),
  ];
  expect(await outcome(workflow())).toEqual(
    refused('core.pipeline.cloudRunRefused'),
  );
  expect(run(3).failure).toMatchObject({
    kind: 'failed_precondition',
    message: "Can't be started by hand.",
    retry: { kind: 'never' },
  });
  expect(await outcome(workflow(null), workflow())).toEqual([
    'completed',
    'ran',
    undefined,
  ]);
});

it('runs one hook workflow at a time per worktree, in the order they fired', async () => {
  active.push({ worktreeId: WORKTREE, id: RUN, key: null });
  await hooks.fire(checksFailed('first'));
  await hooks.fire(checksFailed('second'));
  await hooks.fire(checksFailed('elsewhere', OTHER));
  expect(started()).toEqual(['elsewhere']);
  end(RUN);
  expect(await after(CLOUD_HOOK_RECHECK_MS - 1)).toBe(0);
  expect(await after(1)).toBe(1);
  expect(run().record?.gates).toContainEqual(
    expect.objectContaining({ gate: 'busyTarget', decision: 'waited' }),
  );
  expect(await after(CLOUD_HOOK_RECHECK_MS)).toBe(0);
  end('run-2');
  await after(CLOUD_HOOK_RECHECK_MS);
  expect(started()).toEqual(['elsewhere', 'first', 'second']);
  actions = [workflow('curated:reviewer', { allowConcurrency: true })];
  await hooks.fire(checksFailed('beside'));
  expect(started()).toHaveLength(4);
});

it('tries a start that fails again, less and less often, and then gives up', async () => {
  startFailures = Array(CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX).fill(
    new Error('database unavailable'),
  );
  await hooks.fire(checksFailed());
  for (let tried = 1; tried < CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX; tried += 1) {
    await after(cloudHookRetryDelayMs(tried) - 1);
    expect(starts).toHaveLength(tried);
    await after(1);
  }
  expect(starts).toHaveLength(CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX);
  expect(run()).toMatchObject({
    status: 'failed',
    failure: { code: 'core.initiatedWork.run.failed' },
  });
  expect([1, 2, 20].map(cloudHookRetryDelayMs)).toEqual([
    30_000, 60_000, 1_800_000,
  ]);
  startFailures = [new Error('database unavailable')];
  await hooks.fire(checksFailed('second'));
  expect(await after(cloudHookRetryDelayMs(1))).toBe(1);
  expect(run(1).status).toBe('completed');
});

it.each([
  ['recording that it started', 'settle', 1],
  ['every answer to the start', 'admission', CLOUD_HOOK_LAUNCH_ATTEMPTS_MAX],
])(
  'never starts a second run, or the next hook beside it, after losing %s',
  async (_what, part, times) => {
    broken = Array(times).fill(part);
    await hooks.fire(checksFailed('first'));
    await hooks.fire(checksFailed('second'));
    for (let tried = 1; tried <= times; tried += 1)
      await after(cloudHookRetryDelayMs(tried));
    expect(new Set(started())).toEqual(new Set(['first']));
    expect(recorded.size).toBe(1);
    expect(run().record?.artifacts).toMatchObject([{ id: 'run-1' }]);
    end('run-1');
    await after(CLOUD_HOOK_RECHECK_MS);
    expect(started().at(-1)).toBe('second');
  },
);

it('finishes what a crash interrupted, as the event first named it', async () => {
  broken = ['recordRun'];
  await expect(hooks.fire(checksFailed())).rejects.toThrow('recordRun');
  actions = [workflow('curated:changed-since')];
  expect(await hooks.fire(checksFailed())).toMatchObject({ kind: 'duplicate' });
  expect(await hooks.drain()).toBe(1);
  end('run-1');

  broken = ['recordRun'];
  actions = [workflow('curated:other')];
  await expect(hooks.fire(checksFailed('swept'))).rejects.toThrow('recordRun');
  await hooks.sweep();
  expect(await hooks.drain()).toBe(0);
  await after(CLOUD_HOOK_ORPHAN_GRACE_MS);
  await hooks.sweep();
  expect(await hooks.drain()).toBe(1);
  expect(starts.map((start) => start.definitionId)).toEqual([
    'curated:ci-fixer',
    'curated:other',
  ]);
  end('run-2');

  broken = ['completeRun'];
  await hooks.fire(checksFailed('unfinished'));
  expect(run(2).status).toBe('queued');
  await hooks.sweep();
  expect(run(2)).toMatchObject({
    status: 'completed',
    record: { disposition: 'ran' },
  });
});

it('hands a start that hangs to the next drain, and ignores its late answer', async () => {
  let answerLate = (): void => undefined;
  const hanging = new Promise<void>((resolve) => {
    answerLate = resolve;
  });
  const slow = createCloudHooks({
    store,
    enabled: async () => true,
    actions: async () => actions,
    session: async (firing) => webCoreTestSession(firing.userId),
    start: async () => {
      await hanging;
      throw refuse('failed_precondition', 'Refused late.');
    },
    now: () => now,
  });
  const first = slow.fire(checksFailed());
  await new Promise((resolve) => setImmediate(resolve));
  expect(await after(CLOUD_HOOK_LAUNCH_LEASE_MS - 1)).toBe(0);
  expect(await after(2)).toBe(1);
  answerLate();
  await first;
  expect(firings).toMatchObject([{ status: 'launched', executionId: 'run-1' }]);
  expect(run()).toMatchObject({
    status: 'completed',
    record: { disposition: 'ran', artifacts: [{ id: 'run-1' }] },
  });
});

describe('which waiting workflows start now', () => {
  const at = (ms: number): Date => new Date(Date.UTC(2026, 10, 14) + ms);
  const claim = (ms: number) => ({
    status: 'launching' as const,
    leaseExpiresAt: at(ms),
  });
  const beside = { allowConcurrency: true };
  const own = cloudHookStartKey('a');
  it.each<
    [string, Partial<CloudHookFiring>[], (string | null)[], string, string]
  >([
    [
      'a retry holds the line for those that run alone',
      [{ nextAttemptAt: at(1) }, {}, beside],
      [],
      'c',
      'b',
    ],
    ['one waits for the one started before it', [beside, {}], [], 'a', 'b'],
    ['a start under way is waited for', [claim(1), {}, {}], [], '', 'bc'],
    [
      'a lapsed start is taken over first',
      [{ ...claim(-1), ...beside }, {}],
      [],
      'a',
      'b',
    ],
    ['a lapsed start waits for others', [claim(-1), {}], [null], '', 'ab'],
    ['a lapsed start answers its own run', [claim(-1), {}], [own], 'a', 'b'],
    [
      'a due retry answers its own run',
      [{ nextAttemptAt: at(0) }, {}],
      [own],
      'a',
      'b',
    ],
  ])('%s', (_rule, waiting, activeRunKeys, launch, wait) => {
    expect(
      planCloudHookLaunches({
        firings: waiting.map((firing, index) => ({
          id: 'abc'[index],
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
          ...firing,
        })),
        activeRunKeys,
        now: at(0),
      }),
    ).toEqual({ launch: [...launch], wait: [...wait] });
  });
});

it("reads a worktree's hooks from its own commit, naming only workflows the cloud serves", async () => {
  const read = (
    content: unknown,
    trigger: 'pr:checks:fail' | 'pr:merged' = 'pr:checks:fail',
  ) =>
    readCloudHookActions(
      {
        worktreeHead: async () => ({
          repository: 'acme/widgets',
          commitSha: 'head',
        }),
        file: async (userId, repository, path, commitSha) => {
          expect([userId, repository, commitSha]).toEqual([
            7,
            'acme/widgets',
            'head',
          ]);
          if (path !== 'canopy.json' || content === undefined) return null;
          return content instanceof Uint8Array
            ? content
            : new TextEncoder().encode(JSON.stringify(content));
        },
      },
      { userId: 7, worktreeId: WORKTREE },
      trigger,
    );
  const config = {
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
        ...[
          ['curated', 'curated:review'],
          ['bundled', 'shared:canopy-cloud:abc'],
          ['curated', 'review'],
          ['bundled', 'bundled-code-review-multi-provider'],
          ['local', 'my-local'],
          ['project', '../escape.yaml'],
          ['project', 'notes.txt'],
        ].map(([source, id]) => ({ type: 'pipeline', source, id })),
        { type: 'chat', prompt: 'Fix it' },
        { type: 'mystery' },
      ],
    },
  };
  const found = await read(config);
  expect(found?.[0]).toEqual({
    kind: 'pipeline',
    definitionId: 'project--ci/fix.yaml',
    label: 'project/ci/fix.yaml',
    inputs: { pr: '{{CANOPY_PR_NUMBER}}' },
    allowConcurrency: true,
  });
  expect(found?.[1]).toMatchObject({ inputs: {}, allowConcurrency: false });
  expect(
    found?.map((one) => (one.kind === 'pipeline' ? one.definitionId : one)),
  ).toEqual([
    'project--ci/fix.yaml',
    'curated:review',
    'shared:canopy-cloud:abc',
    null,
    null,
    null,
    null,
    null,
    { kind: 'unsupported', type: 'chat' },
  ]);
  expect(await read(config, 'pr:merged')).toEqual([]);
  expect(await read(undefined)).toEqual([]);
  expect(await read([])).toBeNull();
  expect(await read(new Uint8Array([0xff, 0xfe]))).toBeNull();
  expect(await read(new TextEncoder().encode('not json'))).toBeNull();
});

describe("a cloud run's pre-commit failure", () => {
  const location = {
    kind: 'worktree',
    projectId: PROJECT,
    worktreeId: WORKTREE,
  };
  const local = {
    ...location,
    head: { branch: 'main', headSha: 'b'.repeat(40) },
  };
  const user: OperationOrigin = { kind: 'client', sourceId: 'user:u-7' };
  const hook = (triggerName: string): OperationOrigin => ({
    kind: 'hook',
    sourceId: `project:${triggerName}`,
    context: { triggerName },
  });
  const failed = (...errors: string[]) =>
    errors.map((precommitFailureError) => ({
      repoName: 'widgets',
      error: 'commit failed',
      precommitFailureError,
    }));
  const eventOf = (
    place: unknown,
    origin = user,
    repositories = failed('lint: 2 errors', '', 'prettier'),
  ): CloudHookEvent | null =>
    cloudRunPrecommitHookEvent({
      operationId: RUN,
      start: place ? { location: CloudRunLocationSchema.parse(place) } : null,
      origin,
      sourceEventId: 'precommit:abc',
      repositories,
    });
  const expected = {
    worktreeId: WORKTREE,
    triggerName: 'worktree:precommit:failure',
    occurrenceKey: `precommit:${RUN}:precommit:abc`,
    precommit: { error: 'lint: 2 errors\n\nprettier', commitMessage: '' },
  };

  it("starts the worktree's hook with the output, but never from a run such a hook started", async () => {
    const event = eventOf(location);
    expect(event).toEqual(expected);
    expect(eventOf(location, hook('pr:checks:fail'))).not.toBeNull();
    expect(eventOf(location, hook(expected.triggerName))).toBeNull();
    for (const place of [null, { kind: 'cowork', projectId: PROJECT }, local])
      expect(eventOf(place)).toBeNull();
    actions = [
      workflow('project--fix.yaml', {
        inputs: { output: '{{CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR}}' },
      }),
    ];
    if (event) for (let i = 0; i < 2; i += 1) await hooks.enqueue(event);
    expect(starts).toEqual([]);
    expect(await hooks.dispatchEvents()).toBe(1);
    expect(starts.map((start) => start.inputs)).toEqual([
      { output: expected.precommit.error },
    ]);
  });

  it('cuts long output to whole characters a workflow input can store', () => {
    const outputOf = (error: string): string =>
      eventOf(location, user, failed(error))?.precommit?.error ?? '';
    const max = CLOUD_RUN_PRECOMMIT_HOOK_OUTPUT_MAX;
    const mark = '\n\n[Output truncated]';
    expect(max).toBeLessThan(65_536);
    expect(outputOf('x'.repeat(max))).toBe('x'.repeat(max));
    const kept = 'x'.repeat(max - mark.length);
    expect(outputOf(`${kept}${'y'.repeat(100)}`)).toBe(kept + mark);
    expect(outputOf(`${kept.slice(1)}\u{1F600}${mark}`)).toBe(
      kept.slice(1) + mark,
    );
    expect(outputOf('bad \ud800 byte \u0000 end')).toBe('bad \ufffd byte  end');
  });

  it('is recorded before its hook fires, and never when it carries a secret', async () => {
    const steps: string[] = [];
    const report = async (
      problem?: 'secret' | 'record' | 'fire',
    ): Promise<unknown> => {
      const step = (name: string) => async () => {
        if (problem === name) throw new Error(`${name} failed`);
        steps.push(name);
      };
      const answers = cloudRunPrecommitAnswers({
        record: step('record'),
        guard: {
          carriesSecret: () => problem === 'secret',
          bytesCarrySecret: () => problem === 'secret',
        },
        fire: step('fire'),
      });
      const answer = await answers['owner.precommit.failure']?.(
        standIn({
          jobId: 'build',
          stepId: 'commit',
          attempt: 1,
          iteration: 0,
          request: {
            action: 'owner.precommit.failure',
            repositories: failed('lint'),
          },
        }),
      );
      return answer?.status === 'owner' ? answer.value : answer;
    };
    const value = (isRecorded: boolean) => ({
      kind: 'precommit.failure',
      recorded: isRecorded,
    });
    expect(await report()).toEqual(value(true));
    expect(steps).toEqual(['record', 'fire']);
    expect(await report('secret')).toEqual(value(false));
    await expect(report('record')).rejects.toThrow('record failed');
    expect(steps).toEqual(['record', 'fire']);
    expect(await report('fire')).toEqual(value(true));
  });

  it('still reaches its hook when only the record of it survived', async () => {
    const entry = (startAt: unknown, origin = user, ...errors: string[]) => ({
      operationId: RUN,
      sourceEventId: 'precommit:abc',
      payload: { repositories: failed(...errors) },
      origin,
      startParams: { version: 1, location: startAt },
    });
    const count = await reconcileCloudRunPrecommitHooks({
      read: async (since) => {
        expect(since).toEqual(new Date(now.getTime() - 24 * 60 * 60_000));
        return [
          { ...entry(location), payload: {} },
          entry(location, user),
          entry(local, user, 'lint'),
          entry(location, hook(expected.triggerName), 'lint'),
          entry(location, user, 'lint: 2 errors', 'prettier'),
        ];
      },
      enqueue: (event) => hooks.enqueue(event),
      now,
    });
    expect(count).toBe(1);
    expect(accepted.map((one) => one.event)).toEqual([expected]);
  });
});

it('fires an accepted event until its hooks are recorded, and gives up in the end', async () => {
  broken = ['config'];
  await hooks.enqueue(checksFailed());
  expect(await hooks.dispatchEvents()).toBe(0);
  expect(await hooks.dispatchEvents()).toBe(0);
  await after(cloudHookRetryDelayMs(1));
  expect(await hooks.dispatchEvents()).toBe(1);
  await hooks.enqueue(checksFailed());
  expect(await hooks.dispatchEvents()).toBe(0);
  expect(starts).toHaveLength(1);

  await hooks.enqueue(checksFailed('doomed'));
  for (let tried = 1; tried <= CLOUD_HOOK_EVENT_ATTEMPTS_MAX; tried += 1) {
    expect(accepted[1].status).toBe('pending');
    broken = ['config'];
    await hooks.dispatchEvents();
    await after(cloudHookRetryDelayMs(tried));
  }
  broken = [];
  actions = [];
  await hooks.enqueue(checksFailed('no hook'));
  expect(await hooks.dispatchEvents()).toBe(1);
  expect(accepted.map((one) => one.status)).toEqual([
    'dispatched',
    'failed',
    'dispatched',
  ]);
});

it('keeps draining after a failed drain, until the worker shuts down', async () => {
  const controller = new AbortController();
  const drain = jest
    .fn()
    .mockRejectedValueOnce(new Error('database unavailable'))
    .mockResolvedValue({ launched: 1, expired: 0 });
  const logged: string[] = [];
  const log = (event: string): void => {
    logged.push(event);
  };
  let sleeps = 0;
  await runCloudHookLoop({
    signal: controller.signal,
    intervalMs: 15_000,
    logger: standIn({ info: log, error: log }),
    drain,
    sleep: async (): Promise<void> => {
      sleeps += 1;
      if (sleeps > 2) throw new Error('Sleep after shutdown');
      if (sleeps === 2) controller.abort();
    },
  });
  expect(drain).toHaveBeenCalledTimes(2);
  expect(logged).toEqual(['cloud_hooks.loop_error', 'cloud_hooks.drained']);
});
