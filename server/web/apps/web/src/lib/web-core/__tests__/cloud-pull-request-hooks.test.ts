jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import {
  createCloudPullRequestHookObserver,
  type CloudPullRequestCheck,
  type CloudPullRequestObservation,
} from '../cloud-pull-request-hooks';
import type { CloudHookEvent } from '../cloud-hooks';

const HEAD = 'a'.repeat(40);
const NOW = Date.parse('2026-11-14T12:00:00.000Z');
const HOUR = 60 * 60_000;
const openedAgo = (ms: number) => ({
  openedAt: new Date(NOW - ms).toISOString(),
});

type Look = Partial<CloudPullRequestObservation> | null;
type Status = CloudPullRequestCheck['status'];

const checks = (
  statuses: Record<string, Status>,
  run: string | null = null,
) => ({
  checks: Object.entries(statuses).map(([key, status]) => ({
    key,
    name: 'build',
    status,
    run,
  })),
});
const partly = (statuses: Record<string, Status>) => ({
  ...checks(statuses),
  checksComplete: false,
});
const PENDING = checks({ ci: 'pending' });
const FAILED = checks({ ci: 'failure' });
const PASSED = checks({ ci: 'success' });

function sweep() {
  let stored: unknown = null;
  const world = {
    now: NOW,
    writes: 0,
    accept: (_event: CloudHookEvent): void => undefined,
    stored: () => stored,
    store: (value: unknown) => {
      stored = value;
    },
  };
  const hooks = createCloudPullRequestHookObserver({
    now: () => new Date(world.now),
    store: {
      read: async () => stored,
      commit: async (_id, { state, expected, events, signal }) => {
        if (JSON.stringify(stored) !== JSON.stringify(expected)) return false;
        events.forEach(world.accept);
        signal?.throwIfAborted();
        world.writes += 1;
        stored = JSON.parse(JSON.stringify(state));
        return true;
      },
    },
  });
  const start = async () => {
    const checkpoint = await hooks.checkpoint('repository-row');
    if (checkpoint === null) throw new Error('No checkpoint.');
    return (look: Look, signal?: AbortSignal) =>
      hooks.observe({
        worktreeExternalId: 'worktree',
        checkpoint,
        signal,
        observed: look && {
          repository: 'acme/widgets',
          number: 42,
          url: 'https://github.com/acme/widgets/pull/42',
          state: 'open',
          headSha: HEAD,
          headBranch: 'feature/hooks',
          baseBranch: 'main',
          checks: [],
          checksComplete: true,
          hasConflicts: false,
          ...openedAgo(13 * 24 * HOUR),
          ...look,
        },
      });
  };
  return Object.assign(world, {
    start,
    look: async (look: Look, signal?: AbortSignal) =>
      (await start())(look, signal),
  });
}

function recording() {
  const world = sweep();
  const fired: CloudHookEvent[] = [];
  world.accept = (event) => void fired.push(event);
  return Object.assign(world, {
    keys: (trigger: string) =>
      fired
        .filter((event) => event.triggerName === trigger)
        .map((event) => event.occurrenceKey),
    take: () => fired.splice(0),
  });
}

const DONE = 'pr:checks:finished';
const FAIL_DONE = [DONE, 'pr:checks:finished:has-fail'];
const FAIL = ['pr:checks:fail', ...FAIL_DONE];
const PASS_ALL = ['pr:checks:pass', 'pr:checks:pass:all', DONE];
const many = (late: Status) =>
  checks(
    Object.fromEntries(
      Array.from({ length: 5000 }, (_, index) => [
        `check-${String(index)}`,
        index === 4990 ? late : 'success',
      ]),
    ),
  );

describe('what each look at a pull request fires', () => {
  it.each<[string, ...[Look, ...string[]][]]>([
    ['nothing for one opened long before the first look', [FAILED]],
    [
      'create for one opened in the last hour',
      [{ ...openedAgo(HOUR), ...FAILED }, 'pr:create', ...FAIL],
    ],
    ['nothing for one just past that hour', [openedAgo(HOUR + 1)]],
    [
      'nothing for a new one already merged',
      [{ ...openedAgo(1), state: 'merged' }],
    ],
    [
      'create for one that appears later, with what it already shows',
      [null],
      [
        { ...FAILED, hasConflicts: true },
        'pr:create',
        ...FAIL,
        'pr:merge-conflicts',
      ],
      [null],
    ],
    [
      'create for the next pull request of the branch',
      [{ number: 41, state: 'closed' }],
      [{ state: 'draft' }, 'pr:create'],
      [{ repository: 'acme/other', state: 'closed' }],
    ],
    [
      'fail as a check fails, and finished once all are done',
      [checks({ build: 'pending', lint: 'pending' })],
      [checks({ build: 'failure', lint: 'pending' }), 'pr:checks:fail'],
      [
        checks({ build: 'failure', lint: 'success' }),
        'pr:checks:pass',
        ...FAIL_DONE,
      ],
      [checks({ lint: 'success', build: 'failure' })],
    ],
    [
      'everything for checks that ran between looks, a neutral one passing',
      [{}],
      [checks({ build: 'success', lint: 'neutral' }), ...PASS_ALL],
    ],
    [
      'finished again for a rerun with the same outcome',
      [checks({ ci: 'failure' }, 'run-1')],
      [checks({ ci: 'failure' }, 'run-2'), ...FAIL_DONE],
      [checks({ ci: 'failure' }, 'run-2')],
    ],
    [
      'the checks of a new head afresh',
      [{ ...FAILED, hasConflicts: true }],
      [{ ...FAILED, headSha: 'b'.repeat(40), hasConflicts: true }, ...FAIL],
      [{ ...partly({}), headSha: 'c'.repeat(40) }],
      [{ ...FAILED, headSha: 'c'.repeat(40) }, ...FAIL],
    ],
    [
      'a failure among 5,000 checks',
      [many('success')],
      [many('failure'), ...FAIL],
    ],
    [
      'a finished set once, whatever partly read lists come between',
      [checks({ build: 'success', lint: 'success' })],
      [partly({ build: 'failure' }), 'pr:checks:fail'],
      [checks({ build: 'failure', lint: 'success' }), ...FAIL_DONE],
      [partly({ build: 'failure' })],
      [checks({ build: 'failure', lint: 'success' })],
    ],
    [
      'no finished or pass-all from a partly read list',
      [partly({ ci: 'pending' })],
      [partly({ ci: 'success' }), 'pr:checks:pass'],
      [PASSED, 'pr:checks:pass:all', DONE],
    ],
    [
      'fail for the second of two checks with one name',
      [checks({ 'app-1': 'failure', 'app-2': 'pending' })],
      [checks({ 'app-1': 'failure', 'app-2': 'failure' }), ...FAIL],
    ],
    [
      'finished but no pass for a check that needs attention',
      [PENDING],
      [checks({ ci: 'attention' }), DONE],
      [PASSED, ...PASS_ALL],
    ],
    [
      'conflicts as they appear, not while mergeability is unknown',
      [{ hasConflicts: null }],
      [{ hasConflicts: true }, 'pr:merge-conflicts'],
      [{ hasConflicts: null }],
      [{ hasConflicts: true }],
      [{}],
      [{ hasConflicts: true }, 'pr:merge-conflicts'],
    ],
    [
      'merged once, and nothing its checks show after',
      [{}],
      [{ state: 'merged', ...FAILED }, 'pr:merged'],
      [{ state: 'merged' }],
      [{ state: 'closed' }],
    ],
    [
      'closed once',
      [{ state: 'draft' }],
      [{ state: 'closed' }, 'pr:closed'],
      [{ state: 'closed' }],
    ],
  ])('%s', async (_, ...looks) => {
    const world = recording();
    for (const [look, ...triggers] of looks) {
      expect(await world.look(look)).toBe(true);
      expect(world.take().map((event) => event.triggerName)).toEqual(triggers);
    }
  });
});

describe('the sweep', () => {
  it("hands each change over once, with the pull request's values, and writes only what changed", async () => {
    const world = recording();
    for (const look of [PENDING, PENDING, FAILED, FAILED])
      await world.look(look);
    const event = (triggerName: string) => ({
      worktreeId: 'worktree',
      triggerName,
      occurrenceKey: expect.stringMatching(
        `^github:acme/widgets#42:${triggerName}:${HEAD}:1:[0-9a-f]{16}$`,
      ),
      pullRequest: {
        repository: 'acme/widgets',
        number: 42,
        url: 'https://github.com/acme/widgets/pull/42',
        branch: 'feature/hooks',
        baseBranch: 'main',
      },
    });
    expect(world.take()).toEqual(FAIL.map(event));
    expect(world.writes).toBe(2);
  });

  it('starts over from a state it did not write', async () => {
    const world = recording();
    world.store({ v: 2 });
    await world.look(PENDING);
    await world.look(FAILED);
    expect(world.take()).toHaveLength(3);
  });

  it('names a retried change as before, though other checks moved on, and a rerun as a new one', async () => {
    const world = recording();
    const { accept } = world;
    const run = (id: string, build: Status, lint: Status = 'success') =>
      checks({ build, lint }, id);
    await world.look(run('1', 'pending', 'pending'));
    const before = world.stored();
    world.accept = (event) => {
      accept(event);
      throw new Error('Database is down.');
    };
    await expect(world.look(run('1', 'failure', 'pending'))).rejects.toThrow(
      'Database is down.',
    );
    expect(world.stored()).toEqual(before);
    await expect(world.look(run('2', 'failure', 'pending'))).rejects.toThrow();
    world.accept = accept;
    await world.look(run('1', 'failure'));
    await world.look(run('1', 'pending'));
    await world.look(run('1', 'failure'));

    const [first, otherRun, retried, again] = world.keys('pr:checks:fail');
    expect(retried).toBe(first);
    expect(otherRun).not.toBe(first);
    expect(again).toBe(first?.replace(`${HEAD}:1:`, `${HEAD}:3:`));
  });

  it("keeps a new pull request new when its first look's hand-over is retried past the hour", async () => {
    const world = recording();
    const { accept } = world;
    world.accept = () => {
      throw new Error('Database is down.');
    };
    await expect(world.look(openedAgo(1))).rejects.toThrow('Database is down.');
    Object.assign(world, { accept, now: NOW + 2 * HOUR });
    await world.look(openedAgo(1));
    expect(world.keys('pr:create')).toEqual([
      `github:acme/widgets#42:pr:create:${HEAD}:1`,
    ]);
  });

  it('fires and writes nothing for a look that finished after a later one, or past the deadline', async () => {
    const world = recording();
    const slowFirst = await world.start();
    await world.look(PENDING);
    const slow = await world.start();
    await world.look(PASSED);
    world.take();
    const kept = world.stored();
    expect(await slowFirst(openedAgo(1))).toBe(false);
    expect(await slow(FAILED)).toBe(false);
    expect(await world.look(FAILED, AbortSignal.abort())).toBe(false);
    expect(world.take()).toEqual([]);

    const deadline = new AbortController();
    world.accept = () => deadline.abort();
    await expect(world.look(FAILED, deadline.signal)).rejects.toThrow();
    expect(world.stored()).toBe(kept);
  });

  it('leaves alone a pull request with more checks than it can store', async () => {
    const world = recording();
    await world.look(PENDING);
    const kept = world.stored();
    const tooMany = many('failure');
    expect(
      await world.look({
        checks: [...tooMany.checks, ...FAILED.checks],
      }),
    ).toBe(true);
    expect(world.take()).toEqual([]);
    expect(world.stored()).toBe(kept);
  });
});
