/**
 * The background format 4 promotion sweep (CAN-7178): what it finds, what it
 * offers, when it waits and what it writes. The repository's own admission,
 * load and promotion are pinned separately; here the target is a recorder.
 */
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { DESKTOP_OPERATIONS } from '@canopy/desktop-instrumentation/operations';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { ChatStorageV2 } from '../../lib/chat-storage-v2';
import { ChatDeltaJournalIntegrityError } from '../../lib/chat-delta-journal/format';
import { promoteToFormat4Journal } from '../../lib/chat-delta-journal/writer';
import { ChatStateV2Backend } from '../chat-state-v2-backend';
import type { ChatScopeKey } from '../chat-state-contracts';
import {
  CHAT_FORMAT4_DURATION_BUCKETS,
  CHAT_FORMAT4_EVENTS,
  CHAT_FORMAT4_PAUSE_REASONS,
  CHAT_FORMAT4_REASONS,
  CHAT_FORMAT4_REMAINING_BUCKETS,
  CHAT_FORMAT4_TRIGGERS,
  chatFormat4Labels,
  type ChatFormat4Outcome,
} from '../chat-format4-telemetry';
import {
  CHAT_FORMAT4_SWEEP_FIRST_RETRY_MS,
  CHAT_FORMAT4_SWEEP_HELD_RETRY_MS,
  CHAT_FORMAT4_SWEEP_IDLE_MS,
  CHAT_FORMAT4_SWEEP_MIN_GAP_MS,
  CHAT_FORMAT4_SWEEP_PASS_INTERVAL_MS,
  CHAT_FORMAT4_SWEEP_RECHECK_MS,
  CHAT_FORMAT4_SWEEP_START_DELAY_MS,
  CHAT_FORMAT4_SWEEP_COMPILED_ON,
  CHAT_FORMAT4_SWEEP_DISK_MARGIN_BYTES,
  CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS,
  ChatFormat4Sweep,
  chatFormat4FreeBytes,
  chatFormat4SweepComplete,
  chatFormat4SweepDonePath,
  chatFormat4SweepKey,
  listChatFormat4SweepCandidates,
  readChatFormat4SweepState,
  startChatFormat4Sweep,
  type ChatFormat4SweepAttempt,
  type ChatFormat4SweepClock,
  type ChatFormat4SweepConditions,
} from '../chat-format4-sweep';
import {
  message,
  scopeSource,
} from '../../__tests__/helpers/chat-delta-journal-harness';
import type * as CanopyPaths from '@canopy/desktop-shared/canopy-paths';
import type * as Storage from '../../lib/chat-storage-v2';
import type * as Backend from '../chat-state-v2-backend';
import type * as Repository from '../chat-state-v2-repository';
import type * as Telemetry from '../chat-format4-telemetry';
import type * as Sweep from '../chat-format4-sweep';
import type * as RepositoryScope from '../../__tests__/helpers/chat-delta-journal-scope';

jest.setTimeout(60_000);

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'format4-sweep-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const APP_MANAGED = new Set([
  'app-advisor',
  CODE_REVIEW_CHAT_PROJECT_ID,
  'shared-container-viewer',
]);

/** The same file families the canonical resolver gives each scope kind. */
function pathsFor(scope: ChatScopeKey): {
  tabs: string;
  archives: string;
  journal: string;
} {
  if (scope.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    return {
      tabs: join(dataDir, 'plan-explore-chats', `${scope.worktreeId}.json`),
      archives: join(
        dataDir,
        'workspaces',
        PLAN_EXPLORE_CHAT_PROJECT_ID,
        'chat-archives',
        `${scope.worktreeId}.json`,
      ),
      journal: join(dataDir, 'chat-journals', `${scope.worktreeId}.jsonl`),
    };
  }
  const root = join(
    dataDir,
    APP_MANAGED.has(scope.projectId) ? 'app-workspaces' : 'workspaces',
    scope.projectId,
  );
  return {
    tabs: join(root, 'chats', `${scope.worktreeId}.json`),
    archives: join(root, 'chat-archives', `${scope.worktreeId}.json`),
    journal: join(root, 'chat-journals', `${scope.worktreeId}.jsonl`),
  };
}

const resolveStore = (scope: ChatScopeKey): ChatStorageV2 =>
  ChatStorageV2.fromLegacyPaths(pathsFor(scope));

async function seedV2(scope: ChatScopeKey): Promise<ChatStorageV2> {
  const store = resolveStore(scope);
  await store.migrate(
    scopeSource([{ id: 'chat', messages: [message('m1', 'Hello', 'user')] }]),
  );
  return store;
}

async function seedV3(scope: ChatScopeKey): Promise<ChatStorageV2> {
  const store = await seedV2(scope);
  const backend = new ChatStateV2Backend(store, {
    enableFormat4: true,
    deltaJournal: {},
  });
  await backend.promoteToDeltaJournal();
  backend.releaseJournal();
  return store;
}

async function seedV4(scope: ChatScopeKey): Promise<ChatStorageV2> {
  const store = await seedV3(scope);
  await promoteToFormat4Journal(store);
  return store;
}

async function seedLegacy(scope: ChatScopeKey): Promise<void> {
  const { tabs } = pathsFor(scope);
  await mkdir(join(tabs, '..'), { recursive: true });
  await writeFile(tabs, JSON.stringify({ version: 1, tabs: [] }));
}

const WORKTREE = { projectId: 'project-a', worktreeId: 'worktree-1' };
const COWORK = { projectId: 'project-b', worktreeId: 'home' };
const ADVISOR = { projectId: 'app-advisor', worktreeId: 'entry-1' };
const PLAN = { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: 'plan-1' };
const REVIEW = {
  projectId: CODE_REVIEW_CHAT_PROJECT_ID,
  worktreeId: 'review-1',
};
const DONE = { projectId: 'project-c', worktreeId: 'worktree-9' };

/** A virtual clock: sleeping advances time at once and records the wait. */
function virtualClock(): ChatFormat4SweepClock & {
  sleeps: number[];
  time: number;
} {
  const clock = {
    time: 1_000_000,
    sleeps: [] as number[],
    now: (): number => clock.time,
    sleep: async (ms: number, signal: AbortSignal): Promise<void> => {
      if (signal.aborted) return;
      clock.sleeps.push(ms);
      clock.time += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return clock;
}

function idleConditions(
  overrides: Partial<ChatFormat4SweepConditions> = {},
): ChatFormat4SweepConditions {
  return {
    turnInFlight: () => false,
    idleMs: () => CHAT_FORMAT4_SWEEP_IDLE_MS,
    onBattery: () => false,
    freeBytes: () => Promise.resolve(1024 ** 4),
    ...overrides,
  };
}

/** A target that promotes for real through the store, unless told otherwise. */
function recordingTarget(
  answer: (scope: ChatScopeKey) => ChatFormat4SweepAttempt | undefined = () =>
    undefined,
): {
  calls: string[];
  allowed: boolean;
  sweepOn: boolean;
  sweepFormat4: (scope: ChatScopeKey) => Promise<ChatFormat4SweepAttempt>;
  promotionAllowed: () => boolean;
  sweepAllowed: () => boolean;
} {
  const target = {
    calls: [] as string[],
    allowed: true,
    sweepOn: true,
    async sweepFormat4(scope: ChatScopeKey): Promise<ChatFormat4SweepAttempt> {
      target.calls.push(`${scope.projectId}/${scope.worktreeId}`);
      const scripted = answer(scope);
      if (scripted) return scripted;
      const store = resolveStore(scope);
      if ((await store.format()) === 'v4')
        return { outcome: 'already_format4' };
      // As the repository load does: with promotion allowed, version 2
      // validation keeps the legacy files for format 4 to verify first.
      await store
        .migrate(
          scopeSource([
            { id: 'chat', messages: [message('m1', 'Hello', 'user')] },
          ]),
          undefined,
          { retainLegacy: target.allowed },
        )
        .catch(() => undefined);
      if ((await store.format()) === 'v2') {
        const backend = new ChatStateV2Backend(store, {
          enableFormat4: true,
          deltaJournal: {},
        });
        await backend.promoteToDeltaJournal();
        backend.releaseJournal();
      }
      await promoteToFormat4Journal(store);
      return { outcome: 'promoted' };
    },
    promotionAllowed: (): boolean => target.allowed,
    sweepAllowed: (): boolean => target.sweepOn,
  };
  return target;
}

function sweep(
  target: ReturnType<typeof recordingTarget>,
  options: {
    clock?: ReturnType<typeof virtualClock>;
    conditions?: ChatFormat4SweepConditions;
    reports?: ChatFormat4Outcome[];
    resolveStore?: (scope: ChatScopeKey) => ChatStorageV2;
  } = {},
): ChatFormat4Sweep {
  return new ChatFormat4Sweep({
    dataDir,
    target,
    resolveStore: options.resolveStore ?? resolveStore,
    conditions: options.conditions ?? idleConditions(),
    clock: options.clock ?? virtualClock(),
    report: (outcome) => options.reports?.push(outcome),
  });
}

describe('the inventory', () => {
  it('finds every stored scope below format 4 by its manifest alone, code-review scopes included', async () => {
    await seedV3(WORKTREE);
    await seedV2(COWORK);
    await seedV3(ADVISOR);
    await seedV3(PLAN);
    await seedV3(REVIEW);
    await seedV4(DONE);
    await seedLegacy({ projectId: 'project-d', worktreeId: 'old' });

    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    const formats = Object.fromEntries(
      inventory.candidates.map((item) => [
        `${item.scope.projectId}/${item.scope.worktreeId}`,
        item.format,
      ]),
    );
    expect(formats).toEqual({
      'project-a/worktree-1': 'v3',
      'project-b/home': 'v2',
      'app-advisor/entry-1': 'v3',
      [`${PLAN_EXPLORE_CHAT_PROJECT_ID}/plan-1`]: 'v3',
      [`${CODE_REVIEW_CHAT_PROJECT_ID}/review-1`]: 'v3',
      'project-c/worktree-9': 'v4',
      'project-d/old': 'v1',
    });
    expect(inventory.unmapped).toBe(0);
  });

  it('counts a stored scope it cannot map back to a scope key as unmapped', async () => {
    await mkdir(join(dataDir, 'chat-storage-manifests'), { recursive: true });
    await writeFile(
      join(dataDir, 'chat-storage-manifests', 'stray.json'),
      JSON.stringify({ version: 3 }),
    );
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    expect(inventory.unmapped).toBe(1);
  });
});

describe('a pass', () => {
  it('promotes every offered scope once and writes the done marker only when nothing is left below format 4', async () => {
    await seedV3(WORKTREE);
    await seedV2(COWORK);
    await seedV4(DONE);
    const target = recordingTarget();
    const reports: ChatFormat4Outcome[] = [];
    const result = await sweep(target, { reports }).runPass();

    expect(target.calls.sort()).toEqual([
      'project-a/worktree-1',
      'project-b/home',
    ]);
    expect(result).toMatchObject({
      status: 'complete',
      promoted: 2,
      remaining: 0,
    });
    expect(await resolveStore(WORKTREE).format()).toBe('v4');
    expect(await resolveStore(COWORK).format()).toBe('v4');
    expect(await chatFormat4SweepComplete(dataDir)).toBe(true);
    expect(reports).toContainEqual({
      event: 'sweep_pass_completed',
      remaining: 0,
    });
  });

  it('offers a code-review scope like any other; the target decides whether to admit it (chat-format4-sweep-code-review-scopes.test.ts)', async () => {
    await seedV3(REVIEW);
    const target = recordingTarget();
    const result = await sweep(target).runPass();
    expect(target.calls).toEqual([`${CODE_REVIEW_CHAT_PROJECT_ID}/review-1`]);
    expect(result.status).toBe('complete');
  });

  it('waits at least four times the last scope’s time, and never less than the minimum gap', async () => {
    await seedV3(WORKTREE);
    await seedV3(COWORK);
    const clock = virtualClock();
    const target = recordingTarget(() => {
      clock.time += 10_000;
      return { outcome: 'promoted' };
    });
    await sweep(target, { clock }).runPass();
    expect(clock.sleeps).toEqual([40_000, 40_000]);

    const quick = virtualClock();
    await sweep(
      recordingTarget(() => ({ outcome: 'promoted' })),
      {
        clock: quick,
      },
    ).runPass();
    expect(quick.sleeps).toEqual([
      CHAT_FORMAT4_SWEEP_MIN_GAP_MS,
      CHAT_FORMAT4_SWEEP_MIN_GAP_MS,
    ]);
  });

  it('checks the disk again before writing the done marker, so a target that only claims success leaves it unwritten', async () => {
    await seedV3(WORKTREE);
    const result = await sweep(
      recordingTarget(() => ({ outcome: 'promoted' })),
    ).runPass();
    expect(result.status).toBe('remaining');
    expect(await chatFormat4SweepComplete(dataDir)).toBe(false);
  });
});

describe('a held scope', () => {
  it('is skipped with no write, offered again later, and never lets the done marker through', async () => {
    const store = await seedV3(WORKTREE);
    const manifestBefore = await readFile(store.manifestPath);
    const clock = virtualClock();
    const target = recordingTarget(() => ({ outcome: 'held' }));
    const running = sweep(target, { clock });

    const first = await running.runPass();
    expect(first.status).toBe('remaining');
    expect(target.calls).toEqual(['project-a/worktree-1']);
    expect(await readFile(store.manifestPath)).toEqual(manifestBefore);
    expect(await chatFormat4SweepComplete(dataDir)).toBe(false);

    await running.runPass();
    expect(target.calls).toHaveLength(1);
    clock.time += CHAT_FORMAT4_SWEEP_HELD_RETRY_MS[0];
    await running.runPass();
    expect(target.calls).toHaveLength(2);
  });
});

/** Waits, in real time and bounded, until the sweep has reported `event`. */
async function untilReported(
  reports: readonly ChatFormat4Outcome[],
  event: ChatFormat4Outcome['event'],
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!reports.some((item) => item.event === event)) {
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Yields one event-loop turn at a time until `done` holds, bounded in real
 * time rather than by a turn count: each sweep pass waits on real disk I/O,
 * which a loaded runner can stretch past any fixed number of turns. Checking
 * every turn keeps a running sweep's virtual clock from passing the test.
 * Throws when the deadline passes, so a test never goes on without the state
 * it waited for.
 */
async function untilTurn(
  done: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await done())) {
    if (Date.now() > deadline)
      throw new Error('The sweep did not reach the awaited state within 30 s.');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('pacing', () => {
  it.each([
    ['a turn in flight', { turnInFlight: (): boolean => true }, 'activity'],
    [
      'recent input',
      { idleMs: (): number => CHAT_FORMAT4_SWEEP_IDLE_MS - 1 },
      'activity',
    ],
    ['battery power', { onBattery: (): boolean => true }, 'battery'],
  ] as const)(
    'with %s, no scope starts and the pause is reported once',
    async (_label, override, reason) => {
      await seedV3(WORKTREE);
      const target = recordingTarget();
      const reports: ChatFormat4Outcome[] = [];
      const clock = virtualClock();
      const running = sweep(target, {
        clock,
        reports,
        conditions: idleConditions(override),
      });
      const pass = running.runPass();
      await untilReported(reports, 'sweep_paused');
      await running.stop();
      await pass;
      expect(target.calls).toEqual([]);
      expect(reports.filter((item) => item.event === 'sweep_paused')).toEqual([
        { event: 'sweep_paused', reason },
      ]);
    },
  );

  it('reports the pause even when the inventory is slower than the test runner (CI, review round 8)', async () => {
    await seedV3(WORKTREE);
    const target = recordingTarget();
    const reports: ChatFormat4Outcome[] = [];
    const slowStore = (scope: ChatScopeKey): ChatStorageV2 => {
      const store = resolveStore(scope);
      const read = store.format.bind(store);
      return Object.assign(store, {
        format: async (): Promise<
          Awaited<ReturnType<ChatStorageV2['format']>>
        > => {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          return read();
        },
      });
    };
    const running = sweep(target, {
      reports,
      resolveStore: slowStore,
      conditions: idleConditions({ turnInFlight: (): boolean => true }),
    });
    const pass = running.runPass();
    await untilReported(reports, 'sweep_paused');
    await running.stop();
    await pass;
    expect(target.calls).toEqual([]);
    expect(reports.filter((item) => item.event === 'sweep_paused')).toEqual([
      { event: 'sweep_paused', reason: 'activity' },
    ]);
  });

  it('skips a scope without room for twice its size plus the margin', async () => {
    await seedV3(WORKTREE);
    const target = recordingTarget();
    const reports: ChatFormat4Outcome[] = [];
    await sweep(target, {
      reports,
      conditions: idleConditions({ freeBytes: () => Promise.resolve(1024) }),
    }).runPass();
    expect(target.calls).toEqual([]);
    expect(reports).toContainEqual({ event: 'sweep_paused', reason: 'disk' });
  });
});

describe('the format 4 stop switch', () => {
  it('with the switch off, no scope is offered and nothing is marked complete', async () => {
    await seedV3(WORKTREE);
    const target = recordingTarget();
    target.allowed = false;
    const reports: ChatFormat4Outcome[] = [];
    const result = await sweep(target, { reports }).runPass();
    expect(result.status).toBe('withheld');
    expect(target.calls).toEqual([]);
    expect(await chatFormat4SweepComplete(dataDir)).toBe(false);
    expect(reports).toEqual([{ event: 'sweep_paused', reason: 'switch_off' }]);
  });

  it('turned off mid-pass, stops before the next scope', async () => {
    await seedV3(WORKTREE);
    await seedV3(COWORK);
    const target = recordingTarget(() => {
      target.allowed = false;
      return { outcome: 'promoted' };
    });
    const result = await sweep(target).runPass();
    expect(target.calls).toHaveLength(1);
    expect(result.status).toBe('withheld');
  });
});

describe('the sweep switch, on top of the stop switch', () => {
  it('with the sweep switch off, no scope is offered, and the pause names it once', async () => {
    await seedV3(WORKTREE);
    const target = recordingTarget();
    target.sweepOn = false;
    const reports: ChatFormat4Outcome[] = [];
    const running = sweep(target, { reports });
    const first = await running.runPass();
    const second = await running.runPass();
    expect(first.status).toBe('withheld');
    expect(second.status).toBe('withheld');
    expect(target.calls).toEqual([]);
    expect(await resolveStore(WORKTREE).format()).toBe('v3');
    expect(await chatFormat4SweepComplete(dataDir)).toBe(false);
    expect(reports).toEqual([
      { event: 'sweep_paused', reason: 'sweep_switch_off' },
    ]);
  });

  it('with both switches on, the sweep promotes', async () => {
    await seedV3(WORKTREE);
    const target = recordingTarget();
    const result = await sweep(target).runPass();
    expect(result.status).toBe('complete');
    expect(target.calls).toEqual([
      `${WORKTREE.projectId}/${WORKTREE.worktreeId}`,
    ]);
    expect(await resolveStore(WORKTREE).format()).toBe('v4');
  });

  it('with the stop switch off and the sweep switch on, nothing is swept', async () => {
    await seedV3(WORKTREE);
    const target = recordingTarget();
    target.allowed = false;
    const reports: ChatFormat4Outcome[] = [];
    const result = await sweep(target, { reports }).runPass();
    expect(result.status).toBe('withheld');
    expect(target.calls).toEqual([]);
    expect(await resolveStore(WORKTREE).format()).toBe('v3');
    expect(reports).toEqual([{ event: 'sweep_paused', reason: 'switch_off' }]);
  });

  it('a target without the sweep switch reads no scope', async () => {
    await seedV3(WORKTREE);
    const recording = recordingTarget();
    const reports: ChatFormat4Outcome[] = [];
    const result = await new ChatFormat4Sweep({
      dataDir,
      target: {
        sweepFormat4: recording.sweepFormat4,
        promotionAllowed: recording.promotionAllowed,
      },
      resolveStore,
      conditions: idleConditions(),
      clock: virtualClock(),
      report: (outcome): void => {
        reports.push(outcome);
      },
    }).runPass();
    expect(result.status).toBe('withheld');
    expect(recording.calls).toEqual([]);
    expect(await resolveStore(WORKTREE).format()).toBe('v3');
    expect(reports).toEqual([
      { event: 'sweep_paused', reason: 'sweep_switch_off' },
    ]);
  });

  it('turned off mid-pass, stops before the next scope', async () => {
    await seedV3(WORKTREE);
    await seedV3(COWORK);
    const reports: ChatFormat4Outcome[] = [];
    const target = recordingTarget(() => {
      target.sweepOn = false;
      return { outcome: 'promoted' };
    });
    const result = await sweep(target, { reports }).runPass();
    expect(target.calls).toHaveLength(1);
    expect(result.status).toBe('withheld');
    expect(reports).toContainEqual({
      event: 'sweep_paused',
      reason: 'sweep_switch_off',
    });
  });
});

describe('a persistently failing scope', () => {
  it('takes five attempts a session, then sits out 1, 2 and 4 launches, and never blocks the others', async () => {
    await seedV3(WORKTREE);
    await seedV3(COWORK);
    const failing = 'project-a/worktree-1';
    const key = chatFormat4SweepKey(resolveStore(WORKTREE).directory);
    const answer = (
      scope: ChatScopeKey,
    ): ChatFormat4SweepAttempt | undefined =>
      `${scope.projectId}/${scope.worktreeId}` === failing
        ? { outcome: 'failed', reason: 'integrity' }
        : undefined;

    const launches: Array<{ attempts: number; backedOff: number }> = [];
    for (let launch = 0; launch < 8; launch += 1) {
      const target = recordingTarget(answer);
      const reports: ChatFormat4Outcome[] = [];
      const clock = virtualClock();
      const running = sweep(target, { clock, reports });
      await running.beginLaunch();
      for (let pass = 0; pass < 10; pass += 1) {
        clock.time += 3_600_000;
        await running.runPass();
      }
      launches.push({
        attempts: target.calls.filter((call) => call === failing).length,
        backedOff: reports.filter(
          (item) => item.event === 'sweep_scope_backed_off',
        ).length,
      });
      expect(await resolveStore(COWORK).format()).toBe('v4');
    }

    const offered = launches.map((item) => item.attempts > 0);
    // Launch 1 fails it 5 times; it then sits out 1, then 2, then 4 launches.
    expect(offered).toEqual([
      true,
      false,
      true,
      false,
      false,
      true,
      false,
      false,
    ]);
    expect(launches[0]).toEqual({
      attempts: CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS,
      backedOff: 1,
    });
    const state = await readChatFormat4SweepState(dataDir);
    expect(state.scopes[key]?.failedSessions).toBe(3);
    expect(await chatFormat4SweepComplete(dataDir)).toBe(false);
  });

  it('reports only a reason code, never a scope identifier', async () => {
    await seedV3(WORKTREE);
    const reports: ChatFormat4Outcome[] = [];
    const clock = virtualClock();
    const running = sweep(
      recordingTarget(() => ({ outcome: 'failed', reason: 'disk_full' })),
      { clock, reports },
    );
    for (let pass = 0; pass < CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS; pass += 1) {
      clock.time += 3_600_000;
      await running.runPass();
    }
    const backedOff = reports.filter(
      (item) => item.event === 'sweep_scope_backed_off',
    );
    expect(backedOff).toEqual([
      { event: 'sweep_scope_backed_off', reason: 'disk_full' },
    ]);
    expect(JSON.stringify(reports)).not.toMatch(/project-a|worktree-1/);
  });
});

describe('the state file', () => {
  it('counts launches and keeps only content-free keys', async () => {
    await seedV3(WORKTREE);
    for (let launch = 0; launch < 2; launch += 1) {
      const running = sweep(recordingTarget(() => ({ outcome: 'held' })));
      await running.beginLaunch();
      await running.runPass();
    }
    const raw = await readFile(
      join(dataDir, 'chat-format4-sweep-state.json'),
      'utf8',
    );
    expect(JSON.parse(raw)).toMatchObject({ version: 1, launch: 2 });
    expect(raw).not.toMatch(/project-a|worktree-1/);
    await expect(
      stat(join(dataDir, 'chat-format4-sweep-complete.json')),
    ).rejects.toThrow();
  });
});

/** A Node timer's `hasRef()`, read without trusting the spy's `any`. */
function timerHasRef(timer: unknown): boolean | undefined {
  if (typeof timer !== 'object' || timer === null) return undefined;
  const method: unknown = Reflect.get(timer, 'hasRef');
  return typeof method === 'function'
    ? Boolean(Reflect.apply(method, timer, []))
    : undefined;
}

describe('the real clock', () => {
  it('waits on an unref’d setTimeout, so the sweep never keeps the app alive, and stop wakes it at once', async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    try {
      const running = new ChatFormat4Sweep({
        dataDir,
        target: recordingTarget(),
        resolveStore,
        conditions: idleConditions(),
      });
      running.start(60_000);
      const call = timers.mock.calls.findIndex(([, ms]) => ms === 60_000);
      expect(call).toBeGreaterThanOrEqual(0);
      const timer: unknown = timers.mock.results[call]?.value;
      expect(timerHasRef(timer)).toBe(false);
      await expect(running.stop()).resolves.toBeUndefined();
    } finally {
      timers.mockRestore();
    }
  });
});

describe('compiled on (CAN-7178 PR 1b)', () => {
  it('starts with the app, but admits no scope before the start delay and none once stopped', async () => {
    expect(CHAT_FORMAT4_SWEEP_COMPILED_ON).toBe(true);
    await seedV3(WORKTREE);
    const sweepFormat4 = jest.fn(
      (): Promise<ChatFormat4SweepAttempt> =>
        Promise.resolve({ outcome: 'promoted' }),
    );
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    resetResolvedCanopyDataDirForTests();
    jest.useFakeTimers();
    try {
      const started = startChatFormat4Sweep(
        { sweepFormat4 },
        () => true,
        () => true,
      );
      expect(started).toBeInstanceOf(ChatFormat4Sweep);
      await jest.advanceTimersByTimeAsync(
        CHAT_FORMAT4_SWEEP_START_DELAY_MS - 1,
      );
      expect(sweepFormat4).not.toHaveBeenCalled();
      await started?.stop();
      await jest.advanceTimersByTimeAsync(7 * 24 * 3_600_000);
    } finally {
      jest.useRealTimers();
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      resetResolvedCanopyDataDirForTests();
    }
    expect(sweepFormat4).not.toHaveBeenCalled();
    expect(await resolveStore(WORKTREE).format()).toBe('v3');
  });
});

/** Every file below `root`, relative to it. */
async function filesUnder(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.push(relative(root, path));
    }
  };
  await walk(root);
  return out.sort();
}

describe('what the sweep touches (CAN-7178 PR 1b; S4 and S5 are check:chat-format4-sweep-boundary)', () => {
  it('a pass writes only inside the scopes it promotes, plus its own state and done marker files', async () => {
    await seedV3(WORKTREE);
    await seedV2(COWORK);
    const before = await filesUnder(dataDir);
    const target = recordingTarget();
    const result = await sweep(target).runPass();
    expect(result.status).toBe('complete');
    const added = (await filesUnder(dataDir)).filter(
      (path) => !before.includes(path),
    );
    const scopes = [WORKTREE, COWORK];
    const promoted = scopes.filter((scope) =>
      target.calls.includes(`${scope.projectId}/${scope.worktreeId}`),
    );
    expect(promoted).toEqual(scopes);
    const scopeRoots = promoted.map((scope) =>
      relative(dataDir, resolveStore(scope).directory),
    );
    // CAN-6995: writing a scope takes its cross-process writer lock, one file
    // per scope beside chat-storage-v2/, never inside the scope directory:
    // scope digests, copies and bundles open every file in a scope, and
    // opening the lock file drops the POSIX lock that file holds. So each
    // promoted scope has exactly its own lock file, and nothing else is new.
    const lockOf = (scope: ChatScopeKey): string => {
      const directory = relative(dataDir, resolveStore(scope).directory);
      return join(
        dirname(dirname(directory)),
        'chat-storage-writer-locks',
        `${basename(directory)}.lock`,
      );
    };
    const locks = promoted.map(lockOf);
    for (const lock of locks)
      expect(existsSync(join(dataDir, lock))).toBe(true);
    const lockFiles = (await filesUnder(dataDir)).filter((path) =>
      path.split(sep).includes('chat-storage-writer-locks'),
    );
    expect(lockFiles.sort()).toEqual([...locks].sort());
    const outside = added.filter(
      (path) =>
        !scopeRoots.some((root) => path.startsWith(`${root}${sep}`)) &&
        !locks.includes(path) &&
        path !== relative(dataDir, chatFormat4SweepDonePath(dataDir)) &&
        path !== 'chat-format4-sweep-state.json',
    );
    expect(outside).toEqual([]);
  });
});

describe('review round 1 fixes', () => {
  it('does not count the code-review registry as a scope, so the done marker is written', async () => {
    await seedV3(WORKTREE);
    const registry = join(
      dataDir,
      'app-workspaces',
      CODE_REVIEW_CHAT_PROJECT_ID,
      'chats',
      'registry.json',
    );
    await mkdir(join(registry, '..'), { recursive: true });
    await writeFile(registry, JSON.stringify({ version: 1, entries: {} }));
    const result = await sweep(recordingTarget()).runPass();
    expect(result.status).toBe('complete');
    expect(await chatFormat4SweepComplete(dataDir)).toBe(true);
  });

  it('checks free space on the nearest existing folder for a legacy-only workspace, and treats unknown space as no room', async () => {
    const legacy = { projectId: 'project-legacy', worktreeId: 'old' };
    await seedLegacy(legacy);
    const asked: string[] = [];
    const target = recordingTarget();
    const reports: ChatFormat4Outcome[] = [];
    await sweep(target, {
      reports,
      conditions: idleConditions({
        freeBytes: (path): Promise<number | undefined> => {
          asked.push(path);
          return Promise.resolve(undefined);
        },
      }),
    }).runPass();
    expect(target.calls).toEqual([]);
    expect(reports).toContainEqual({ event: 'sweep_paused', reason: 'disk' });
    expect(asked).toHaveLength(1);
    expect((await stat(asked[0] ?? '')).isDirectory()).toBe(true);
  });
});

describe('free space that cannot be read', () => {
  it('reads as unknown for a path with no existing ancestor, and unknown space pauses the sweep on disk', async () => {
    expect(
      await chatFormat4FreeBytes(join(dataDir, 'missing', 'volume', 'scope')),
    ).toBeUndefined();
    await seedV3(WORKTREE);
    const target = recordingTarget();
    const reports: ChatFormat4Outcome[] = [];
    await sweep(target, {
      reports,
      conditions: idleConditions({
        freeBytes: (): Promise<number | undefined> =>
          Promise.resolve(undefined),
      }),
    }).runPass();
    expect(target.calls).toEqual([]);
    expect(reports).toContainEqual({ event: 'sweep_paused', reason: 'disk' });
  });
});

describe('legacy scopes the inventory keeps (review round 2)', () => {
  async function inventoryOf(
    write: (paths: { tabs: string; archives: string }) => Promise<void>,
  ): Promise<string[]> {
    const scope = { projectId: 'project-legacy', worktreeId: 'old' };
    const paths = pathsFor(scope);
    await mkdir(join(paths.tabs, '..'), { recursive: true });
    await mkdir(join(paths.archives, '..'), { recursive: true });
    await write(paths);
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    return inventory.candidates.map(
      (item) => `${item.scope.worktreeId}:${item.format}`,
    );
  }

  it('keeps a scope whose primary file is corrupt but has a .bak snapshot', async () => {
    expect(
      await inventoryOf(async ({ tabs }) => {
        await writeFile(tabs, '{ corrupt');
        await writeFile(
          `${tabs}.bak`,
          JSON.stringify({ version: 1, tabs: [] }),
        );
      }),
    ).toEqual(['old:v1']);
  });

  it('keeps a scope whose primary file is corrupt with no snapshot, so it is offered and counted', async () => {
    expect(
      await inventoryOf(async ({ tabs }) => {
        await writeFile(tabs, '{ corrupt');
      }),
    ).toEqual(['old:v1']);
  });

  it('keeps a scope that has only its archives file', async () => {
    expect(
      await inventoryOf(async ({ archives }) => {
        await writeFile(archives, JSON.stringify({ version: 1, archived: [] }));
      }),
    ).toEqual(['old:v1']);
  });

  it('skips a primary JSON file that is not a chats file, with nothing beside it', async () => {
    expect(
      await inventoryOf(async ({ tabs }) => {
        await writeFile(tabs, JSON.stringify({ version: 1, entries: {} }));
      }),
    ).toEqual([]);
  });
});

describe('legacy scopes with no tabs file are swept (CAN-7178 follow-up 2)', () => {
  it('offers a legacy scope with only its archived-tabs file, and it reaches format 4', async () => {
    const scope = { projectId: 'project-legacy', worktreeId: 'archived-only' };
    const { archives } = pathsFor(scope);
    await mkdir(join(archives, '..'), { recursive: true });
    await writeFile(archives, JSON.stringify({ version: 1, archived: [] }));
    const before = await readFile(archives);
    const target = recordingTarget();
    const result = await sweep(target).runPass();
    expect(target.calls).toEqual(['project-legacy/archived-only']);
    expect(result.status).toBe('complete');
    expect(await chatFormat4SweepComplete(dataDir)).toBe(true);
    expect(await resolveStore(scope).format()).toBe('v4');
    expect(await readFile(archives)).toEqual(before);
  });

  it('offers a legacy scope with only its tabs backup or only its journal, and each reaches format 4', async () => {
    const backupOnly = { projectId: 'project-legacy', worktreeId: 'bak-only' };
    const planBackupOnly = {
      projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
      worktreeId: 'plan-bak',
    };
    const journalOnly = {
      projectId: 'project-legacy',
      worktreeId: 'journal-only',
    };
    const planJournalOnly = {
      projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
      worktreeId: 'plan-journal',
    };
    const kept: string[] = [];
    for (const scope of [backupOnly, planBackupOnly]) {
      const { tabs } = pathsFor(scope);
      await mkdir(join(tabs, '..'), { recursive: true });
      await writeFile(`${tabs}.bak`, JSON.stringify({ version: 1, tabs: [] }));
      kept.push(`${tabs}.bak`);
    }
    for (const scope of [journalOnly, planJournalOnly]) {
      const { journal } = pathsFor(scope);
      await mkdir(join(journal, '..'), { recursive: true });
      await writeFile(journal, '{"revision":1}\n');
      kept.push(journal);
    }
    const before = await Promise.all(kept.map((path) => readFile(path)));
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    expect(
      inventory.candidates.map((item) => item.scope.worktreeId).sort(),
    ).toEqual(['bak-only', 'journal-only', 'plan-bak', 'plan-journal']);
    const target = recordingTarget();
    const result = await sweep(target).runPass();
    expect(target.calls.sort()).toEqual(
      [backupOnly, planBackupOnly, journalOnly, planJournalOnly]
        .map((scope) => `${scope.projectId}/${scope.worktreeId}`)
        .sort(),
    );
    expect(result.status).toBe('complete');
    expect(await chatFormat4SweepComplete(dataDir)).toBe(true);
    for (const scope of [
      backupOnly,
      planBackupOnly,
      journalOnly,
      planJournalOnly,
    ])
      expect(await resolveStore(scope).format()).toBe('v4');
    expect(await Promise.all(kept.map((path) => readFile(path)))).toEqual(
      before,
    );
    for (const scope of [backupOnly, planBackupOnly])
      await expect(stat(pathsFor(scope).tabs)).rejects.toThrow();
  });

  it('with every other scope in format 4, a journal-only scope is offered too, and the sweep completes only once it reaches format 4', async () => {
    await seedV4(WORKTREE);
    await seedV4(COWORK);
    await seedV3(DONE);
    const journalOnly = { projectId: 'project-legacy', worktreeId: 'j-only' };
    const { journal } = pathsFor(journalOnly);
    await mkdir(join(journal, '..'), { recursive: true });
    await writeFile(journal, '');
    await writeFile(
      chatFormat4SweepDonePath(dataDir),
      JSON.stringify({ stale: true }),
    );
    const held = recordingTarget((scope) =>
      scope.worktreeId === journalOnly.worktreeId
        ? { outcome: 'held' }
        : undefined,
    );
    const result = await sweep(held).runPass();
    expect(result).toMatchObject({ status: 'remaining', remaining: 1 });
    expect(await chatFormat4SweepComplete(dataDir)).toBe(false);
    const target = recordingTarget();
    expect((await sweep(target).runPass()).status).toBe('complete');
    expect(target.calls).toEqual([
      `${journalOnly.projectId}/${journalOnly.worktreeId}`,
    ]);
    expect(await chatFormat4SweepComplete(dataDir)).toBe(true);
    expect(await resolveStore(journalOnly).format()).toBe('v4');
    expect(await readFile(journal, 'utf8')).toBe('');
  });

  it('never reads an archived container into the inventory, and writes nothing under it', async () => {
    await seedV3(WORKTREE);
    const container = join(
      dataDir,
      'workspaces',
      WORKTREE.projectId,
      'archived-containers',
      'container-1',
    );
    await mkdir(join(container, 'chats'), { recursive: true });
    const chats = join(container, 'chats', 'home.json');
    await writeFile(chats, JSON.stringify({ version: 1, tabs: [] }));
    const before = await readFile(chats);
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    expect(inventory.candidates.map((item) => item.scope.worktreeId)).toEqual([
      'worktree-1',
    ]);
    const result = await sweep(recordingTarget()).runPass();
    expect(result.status).toBe('complete');
    expect(await readFile(chats)).toEqual(before);
    expect((await readdir(container, { recursive: true })).sort()).toEqual([
      'chats',
      join('chats', 'home.json'),
    ]);
  });
});

describe('legacy scopes the sweep can only partly read (review round 4)', () => {
  const scope = { projectId: 'project-legacy', worktreeId: 'locked' };

  it('keeps a scope whose tabs file it cannot read, so the sweep never completes over it', async () => {
    const { tabs } = pathsFor(scope);
    await mkdir(join(tabs, '..'), { recursive: true });
    await writeFile(tabs, JSON.stringify({ version: 1, tabs: [] }));
    await chmod(tabs, 0o000);
    try {
      const inventory = await listChatFormat4SweepCandidates(
        dataDir,
        resolveStore,
      );
      expect(
        inventory.candidates.map((item) => [
          item.scope.worktreeId,
          item.format,
        ]),
      ).toEqual([['locked', 'v1']]);
      const target = recordingTarget(() => ({
        outcome: 'failed',
        reason: 'permission',
      }));
      const result = await sweep(target).runPass();
      expect(target.calls).toEqual(['project-legacy/locked']);
      expect(result.status).toBe('remaining');
      expect(await chatFormat4SweepComplete(dataDir)).toBe(false);
    } finally {
      await chmod(tabs, 0o600);
    }
  });

  it('counts a tabs backup toward the room a scope needs, since migration can recover from it', async () => {
    const { tabs } = pathsFor(scope);
    await mkdir(join(tabs, '..'), { recursive: true });
    await writeFile(tabs, '{]');
    const backup = Buffer.alloc(1024 * 1024, 0x20);
    await writeFile(`${tabs}.bak`, backup);
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    expect(inventory.candidates[0]?.bytes).toBeGreaterThanOrEqual(
      backup.length,
    );
    const target = recordingTarget();
    const reports: ChatFormat4Outcome[] = [];
    await sweep(target, {
      reports,
      conditions: idleConditions({
        freeBytes: (): Promise<number | undefined> =>
          Promise.resolve(CHAT_FORMAT4_SWEEP_DISK_MARGIN_BYTES + backup.length),
      }),
    }).runPass();
    expect(target.calls).toEqual([]);
    expect(reports).toContainEqual({ event: 'sweep_paused', reason: 'disk' });
  });
});

describe('a sweep that keeps going (review round 5)', () => {
  it('counts a workspace whose chat folder it cannot list, and still sweeps every other workspace', async () => {
    await seedV3(WORKTREE);
    await seedV3(COWORK);
    const locked = join(dataDir, 'workspaces', 'project-z', 'chats');
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o000);
    try {
      const inventory = await listChatFormat4SweepCandidates(
        dataDir,
        resolveStore,
      );
      expect(inventory.unmapped).toBeGreaterThanOrEqual(1);
      const target = recordingTarget();
      const result = await sweep(target).runPass();
      expect(target.calls.sort()).toEqual([
        `${WORKTREE.projectId}/${WORKTREE.worktreeId}`,
        `${COWORK.projectId}/${COWORK.worktreeId}`,
      ]);
      expect(result.status).toBe('remaining');
      expect(await chatFormat4SweepComplete(dataDir)).toBe(false);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it('retries a failing scope on its own backoff, 30 s and doubling, not at the next ten-minute pass', async () => {
    await seedV3(WORKTREE);
    const clock = virtualClock();
    const times: number[] = [];
    let stopping: Promise<void> | undefined;
    const target = recordingTarget(() => {
      times.push(clock.time);
      if (times.length === CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS)
        stopping = running.stop();
      return { outcome: 'failed', reason: 'io' };
    });
    const running = sweep(target, { clock });
    running.start(0);
    await untilTurn(() => stopping !== undefined);
    await stopping;
    expect(times).toHaveLength(CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS);
    const gaps = times
      .slice(1)
      .map((time, index) => time - (times[index] ?? 0));
    gaps.forEach((gap, index) => {
      const backoff = CHAT_FORMAT4_SWEEP_FIRST_RETRY_MS * 2 ** index;
      expect(gap).toBeGreaterThanOrEqual(backoff);
      expect(gap).toBeLessThan(backoff + CHAT_FORMAT4_SWEEP_MIN_GAP_MS * 4);
    });
  });
});

describe('the idle gate between scopes', () => {
  it('stops before the next scope while the user is active, holds there, and goes on once input stops', async () => {
    await seedV3(WORKTREE);
    await seedV3(COWORK);
    const clock = virtualClock();
    const reports: ChatFormat4Outcome[] = [];
    let idleMs = CHAT_FORMAT4_SWEEP_IDLE_MS;
    // The user starts typing while the first scope is being promoted.
    const target = recordingTarget(() => {
      idleMs = CHAT_FORMAT4_SWEEP_IDLE_MS - 1;
      return undefined;
    });
    const running = sweep(target, {
      clock,
      reports,
      conditions: idleConditions({ idleMs: (): number => idleMs }),
    });
    running.start(0);
    await untilTurn(
      () =>
        clock.sleeps.filter((ms) => ms === CHAT_FORMAT4_SWEEP_RECHECK_MS)
          .length >= 3,
    );
    expect(target.calls).toHaveLength(1);
    expect(reports.filter((item) => item.event === 'sweep_paused')).toEqual([
      { event: 'sweep_paused', reason: 'activity' },
    ]);
    expect(await chatFormat4SweepComplete(dataDir)).toBe(false);

    idleMs = CHAT_FORMAT4_SWEEP_IDLE_MS;
    await untilTurn(() => chatFormat4SweepComplete(dataDir));
    await running.stop();
    expect(target.calls).toHaveLength(2);
    expect(new Set(target.calls)).toEqual(
      new Set([
        `${WORKTREE.projectId}/${WORKTREE.worktreeId}`,
        `${COWORK.projectId}/${COWORK.worktreeId}`,
      ]),
    );
  });
});

describe('a sweep that keeps going (review round 6)', () => {
  it('keeps waiting while the switch reads off, then sweeps once it turns on', async () => {
    await seedV3(WORKTREE);
    const clock = virtualClock();
    const reports: ChatFormat4Outcome[] = [];
    const target = recordingTarget();
    target.allowed = false;
    const running = sweep(target, { clock, reports });
    running.start(0);
    await untilTurn(() =>
      reports.some(
        (item) => item.event === 'sweep_paused' && item.reason === 'switch_off',
      ),
    );
    expect(target.calls).toEqual([]);
    target.allowed = true;
    await untilTurn(() => chatFormat4SweepComplete(dataDir));
    await running.stop();
    expect(target.calls).toEqual([
      `${WORKTREE.projectId}/${WORKTREE.worktreeId}`,
    ]);
    expect(await chatFormat4SweepComplete(dataDir)).toBe(true);
  });

  it('retries a failed scope as soon as it is due, even when the pass ran past its deadline', async () => {
    await seedV3(WORKTREE);
    const clock = virtualClock();
    const failed: number[] = [];
    let stopping: Promise<void> | undefined;
    const target = recordingTarget(() => {
      failed.push(clock.time);
      clock.time += 60_000;
      if (failed.length === 2) stopping = running.stop();
      return { outcome: 'failed', reason: 'io' };
    });
    const running = sweep(target, { clock });
    running.start(0);
    await untilTurn(() => stopping !== undefined);
    await stopping;
    expect(failed).toHaveLength(2);
    expect((failed[1] ?? 0) - (failed[0] ?? 0)).toBeLessThan(
      CHAT_FORMAT4_SWEEP_PASS_INTERVAL_MS,
    );
  });
});

describe('a sweep that stays paced (review round 7)', () => {
  it('while a failed scope waits on disk room, passes stay a pass interval apart instead of every few seconds', async () => {
    await seedV3(WORKTREE);
    const clock = virtualClock();
    const start = clock.time;
    const reports: ChatFormat4Outcome[] = [];
    let roomChecks = 0;
    const target = recordingTarget(() => ({
      outcome: 'failed',
      reason: 'disk_full',
    }));
    const running = sweep(target, {
      clock,
      reports,
      conditions: idleConditions({
        freeBytes: (): Promise<number | undefined> => {
          roomChecks += 1;
          return Promise.resolve(roomChecks === 1 ? 1024 ** 4 : 0);
        },
      }),
    });
    running.start(0);
    await untilTurn(
      () => clock.time - start >= 3 * CHAT_FORMAT4_SWEEP_PASS_INTERVAL_MS,
    );
    await running.stop();
    expect(target.calls).toHaveLength(1);
    expect(
      reports.filter((item) => item.event === 'sweep_pass_completed').length,
    ).toBeLessThanOrEqual(4);
  });
});

describe('a legacy scope left with only its quarantined files (CAN-7851)', () => {
  it('is still found by its quarantined tabs file or tabs backup, so the sweep never completes over it', async () => {
    const scope = { projectId: 'project-legacy', worktreeId: 'old' };
    const { tabs } = pathsFor(scope);
    await mkdir(join(tabs, '..'), { recursive: true });
    await writeFile(`${tabs}.unrecoverable-1`, '{ corrupt');
    await writeFile(`${tabs}.bak.unrecoverable-1`, '{ corrupt too');
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    expect(
      inventory.candidates.map(
        (item) => `${item.scope.worktreeId}:${item.format}`,
      ),
    ).toEqual(['old:v1']);
  });
});

// CAN-9488: restored from ba690578057^1 (apps/desktop-app/src/main/services/__tests__/chat-format4-telemetry.test.ts).
describe('format 4 promotion telemetry (CAN-6217)', () => {
  const startDesktopOperation = jest.fn();
  const succeedDesktopOperation = jest.fn();
  let recordChatFormat4Outcome: typeof Telemetry.recordChatFormat4Outcome;
  let ChatFormat4Sweep: typeof Sweep.ChatFormat4Sweep;
  let repositoryChatFormat4SweepTarget: typeof Sweep.repositoryChatFormat4SweepTarget;
  let ChatStateV2Repository: typeof Repository.ChatStateV2Repository;
  let ChatStateV2Backend: typeof Backend.ChatStateV2Backend;
  let ChatStorageV2: typeof Storage.ChatStorageV2;
  let resetResolvedCanopyDataDirForTests: typeof CanopyPaths.resetResolvedCanopyDataDirForTests;
  let drainAfterTest: typeof RepositoryScope.drainAfterTest;
  let drainOpenRepositories: typeof RepositoryScope.drainOpenRepositories;

  // Only these rows see the recorded start and succeed calls: they load the
  // telemetry and the real sweep path in an isolated module registry.
  beforeAll(async () => {
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@canopy/desktop-instrumentation/node', () => ({
          ...jest.requireActual<object>('@canopy/desktop-instrumentation/node'),
          startDesktopOperation: (...args: unknown[]): unknown =>
            startDesktopOperation(...args),
          succeedDesktopOperation: (...args: unknown[]): unknown =>
            succeedDesktopOperation(...args),
        }));
        ({ recordChatFormat4Outcome } =
          await import('../chat-format4-telemetry'));
        ({ ChatFormat4Sweep, repositoryChatFormat4SweepTarget } =
          await import('../chat-format4-sweep'));
        ({ ChatStateV2Repository } =
          await import('../chat-state-v2-repository'));
        ({ ChatStateV2Backend } = await import('../chat-state-v2-backend'));
        ({ ChatStorageV2 } = await import('../../lib/chat-storage-v2'));
        ({ resetResolvedCanopyDataDirForTests } =
          await import('@canopy/desktop-shared/canopy-paths'));
        ({ drainAfterTest, drainOpenRepositories } =
          await import('../../__tests__/helpers/chat-delta-journal-scope'));
      });
    } finally {
      // The isolated registry is dropped on return; only the mock flag outlives it.
      jest.dontMock('@canopy/desktop-instrumentation/node');
    }
  });

  /**
   * Spies a test installed, restored after every test. A test that times out
   * never reaches its own `finally`, and the next test would bind to its spy.
   */
  const installedSpies: Array<{ mockRestore: () => void }> = [];

  function restoreInstalledSpies(): void {
    for (const spy of installedSpies.splice(0)) spy.mockRestore();
  }

  const FIELDS = [
    'format4_event',
    'format4_reason',
    'format4_attempt',
    'format4_duration_bucket',
    'format4_remaining_bucket',
    'format4_pause_reason',
    'format4_lost_records_bucket',
    'format4_trigger',
  ];

  const settle = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));

  function sentContexts(): unknown[] {
    return succeedDesktopOperation.mock.calls.map(
      ([, options]: [unknown, { context: unknown }]) => options.context,
    );
  }

  /** Every value is a declared code or a bounded number, and no other key exists. */
  function expectOnlyDeclaredFields(context: unknown): void {
    if (typeof context !== 'object' || context === null)
      throw new Error('Expected a context object');
    expect(Object.keys(context).sort()).toEqual([...FIELDS].sort());
    const event: unknown = Reflect.get(context, 'format4_event');
    const reason: unknown = Reflect.get(context, 'format4_reason');
    const attempt: unknown = Reflect.get(context, 'format4_attempt');
    const bucket: unknown = Reflect.get(context, 'format4_duration_bucket');
    expect(CHAT_FORMAT4_EVENTS).toContain(event);
    expect(CHAT_FORMAT4_REASONS).toContain(reason);
    expect(CHAT_FORMAT4_DURATION_BUCKETS).toContain(bucket);
    expect(CHAT_FORMAT4_REMAINING_BUCKETS).toContain(
      Reflect.get(context, 'format4_remaining_bucket'),
    );
    expect(CHAT_FORMAT4_PAUSE_REASONS).toContain(
      Reflect.get(context, 'format4_pause_reason'),
    );
    expect(CHAT_FORMAT4_REMAINING_BUCKETS).toContain(
      Reflect.get(context, 'format4_lost_records_bucket'),
    );
    expect(CHAT_FORMAT4_TRIGGERS).toContain(
      Reflect.get(context, 'format4_trigger'),
    );
    expect(Number.isInteger(attempt)).toBe(true);
    expect(attempt).toBeGreaterThanOrEqual(0);
    expect(attempt).toBeLessThanOrEqual(6);
  }

  beforeEach(() => {
    startDesktopOperation.mockClear();
    succeedDesktopOperation.mockClear();
  });

  describe('format 4 telemetry payloads', () => {
    it('declares exactly the eight content-free keys', () => {
      expect(DESKTOP_OPERATIONS['canopy.chat_storage_format4']).toEqual({
        kind: 'product',
        posthogEvent: 'chat:storage_format4_update',
        contextKeys: FIELDS,
      });
    });

    it('sends only the declared fields for every event, after the current task', async () => {
      const pathError = Object.assign(
        new Error(
          "ENOSPC: no space left on device, open '/Users/someone/.canopy/chat-storage-v2/project-scope/delta-journal-v2.log'",
        ),
        { code: 'ENOSPC' },
      );
      const outcomes: ChatFormat4Outcome[] = [
        { event: 'promoted', attempt: 1 },
        { event: 'promotion_failed', attempt: 2, error: pathError },
        { event: 'retries_exhausted', attempt: 6 },
        { event: 'newer_format_refused' },
        { event: 'slow_checkpoint', durationMs: 7_500 },
        { event: 'sweep_pass_completed', remaining: 12 },
        { event: 'sweep_paused', reason: 'battery' },
        { event: 'sweep_scope_backed_off', reason: 'integrity' },
        { event: 'prehandoff_completed', durationMs: 2_500, remaining: 0 },
        {
          event: 'prehandoff_bound_exceeded',
          durationMs: 21_000,
          remaining: 40,
        },
        // An abandoned scan's count is unknown.
        {
          event: 'prehandoff_bound_exceeded',
          durationMs: 22_000,
          remaining: undefined,
        },
      ];
      for (const outcome of outcomes) recordChatFormat4Outcome(outcome);
      expect(succeedDesktopOperation).not.toHaveBeenCalled();
      await settle();
      expect(sentContexts()).toEqual([
        {
          format4_event: 'promoted',
          format4_reason: 'none',
          format4_attempt: 1,
          format4_duration_bucket: 'none',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'load',
        },
        {
          format4_event: 'promotion_failed',
          format4_reason: 'disk_full',
          format4_attempt: 2,
          format4_duration_bucket: 'none',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'load',
        },
        {
          format4_event: 'retries_exhausted',
          format4_reason: 'none',
          format4_attempt: 6,
          format4_duration_bucket: 'none',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'load',
        },
        {
          format4_event: 'newer_format_refused',
          format4_reason: 'none',
          format4_attempt: 0,
          format4_duration_bucket: 'none',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'load',
        },
        {
          format4_event: 'slow_checkpoint',
          format4_reason: 'none',
          format4_attempt: 0,
          format4_duration_bucket: '5s_30s',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'load',
        },
        {
          format4_event: 'sweep_pass_completed',
          format4_reason: 'none',
          format4_attempt: 0,
          format4_duration_bucket: 'none',
          format4_remaining_bucket: '6_20',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'sweep',
        },
        {
          format4_event: 'sweep_paused',
          format4_reason: 'none',
          format4_attempt: 0,
          format4_duration_bucket: 'none',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'battery',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'sweep',
        },
        {
          format4_event: 'sweep_scope_backed_off',
          format4_reason: 'integrity',
          format4_attempt: 0,
          format4_duration_bucket: 'none',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'sweep',
        },
        {
          format4_event: 'prehandoff_completed',
          format4_reason: 'none',
          format4_attempt: 0,
          format4_duration_bucket: '1s_5s',
          format4_remaining_bucket: '0',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'pre-handoff',
        },
        {
          format4_event: 'prehandoff_bound_exceeded',
          format4_reason: 'none',
          format4_attempt: 0,
          format4_duration_bucket: '5s_30s',
          format4_remaining_bucket: '21_100',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'pre-handoff',
        },
        {
          format4_event: 'prehandoff_bound_exceeded',
          format4_reason: 'none',
          format4_attempt: 0,
          format4_duration_bucket: '5s_30s',
          format4_remaining_bucket: 'none',
          format4_pause_reason: 'none',
          format4_lost_records_bucket: 'none',
          format4_trigger: 'pre-handoff',
        },
      ]);
      for (const context of sentContexts()) expectOnlyDeclaredFields(context);
      // Neither the path nor the message reaches any call.
      const sent = JSON.stringify([
        startDesktopOperation.mock.calls,
        succeedDesktopOperation.mock.calls,
      ]);
      expect(sent).not.toContain('someone');
      expect(sent).not.toContain('chat-storage-v2');
      expect(sent).not.toContain('no space left');
      for (const [name] of succeedDesktopOperation.mock.calls)
        expect(name).toBe('canopy.chat_storage_format4');
    });

    it('labels what started the work with exactly three fixed values, never anything a caller passes (CAN-7178 PR 1b)', () => {
      expect(CHAT_FORMAT4_TRIGGERS).toEqual(['sweep', 'load', 'pre-handoff']);
      const forged: ChatFormat4Outcome = { event: 'promoted', attempt: 1 };
      Reflect.set(forged, 'trigger', '/Users/someone');
      expect(chatFormat4Labels(forged).format4_trigger).toBe('load');
      expect(
        chatFormat4Labels({ event: 'promoted', attempt: 1, trigger: 'sweep' })
          .format4_trigger,
      ).toBe('sweep');
      expect(
        chatFormat4Labels({
          event: 'promoted',
          attempt: 1,
          trigger: 'pre-handoff',
        }).format4_trigger,
      ).toBe('pre-handoff');
      expect(
        chatFormat4Labels({ event: 'sweep_paused', reason: 'disk' })
          .format4_trigger,
      ).toBe('sweep');
    });

    it('classifies a failure by its type and code alone', () => {
      const reason = (error: unknown): unknown =>
        chatFormat4Labels({ event: 'promotion_failed', attempt: 1, error })
          .format4_reason;
      const coded = (code: string): Error =>
        Object.assign(new Error(`${code} at /private/path`), { code });
      expect(reason(coded('ENOSPC'))).toBe('disk_full');
      expect(reason(coded('EDQUOT'))).toBe('disk_full');
      expect(reason(coded('EACCES'))).toBe('permission');
      expect(reason(coded('EPERM'))).toBe('permission');
      expect(reason(coded('EROFS'))).toBe('permission');
      expect(reason(coded('EIO'))).toBe('io');
      expect(reason(new ChatDeltaJournalIntegrityError('torn segment'))).toBe(
        'integrity',
      );
      expect(reason(new Error('/workspaces/project/worktree failed'))).toBe(
        'other',
      );
      expect(
        reason(Object.assign(new Error('x'), { code: 'not/a/code' })),
      ).toBe('other');
      expect(reason('a string')).toBe('other');
    });
  });

  describe('format 4 sweep telemetry from a real failing load (SWAN, 17 Nov)', () => {
    const scope = { projectId: 'project-x', worktreeId: 'secret-scope-7' };
    let root: string;
    const previousDataDir = process.env.CANOPY_DATA_DIR;

    const pathsFor = (): {
      tabs: string;
      archives: string;
      journal: string;
    } => {
      const workspace = join(root, 'workspaces', scope.projectId);
      return {
        tabs: join(workspace, 'chats', `${scope.worktreeId}.json`),
        archives: join(workspace, 'chat-archives', `${scope.worktreeId}.json`),
        journal: join(workspace, 'chat-journals', `${scope.worktreeId}.jsonl`),
      };
    };

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'format4-sweep-telemetry-'));
      process.env.CANOPY_DATA_DIR = root;
      resetResolvedCanopyDataDirForTests();
      const store = ChatStorageV2.fromLegacyPaths(pathsFor());
      await store.migrate(
        scopeSource([
          { id: 'chat', messages: [message('initial', 'Initial', 'user')] },
        ]),
      );
      const backend = new ChatStateV2Backend(store, {
        enableFormat4: true,
        deltaJournal: {},
      });
      await backend.promoteToDeltaJournal();
      backend.releaseJournal();
    });

    afterEach(async () => {
      restoreInstalledSpies();
      await drainOpenRepositories();
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      resetResolvedCanopyDataDirForTests();
      await rm(root, { recursive: true, force: true });
    });

    it('sends a fixed reason code only: no message, errno text, path or scope id', async () => {
      const leaked = join(root, 'chat-storage-v2', scope.worktreeId, 'journal');
      const promote = jest
        .spyOn(ChatStateV2Backend.prototype, 'promoteToFormat4')
        .mockRejectedValue(
          Object.assign(
            new Error(
              `ENOSPC: no space left on device, open '${leaked}' for ${scope.worktreeId}`,
            ),
            { code: 'ENOSPC', path: leaked, syscall: 'open' },
          ),
        );
      installedSpies.push(promote);
      const target = drainAfterTest(
        new ChatStateV2Repository({
          resolvePaths: pathsFor,
          enableFormat4: true,
          deltaJournalIdleCheckpointMs: 60_000,
          idleScopeUnloadMs: 0,
        }),
      );
      let now = 0;
      const sweep = new ChatFormat4Sweep({
        dataDir: root,
        target: {
          ...repositoryChatFormat4SweepTarget(target, () => true),
          sweepAllowed: (): boolean => true,
        },
        resolveStore: (): ChatStorageV2 =>
          ChatStorageV2.fromLegacyPaths(pathsFor()),
        report: recordChatFormat4Outcome,
        conditions: {
          turnInFlight: (): boolean => false,
          idleMs: (): number => Number.MAX_SAFE_INTEGER,
          onBattery: (): boolean => false,
          freeBytes: (): Promise<number | undefined> =>
            Promise.resolve(1024 ** 4),
        },
        clock: {
          now: (): number => now,
          sleep: (): Promise<void> => Promise.resolve(),
        },
      });
      try {
        await sweep.beginLaunch();
        for (let pass = 0; pass < 8; pass += 1) {
          now += 3_600_000;
          await sweep.runPass();
        }
      } finally {
        promote.mockRestore();
      }
      await settle();
      const contexts = sentContexts();
      expect(contexts).toContainEqual(
        expect.objectContaining({
          format4_event: 'sweep_scope_backed_off',
          format4_reason: 'disk_full',
        }),
      );
      for (const context of contexts) expectOnlyDeclaredFields(context);
      const sent = JSON.stringify(contexts);
      for (const secret of [
        root,
        leaked,
        scope.worktreeId,
        scope.projectId,
        'ENOSPC',
        'no space left',
        'open',
      ])
        expect(sent).not.toContain(secret);
    });
  });

  describe('the quarantine of a legacy file no reader can recover (CAN-7851)', () => {
    it('is reported with fixed codes only: its own event, and the unrecoverable reason', () => {
      expect(CHAT_FORMAT4_EVENTS).toContain('sweep_scope_quarantined');
      expect(CHAT_FORMAT4_REASONS).toContain('unrecoverable');
      expect(
        chatFormat4Labels({
          event: 'sweep_scope_quarantined',
        } as unknown as ChatFormat4Outcome),
      ).toMatchObject({
        format4_event: 'sweep_scope_quarantined',
        format4_reason: 'unrecoverable',
        format4_attempt: 0,
        format4_duration_bucket: 'none',
        format4_remaining_bucket: 'none',
        format4_pause_reason: 'none',
        format4_lost_records_bucket: 'none',
      });
      expect(
        chatFormat4Labels({
          event: 'sweep_scope_backed_off',
          reason: 'unrecoverable',
        } as unknown as ChatFormat4Outcome).format4_reason,
      ).toBe('unrecoverable');
    });

    it('reports a scope whose journal still needs that file with its own reason (review of #10972)', () => {
      expect(CHAT_FORMAT4_REASONS).toContain('unrecoverable_journal');
      expect(
        chatFormat4Labels({
          event: 'sweep_scope_backed_off',
          reason: 'unrecoverable_journal',
        } as unknown as ChatFormat4Outcome).format4_reason,
      ).toBe('unrecoverable_journal');
    });
    it('reports the journal records a quarantine skipped in its own bucket, with the unrecoverable_journal reason when there were any (CAN-8009)', () => {
      const labels = (lostRecords: unknown): Record<string, unknown> =>
        chatFormat4Labels({
          event: 'sweep_scope_quarantined',
          lostRecords,
        } as unknown as ChatFormat4Outcome);
      expect(labels(0)).toMatchObject({
        format4_reason: 'unrecoverable',
        format4_lost_records_bucket: '0',
        format4_remaining_bucket: 'none',
      });
      expect(labels(3)).toMatchObject({
        format4_reason: 'unrecoverable_journal',
        format4_lost_records_bucket: '1_5',
        format4_remaining_bucket: 'none',
      });
      expect(labels(250)).toMatchObject({
        format4_reason: 'unrecoverable_journal',
        format4_lost_records_bucket: 'gt_100',
      });
      for (const odd of [undefined, 2.5, '7', Number.NaN])
        expect(labels(odd)).toMatchObject({
          format4_reason: 'unrecoverable',
          format4_lost_records_bucket: 'none',
        });
    });
  });
});
