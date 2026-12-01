// CAN-6882 (cloud pipelines CP-48): the PR sweep fires a cloud worktree's
// pull request hooks from what changed since its last look, as desktop's PR
// poller fires a local worktree's: the first look at a repository fires
// nothing, a new pull request fires pr:create with what its checks already
// show, its checks fire as desktop's do (a rerun included), merging or
// closing fires once, an unknown mergeability keeps the last known one, and
// a look that sees the same state, or is retried after a failure, starts
// nothing more while any later change is a new occurrence.

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import type { HookTriggerName } from '@canopy/protocol/hook-triggers';
import {
  cloudPullRequestHookChanges,
  cloudPullRequestHookPull,
  createCloudPullRequestHookObserver,
  parseCloudPullRequestHookState,
  type CloudPullRequestCheck,
  type CloudPullRequestHookObserver,
  type CloudPullRequestHookState,
  type CloudPullRequestHookStateStore,
  type CloudPullRequestObservation,
} from '../cloud-pull-request-hooks';
import type { CloudHookEvent } from '../cloud-hooks';

const WORKTREE = '11111111-1111-4111-8111-111111111111';
const REPOSITORY_ROW = '66666666-6666-4666-8666-666666666666';
const HEAD = 'a'.repeat(40);
const NOW = new Date('2026-11-14T12:00:00.000Z');
/** Opened well before the hooks first looked. */
const LONG_AGO = '2026-11-01T00:00:00.000Z';
const NEW_HEAD = 'b'.repeat(40);

function look(
  overrides: Partial<CloudPullRequestObservation> = {},
): CloudPullRequestObservation {
  return {
    repository: 'acme/widgets',
    number: 42,
    url: 'https://github.com/acme/widgets/pull/42',
    state: 'open',
    headSha: HEAD,
    openedAt: LONG_AGO,
    headBranch: 'feature/hooks',
    baseBranch: 'main',
    checks: [],
    checksComplete: true,
    hasConflicts: false,
    ...overrides,
  };
}

function checks(
  entries: Record<string, CloudPullRequestCheck['status']>,
  run: string | null = null,
): CloudPullRequestCheck[] {
  return Object.entries(entries).map(([name, status]) => ({
    key: `run::${name}`,
    name,
    status,
    run: run === null ? null : `${name}-${run}`,
  }));
}

function state(
  observed: CloudPullRequestObservation | null,
  generation = 0,
): CloudPullRequestHookState {
  return { v: 1, generation, pull: cloudPullRequestHookPull(null, observed) };
}

function triggers(
  previous: CloudPullRequestHookState | null,
  observed: CloudPullRequestObservation | null,
): HookTriggerName[] {
  return cloudPullRequestHookChanges(previous, observed, NOW).map(
    (change) => change.triggerName,
  );
}

describe('what changed between two looks', () => {
  it('only records a pull request opened long before its first look', () => {
    expect(triggers(null, look({ checks: checks({ ci: 'failure' }) }))).toEqual(
      [],
    );
  });

  it('fires pr:create on the first look at a pull request opened just now, with what its checks show', () => {
    const justOpened = new Date(NOW.getTime() - 10 * 60_000).toISOString();
    expect(
      triggers(
        null,
        look({ openedAt: justOpened, checks: checks({ ci: 'failure' }) }),
      ),
    ).toEqual([
      'pr:create',
      'pr:checks:fail',
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
    ]);
    expect(
      triggers(null, look({ openedAt: justOpened, state: 'merged' })),
    ).toEqual([]);
  });

  it('fires pr:create for a pull request it had not seen open, with what its checks already show', () => {
    expect(triggers(state(null), look())).toEqual(['pr:create']);
    expect(
      triggers(
        state(look({ number: 41, state: 'closed' })),
        look({ checks: checks({ lint: 'failure' }), hasConflicts: true }),
      ),
    ).toEqual([
      'pr:create',
      'pr:checks:fail',
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
      'pr:merge-conflicts',
    ]);
    expect(triggers(state(null), look({ state: 'merged' }))).toEqual([]);
    expect(triggers(state(look()), null)).toEqual([]);
  });

  it('fires pr:checks:fail when a check newly fails, and finished:has-fail once all are done', () => {
    const pending = look({
      checks: checks({ build: 'pending', lint: 'pending' }),
    });
    const oneFailed = look({
      checks: checks({ build: 'failure', lint: 'pending' }),
    });
    const done = look({
      checks: checks({ build: 'failure', lint: 'success' }),
    });
    expect(triggers(state(pending), oneFailed)).toEqual(['pr:checks:fail']);
    expect(triggers(state(oneFailed), done)).toEqual([
      'pr:checks:pass',
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
    ]);
    expect(triggers(state(done), done)).toEqual([]);
  });

  it('fires every check trigger when a run starts and finishes between looks', () => {
    const passed = look({
      checks: checks({ build: 'success', lint: 'neutral' }),
    });
    expect(triggers(state(look()), passed)).toEqual([
      'pr:checks:pass',
      'pr:checks:pass:all',
      'pr:checks:finished',
    ]);
  });

  it('fires a finished set again when a rerun with the same outcome finished between looks', () => {
    const first = look({ checks: checks({ build: 'failure' }, 'run-1') });
    const rerun = look({ checks: checks({ build: 'failure' }, 'run-2') });
    expect(triggers(state(first), rerun)).toEqual([
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
    ]);
    expect(triggers(state(rerun), rerun)).toEqual([]);
  });

  it("starts a new head's checks afresh", () => {
    const failed = look({ checks: checks({ build: 'failure' }) });
    expect(
      triggers(
        state(failed),
        look({ headSha: NEW_HEAD, checks: checks({ build: 'failure' }) }),
      ),
    ).toEqual([
      'pr:checks:fail',
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
    ]);
  });

  it('reads every check, however many', () => {
    const many: CloudPullRequestCheck[] = Array.from(
      { length: 600 },
      (_, index) => ({
        key: `run::check-${index}`,
        name: `check-${index}`,
        status: 'success',
        run: null,
      }),
    );
    const failedLate = many.map((check, index) =>
      index === 550 ? { ...check, status: 'failure' as const } : check,
    );
    expect(
      triggers(state(look({ checks: many })), look({ checks: failedLate })),
    ).toEqual([
      'pr:checks:fail',
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
    ]);
  });

  it('fires a finished set once, whatever partly read lists come between', () => {
    const finished = state(
      look({ checks: checks({ build: 'success', lint: 'success' }) }),
    );
    // A partly read list keeps the outcome it read, and the checks it didn't.
    const partial = look({
      checks: checks({ build: 'failure' }),
      checksComplete: false,
    });
    expect(triggers(finished, partial)).toEqual(['pr:checks:fail']);
    const afterPartial: CloudPullRequestHookState = {
      ...finished,
      pull: cloudPullRequestHookPull(finished, partial),
    };
    expect(afterPartial.pull?.checks.map((check) => check.status)).toEqual([
      'failure',
      'success',
    ]);
    // The next full read finishes the set it now is, once.
    const failedSet = look({
      checks: checks({ build: 'failure', lint: 'success' }),
    });
    expect(triggers(afterPartial, failedSet)).toEqual([
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
    ]);
    // The same set read in full again, after a partial read, fires nothing.
    const again: CloudPullRequestHookState = {
      ...finished,
      pull: cloudPullRequestHookPull(
        {
          ...finished,
          pull: cloudPullRequestHookPull(afterPartial, failedSet),
        },
        look({ checks: checks({ build: 'failure' }), checksComplete: false }),
      ),
    };
    expect(triggers(again, failedSet)).toEqual([]);
  });

  it('tells apart checks that share a name', () => {
    const appCheck = (
      app: number,
      status: CloudPullRequestCheck['status'],
    ) => ({
      key: `run:${app}:build`,
      name: 'build',
      status,
      run: null,
    });
    expect(
      triggers(
        state(
          look({ checks: [appCheck(1, 'failure'), appCheck(2, 'pending')] }),
        ),
        look({ checks: [appCheck(1, 'failure'), appCheck(2, 'failure')] }),
      ),
    ).toEqual([
      'pr:checks:fail',
      'pr:checks:finished',
      'pr:checks:finished:has-fail',
    ]);
  });

  it('fires merge conflicts when they appear, keeping the last known mergeability while it is unknown', () => {
    expect(triggers(state(look()), look({ hasConflicts: true }))).toEqual([
      'pr:merge-conflicts',
    ]);
    const conflicted = state(look({ hasConflicts: true }));
    expect(triggers(conflicted, look({ hasConflicts: null }))).toEqual([]);
    const recomputing: CloudPullRequestHookState = {
      ...conflicted,
      pull: cloudPullRequestHookPull(conflicted, look({ hasConflicts: null })),
    };
    expect(recomputing.pull?.hasConflicts).toBe(true);
    expect(triggers(recomputing, look({ hasConflicts: true }))).toEqual([]);
    expect(
      triggers(
        state(look({ hasConflicts: null })),
        look({ hasConflicts: true }),
      ),
    ).toEqual(['pr:merge-conflicts']);
  });

  it('never counts action required or stale as passing', () => {
    const waiting = state(look({ checks: checks({ build: 'pending' }) }));
    expect(
      triggers(waiting, look({ checks: checks({ build: 'attention' }) })),
    ).toEqual(['pr:checks:finished']);
    expect(
      triggers(
        state(look({ checks: checks({ build: 'attention' }) })),
        look({ checks: checks({ build: 'success' }) }),
      ),
    ).toEqual(['pr:checks:pass', 'pr:checks:pass:all', 'pr:checks:finished']);
  });

  it('fires no finished or pass-all from a partly read list', () => {
    const waiting = state(
      look({ checks: checks({ build: 'pending' }), checksComplete: false }),
    );
    const partial = look({
      checks: checks({ build: 'success' }),
      checksComplete: false,
    });
    expect(triggers(waiting, partial)).toEqual(['pr:checks:pass']);
    const partlyRead: CloudPullRequestHookState = {
      ...waiting,
      pull: cloudPullRequestHookPull(waiting, partial),
    };
    expect(
      triggers(partlyRead, look({ checks: checks({ build: 'success' }) })),
    ).toEqual(['pr:checks:pass:all', 'pr:checks:finished']);
  });

  it('fires pr:merged or pr:closed once', () => {
    expect(triggers(state(look()), look({ state: 'merged' }))).toEqual([
      'pr:merged',
    ]);
    expect(
      triggers(state(look({ state: 'merged' })), look({ state: 'merged' })),
    ).toEqual([]);
    expect(
      triggers(state(look({ state: 'draft' })), look({ state: 'closed' })),
    ).toEqual(['pr:closed']);
    expect(
      triggers(state(look({ state: 'closed' })), look({ state: 'closed' })),
    ).toEqual([]);
  });

  it('keys each change by the pull request, the head and the next generation', () => {
    const [change] = cloudPullRequestHookChanges(
      state(look(), 4),
      look({ checks: checks({ build: 'failure' }) }),
      NOW,
    );
    expect(change?.occurrenceKey).toMatch(
      new RegExp(
        `^github:acme/widgets#42:pr:checks:fail:${HEAD}:5:[0-9a-f]{16}$`,
      ),
    );
  });

  it('reads back only a state it wrote', () => {
    const written = state(look({ checks: checks({ build: 'success' }) }), 3);
    expect(
      parseCloudPullRequestHookState(JSON.parse(JSON.stringify(written))),
    ).toEqual(written);
    expect(parseCloudPullRequestHookState(null)).toBeNull();
    expect(parseCloudPullRequestHookState({ v: 2 })).toBeNull();
  });
});

/** An occurrence key without its checks' runs. */
function withoutRuns(key: string): string {
  return key.replace(/:[0-9a-f]{16}$/, '');
}

/** One sweep look: the checkpoint, then what it observed. */
async function lookOnce(
  hooks: CloudPullRequestHookObserver,
  observed: CloudPullRequestObservation | null,
  signal?: AbortSignal,
): Promise<boolean> {
  const checkpoint = await hooks.checkpoint(REPOSITORY_ROW);
  if (checkpoint === null) throw new Error('No checkpoint.');
  return hooks.observe({
    worktreeExternalId: WORKTREE,
    checkpoint,
    observed,
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * A state store that compares and sets, as the column's UPDATE does, and
 * accepts a commit's events in the same step: an accept that throws leaves
 * the state, as the transaction's rollback does.
 */
function memoryStateStore(
  accept: (event: CloudHookEvent) => Promise<unknown> = async () => undefined,
) {
  const stored = new Map<string, unknown>();
  let writes = 0;
  const store: CloudPullRequestHookStateStore = {
    read: async (id) => stored.get(id) ?? null,
    commit: async (id, { state: value, expected, events, signal }) => {
      signal?.throwIfAborted();
      if (
        JSON.stringify(stored.get(id) ?? null) !==
        JSON.stringify(expected ?? null)
      )
        return false;
      for (const event of events) await accept(event);
      // Past the deadline inside the transaction: it rolls back.
      signal?.throwIfAborted();
      writes += 1;
      stored.set(id, JSON.parse(JSON.stringify(value)));
      return true;
    },
  };
  return { stored, writes: () => writes, store };
}

describe('the sweep observer', () => {
  function observer(accept: (event: CloudHookEvent) => Promise<unknown>) {
    const memory = memoryStateStore(accept);
    const hooks = createCloudPullRequestHookObserver({
      store: memory.store,
      now: () => NOW,
    });
    return {
      stored: memory.stored,
      writes: memory.writes,
      generation: () =>
        parseCloudPullRequestHookState(memory.stored.get(REPOSITORY_ROW))
          ?.generation,
      look: (
        observed: CloudPullRequestObservation | null,
        signal?: AbortSignal,
      ) => lookOnce(hooks, observed, signal),
    };
  }

  it('baselines, then fires each change once with the pull request values', async () => {
    const fired: CloudHookEvent[] = [];
    const sweep = observer(async (event) => {
      fired.push(event);
    });
    expect(
      await sweep.look(look({ checks: checks({ build: 'pending' }) })),
    ).toBe(true);
    expect(fired).toEqual([]);
    const failed = look({ checks: checks({ build: 'failure' }) });
    await sweep.look(failed);
    await sweep.look(failed);
    expect(fired).toEqual([
      {
        worktreeId: WORKTREE,
        triggerName: 'pr:checks:fail',
        occurrenceKey: expect.stringMatching(
          new RegExp(`^github:acme/widgets#42:pr:checks:fail:${HEAD}:1:`),
        ),
        pullRequest: {
          repository: 'acme/widgets',
          number: 42,
          url: 'https://github.com/acme/widgets/pull/42',
          branch: 'feature/hooks',
          baseBranch: 'main',
        },
      },
      expect.objectContaining({ triggerName: 'pr:checks:finished' }),
      expect.objectContaining({ triggerName: 'pr:checks:finished:has-fail' }),
    ]);
    expect(sweep.generation()).toBe(1);
    // The unchanged look wrote nothing.
    expect(sweep.writes()).toBe(2);
  });

  it('keeps the earlier state when a change could not be recorded, so the retry names the same occurrences', async () => {
    const fired: string[] = [];
    let down = true;
    const sweep = observer(async (event) => {
      if (down && event.triggerName === 'pr:checks:finished')
        throw new Error('database unavailable');
      fired.push(event.occurrenceKey);
    });
    await sweep.look(look({ checks: checks({ build: 'pending' }) }));
    const failed = look({ checks: checks({ build: 'failure' }) });
    await expect(sweep.look(failed)).rejects.toThrow('database unavailable');
    expect(sweep.generation()).toBe(0);
    down = false;
    expect(await sweep.look(failed)).toBe(true);
    // The retry names the occurrence the first try recorded.
    expect(fired[1]).toBe(fired[0]);
    expect(fired.map(withoutRuns)).toEqual([
      `github:acme/widgets#42:pr:checks:fail:${HEAD}:1`,
      `github:acme/widgets#42:pr:checks:fail:${HEAD}:1`,
      `github:acme/widgets#42:pr:checks:finished:${HEAD}:1`,
      `github:acme/widgets#42:pr:checks:finished:has-fail:${HEAD}:1`,
    ]);
  });

  it('never reuses a generation after a failed look and a quiet one', async () => {
    const fired: string[] = [];
    let down = true;
    const sweep = observer(async (event) => {
      if (down && event.triggerName === 'pr:checks:finished')
        throw new Error('database unavailable');
      if (event.triggerName === 'pr:checks:fail')
        fired.push(event.occurrenceKey);
    });
    await sweep.look(look({ checks: checks({ build: 'pending' }, 'run-1') }));
    await expect(
      sweep.look(look({ checks: checks({ build: 'failure' }, 'run-1') })),
    ).rejects.toThrow('database unavailable');
    down = false;
    // A rerun is pending before the next look, which sees the state the
    // failed look left: nothing to fire, nothing written.
    await sweep.look(look({ checks: checks({ build: 'pending' }, 'run-1') }));
    await sweep.look(look({ checks: checks({ build: 'failure' }, 'run-2') }));
    // Same generation, but the rerun's runs make it a new occurrence.
    expect(fired.map(withoutRuns)).toEqual([
      `github:acme/widgets#42:pr:checks:fail:${HEAD}:1`,
      `github:acme/widgets#42:pr:checks:fail:${HEAD}:1`,
    ]);
    expect(fired[1]).not.toBe(fired[0]);
  });

  it('fires a rerun that fails again on the same head as a new occurrence', async () => {
    const fired: string[] = [];
    const sweep = observer(async (event) => {
      if (event.triggerName === 'pr:checks:fail')
        fired.push(event.occurrenceKey);
    });
    const pending = look({ checks: checks({ build: 'pending' }) });
    const failed = look({ checks: checks({ build: 'failure' }) });
    await sweep.look(pending);
    await sweep.look(failed);
    await sweep.look(pending);
    await sweep.look(failed);
    expect(fired.map(withoutRuns)).toEqual([
      `github:acme/widgets#42:pr:checks:fail:${HEAD}:1`,
      `github:acme/widgets#42:pr:checks:fail:${HEAD}:3`,
    ]);
  });
});

describe('overlapping, late and first looks', () => {
  it('leaves the state of a look that sampled later', async () => {
    const accepted: string[] = [];
    const memory = memoryStateStore(async (event) => {
      accepted.push(event.triggerName);
    });
    const hooks = createCloudPullRequestHookObserver({
      store: memory.store,
      now: () => NOW,
    });
    memory.stored.set(
      REPOSITORY_ROW,
      state(look({ checks: checks({ build: 'pending' }) })),
    );
    // A slow look reads its checkpoint, then samples GitHub...
    const slow = await hooks.checkpoint(REPOSITORY_ROW);
    if (slow === null) throw new Error('No checkpoint.');
    // ...while a later look samples the check passing and keeps that.
    await lookOnce(hooks, look({ checks: checks({ build: 'success' }) }));
    const kept = memory.stored.get(REPOSITORY_ROW);
    expect(
      await hooks.observe({
        worktreeExternalId: WORKTREE,
        checkpoint: slow,
        // It sampled the run failing before the rerun passed.
        observed: look({ checks: checks({ build: 'failure' }) }),
      }),
    ).toBe(false);
    expect(memory.stored.get(REPOSITORY_ROW)).toEqual(kept);
    // It accepted nothing: only the later look's events stand.
    expect(accepted).toEqual([
      'pr:checks:pass',
      'pr:checks:pass:all',
      'pr:checks:finished',
    ]);
  });

  it('accepts and writes nothing past the sweep deadline', async () => {
    const accepted: string[] = [];
    const memory = memoryStateStore(async (event) => {
      accepted.push(event.triggerName);
    });
    const deadline = new AbortController();
    const hooks = createCloudPullRequestHookObserver({
      store: memory.store,
      now: () => NOW,
    });
    const baseline = state(look({ checks: checks({ build: 'pending' }) }));
    memory.stored.set(REPOSITORY_ROW, baseline);
    // The deadline passed while the look sampled GitHub.
    deadline.abort();
    expect(
      await lookOnce(
        hooks,
        look({ checks: checks({ build: 'failure' }) }),
        deadline.signal,
      ),
    ).toBe(false);
    expect(accepted).toEqual([]);
    expect(memory.stored.get(REPOSITORY_ROW)).toBe(baseline);
  });

  it('rolls back a commit the deadline passes during', async () => {
    const deadline = new AbortController();
    const accepted: string[] = [];
    const memory = memoryStateStore(async (event) => {
      accepted.push(event.triggerName);
      // The deadline passes while the transaction waits.
      deadline.abort();
    });
    const hooks = createCloudPullRequestHookObserver({
      store: memory.store,
      now: () => NOW,
    });
    const baseline = state(look({ checks: checks({ build: 'pending' }) }));
    memory.stored.set(REPOSITORY_ROW, baseline);
    await expect(
      lookOnce(
        hooks,
        look({ checks: checks({ build: 'failure' }) }),
        deadline.signal,
      ),
    ).rejects.toThrow();
    expect(memory.stored.get(REPOSITORY_ROW)).toBe(baseline);
    expect(memory.writes()).toBe(0);
  });

  it("keeps a new pull request new when its first look's accept is retried past the window", async () => {
    const accepted: string[] = [];
    let down = true;
    let now = NOW;
    const memory = memoryStateStore(async (event) => {
      if (down) throw new Error('database unavailable');
      accepted.push(event.occurrenceKey);
    });
    const hooks = createCloudPullRequestHookObserver({
      store: memory.store,
      now: () => now,
    });
    const opened = new Date(NOW.getTime() - 60_000).toISOString();
    const fresh = look({ openedAt: opened });
    await expect(lookOnce(hooks, fresh)).rejects.toThrow(
      'database unavailable',
    );
    down = false;
    now = new Date(NOW.getTime() + 2 * 60 * 60_000);
    expect(await lookOnce(hooks, fresh)).toBe(true);
    expect(accepted).toEqual([`github:acme/widgets#42:pr:create:${HEAD}:1`]);
  });
});

describe('a look whose state write failed', () => {
  it('names the same failure again when other checks moved on before the retry', async () => {
    const fired: string[] = [];
    const memory = memoryStateStore(async (event) => {
      if (event.triggerName === 'pr:checks:fail')
        fired.push(event.occurrenceKey);
    });
    let writeDown = false;
    const attempted: string[] = [];
    const hooks = createCloudPullRequestHookObserver({
      store: {
        read: memory.store.read,
        commit: async (id, change) => {
          if (writeDown) {
            // The transaction rolls back: what it would have accepted.
            for (const event of change.events)
              if (event.triggerName === 'pr:checks:fail')
                attempted.push(event.occurrenceKey);
            throw new Error('database unavailable');
          }
          return memory.store.commit(id, change);
        },
      },
      now: () => NOW,
    });
    const at = (observed: CloudPullRequestObservation) =>
      lookOnce(hooks, observed);
    await at(
      look({ checks: checks({ build: 'pending', lint: 'pending' }, 'r1') }),
    );
    writeDown = true;
    await expect(
      at(look({ checks: checks({ build: 'failure', lint: 'pending' }, 'r1') })),
    ).rejects.toThrow('database unavailable');
    writeDown = false;
    // Lint finished before the retry; build's failure is the same run.
    await at(
      look({ checks: checks({ build: 'failure', lint: 'success' }, 'r1') }),
    );
    expect(attempted).toHaveLength(1);
    expect(fired).toEqual(attempted);
  });
});
