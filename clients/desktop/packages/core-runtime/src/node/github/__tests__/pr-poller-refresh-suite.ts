/**
 * CAN-9912 S3d migration golden: the PR poller's interactive refresh path,
 * ported from desktop main/lib/github-poller.ts, keeps desktop's read and
 * bookkeeping order: the read identity is sampled only when a repository has a
 * GitHub remote, a read without a credential or authentication scope fails
 * closed, the swept-target cache commits only after the apply step succeeds
 * and forgets a removed worktree's repositories, comment collections follow
 * comment hooks, and the refresh ledger records attempt, then success or
 * failure, with a rate limit's retryAt or the ledger's backoff as the next due
 * time. A superseded or removed worktree answers null and writes nothing more.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GitHubBrokerError } from '../broker/errors';
import {
  createPrPollerRefresh,
  sweptTargetKey,
  worktreeKey,
  type PrPollerRefresh,
  type PrPollerRefreshPorts,
  type PrReadIdentity,
  type RefreshTrackedEntry,
  type RepoRefreshRead,
  type SweptTarget,
} from '../pr-poller-refresh';
import type { PrPollerGuard } from '../pr-poller-guard';
import { createRefreshLedgerStore } from '../refresh-ledger-store';
import type { RepoPrTrackingData } from '../pr-tracking-model';
import type { HookAction } from '../../workspace/workspace-config-types';

type S = { tag: string };

const COMMAND: HookAction = { type: 'command', command: 'true' };

interface Harness {
  refresh: PrPollerRefresh<S, PrReadIdentity>;
  entry: RefreshTrackedEntry<S>;
  ledger: Array<{ target: unknown; outcome: { kind: string } }>;
  reads: Array<{ remote: unknown; branch: string; options: unknown }>;
  applied: RepoRefreshRead[][];
  emitted: unknown[];
  stopped: string[];
  setNow(n: number): void;
  setCurrent(e: RefreshTrackedEntry<S> | undefined): void;
}

function setup(
  over: Partial<PrPollerRefreshPorts<S, PrReadIdentity>> = {},
): Harness {
  let now = 1_000;
  const entry: RefreshTrackedEntry<S> = {
    createdAt: '2026-01-01T00:00:00.000Z',
    lastStatus: null,
    lastCheckedAt: 0,
    steadyDueAt: 0,
    steadyHydrationGeneration: 0,
    steadyHydrationPending: true,
  };
  let current: RefreshTrackedEntry<S> | undefined = entry;
  const ledger: Array<{ target: unknown; outcome: { kind: string } }> = [];
  const reads: Array<{ remote: unknown; branch: string; options: unknown }> =
    [];
  const applied: RepoRefreshRead[][] = [];
  const emitted: unknown[] = [];
  const stopped: string[] = [];
  const tracking: RepoPrTrackingData = {
    status: null,
    snapshot: null,
    branchName: 'feat',
    remote: { owner: 'o', repo: 'r' },
  };
  const ports: PrPollerRefreshPorts<S, PrReadIdentity> = {
    reader: {
      fetchRepoPrTrackingDataForRemote: (remote, branch, options) => {
        reads.push({ remote, branch, options });
        return Promise.resolve(tracking);
      },
    },
    ledger: {
      record: (target, outcome) => {
        ledger.push({ target, outcome });
        return Promise.resolve(
          outcome.kind === 'failure'
            ? {
                consecutiveFailures: 1,
                retryAfterAt: new Date(now + 2_000).toISOString(),
              }
            : { consecutiveFailures: 0 },
        );
      },
    },
    ensureTracked: () => current,
    trackedEntry: () => current,
    stopTracking: (p, w) => stopped.push(worktreeKey(p, w)),
    isRemovalPending: () => false,
    isReadAvailable: () => Promise.resolve(true),
    withGitRead: async (_p, _w, _u, read) => read(),
    resolveTargets: () =>
      Promise.resolve([
        {
          target: 'project',
          repoName: 'r',
          repoPath: '/repo',
          repoStorageKey: 'project',
        },
      ]),
    currentBranch: () => Promise.resolve('feat'),
    resolveRemote: () => Promise.resolve({ owner: 'o', repo: 'r' }),
    hookActions: () => Promise.resolve({ 'pr:reviews:new': [COMMAND] }),
    unavailableIdentity: () => ({
      dispatchScope: undefined,
      authenticationScope: undefined,
      credentialScope: undefined,
    }),
    readIdentity: () =>
      Promise.resolve({
        dispatchScope: { credentialScope: 'c1' },
        authenticationScope: 'a1',
        credentialScope: 'c1',
      }),
    identityCurrent: () => true,
    scriptTimeoutMinutes: () => Promise.resolve(7),
    applyEmpty: () => Promise.resolve(null),
    apply: (_p, _w, r) => {
      applied.push(r);
      return Promise.resolve({ tag: 'ok' });
    },
    steadyRefreshInterval: (s) => (s ? 60_000 : 300_000),
    equivalentStatuses: (a, b) => a?.tag === b?.tag,
    emitRateLimit: (e) => emitted.push(e),
    now: () => now,
    ...over,
  };
  const refresh = createPrPollerRefresh(ports);
  return {
    refresh,
    entry,
    ledger,
    reads,
    applied,
    emitted,
    stopped,
    setNow: (n: number): void => {
      now = n;
    },
    setCurrent: (e: RefreshTrackedEntry<S> | undefined): void => {
      current = e;
    },
  };
}

const STANDS: PrPollerGuard = () => true;

/** Resolves when released, so a test can move the world mid-await. */
function suspended<T>(value: T): {
  wait: () => Promise<T>;
  started: Promise<void>;
  release: () => void;
} {
  let release: () => void = () => undefined;
  let started: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const begun = new Promise<void>((resolve) => {
    started = resolve;
  });
  return {
    wait: async () => {
      started();
      await gate;
      return value;
    },
    started: begun,
    release,
  };
}

/** Registered from daemon-github-broker.test.ts (the CAN-4109 golden). */
export function registerPrPollerRefreshSuite(): void {
  describe('the PR poller interactive refresh path (CAN-9912 S3d)', () => {
    it('reads interactively under the sampled identity and records success', async () => {
      const t = setup();
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toEqual({
        tag: 'ok',
      });
      expect(t.reads).toHaveLength(1);
      expect(t.reads[0].options).toMatchObject({
        includeCommentCollections: true,
        priority: 'high',
        caller: 'pr-poller',
        dispatchScope: { credentialScope: 'c1' },
      });
      expect(t.applied[0][0]).toMatchObject({
        authenticationScope: 'a1',
        trackingData: { branchName: 'feat' },
      });
      expect(t.ledger.map((l) => l.outcome)).toEqual([
        { kind: 'attempt', at: 1_000 },
        { kind: 'success', at: 1_000, dataChanged: true, nextDueAt: 61_000 },
      ]);
      expect(t.ledger[0].target).toEqual({
        projectId: 'p',
        worktreeId: 'w',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      expect(t.entry).toMatchObject({
        lastCheckedAt: 1_000,
        steadyDueAt: 61_000,
        steadyHydrationGeneration: 1,
        steadyHydrationPending: false,
      });
      const swept = t.refresh.sweptTargets.get(
        sweptTargetKey(worktreeKey('p', 'w'), 'project'),
      );
      expect(swept).toMatchObject({
        authenticationScope: 'a1',
        credentialScope: 'c1',
        branchName: 'feat',
        lastFullReadAt: 1_000,
        pullRequestNumber: null,
      });
    });

    it('no comment collections without a comment hook', async () => {
      const t = setup({
        hookActions: () => Promise.resolve({ 'pr:merged': [COMMAND] }),
      });
      await t.refresh.refreshNow('p', 'w', STANDS);
      expect(t.reads[0].options).toMatchObject({
        includeCommentCollections: false,
      });
    });

    it('a hook resolution failure does not stop the read', async () => {
      const t = setup({ hookActions: async () => Promise.reject(new Error()) });
      await t.refresh.refreshNow('p', 'w', STANDS);
      expect(t.applied[0][0].hookActionsByTrigger).toBeNull();
    });

    it('skips identity and reader when no remote', async () => {
      let sampled = 0;
      const t = setup({
        resolveRemote: () => Promise.resolve(null),
        readIdentity: () => {
          sampled += 1;
          return Promise.reject(new Error('no'));
        },
      });
      await t.refresh.refreshNow('p', 'w', STANDS);
      expect(sampled).toBe(0);
      expect(t.reads).toHaveLength(0);
      expect(t.applied[0][0].trackingData).toEqual({
        status: null,
        snapshot: null,
        branchName: 'feat',
        remote: null,
      });
    });

    it('no branch: no read, null tracking data', async () => {
      const t = setup({
        currentBranch: async () => Promise.reject(new Error()),
      });
      await t.refresh.refreshNow('p', 'w', STANDS);
      expect(t.reads).toHaveLength(0);
      expect(t.applied[0][0]).toMatchObject({
        branchName: '',
        trackingData: null,
        remote: null,
      });
    });

    it('throws without a credential and does not commit the swept cache', async () => {
      const t = setup({
        readIdentity: () =>
          Promise.resolve({
            dispatchScope: undefined,
            authenticationScope: undefined,
            credentialScope: undefined,
          }),
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).rejects.toThrow(
        'GitHub credential unavailable.',
      );
      expect(t.ledger.map((l) => l.outcome.kind)).toEqual([
        'attempt',
        'failure',
      ]);
      expect(t.entry.steadyDueAt).toBe(3_000);
      expect(
        t.refresh.sweptTargets.get(
          sweptTargetKey(worktreeKey('p', 'w'), 'project'),
        ),
      ).toBeUndefined();
    });

    it('fails closed when the read identity has no authentication scope', async () => {
      const t = setup({
        readIdentity: () =>
          Promise.resolve({
            dispatchScope: { githubCliScope: 'gh' },
            authenticationScope: undefined,
            credentialScope: undefined,
          }),
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).rejects.toThrow(
        'GitHub credential unavailable.',
      );
      expect(t.reads).toHaveLength(0);
      expect(t.applied).toHaveLength(0);
    });

    it('forgets every repository of a removed worktree only', async () => {
      const t = setup({
        resolveTargets: () =>
          Promise.resolve(
            ['a', 'b'].map((key) => ({
              target: 'workspace-repo' as const,
              repoName: key,
              repoPath: `/repo/${key}`,
              repoStorageKey: key,
            })),
          ),
      });
      await t.refresh.refreshNow('p', 'w', STANDS);
      await t.refresh.refreshNow('p', 'w2', STANDS);
      expect(t.refresh.sweptTargets.size).toBe(4);
      t.refresh.forgetSweptTargets(worktreeKey('p', 'w'));
      expect(Array.from(t.refresh.sweptTargets.keys())).toEqual([
        sweptTargetKey(worktreeKey('p', 'w2'), 'a'),
        sweptTargetKey(worktreeKey('p', 'w2'), 'b'),
      ]);
    });

    it('apply failure leaves the swept cache uncommitted', async () => {
      const t = setup({ apply: async () => Promise.reject(new Error('x')) });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).rejects.toThrow('x');
      expect(
        t.refresh.sweptTargets.get(
          sweptTargetKey(worktreeKey('p', 'w'), 'project'),
        ),
      ).toBeUndefined();
    });

    it('a rate limit backs off to retryAt', async () => {
      const t = setup({
        reader: {
          fetchRepoPrTrackingDataForRemote: () => {
            return Promise.reject(
              new GitHubBrokerError('rate_limited', 'slow', {
                retryAt: 99_000,
              }),
            );
          },
        },
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).rejects.toThrow();
      expect(t.entry.steadyDueAt).toBe(99_000);
    });

    it('falls back to the steady interval with no ledger entry', async () => {
      const t = setup({
        ledger: { record: async () => Promise.reject(new Error('disk')) },
        apply: async () => Promise.reject(new Error('x')),
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).rejects.toThrow('x');
      expect(t.entry.steadyDueAt).toBe(301_000);
    });

    it('superseded entry answers null on success and failure', async () => {
      const t = setup();
      const other = { ...t.entry };
      await expect(
        t.refresh.recordedRefresh(
          'p',
          'w',
          () => {
            t.setCurrent(other);
            return Promise.resolve({ tag: 'x' });
          },
          STANDS,
        ),
      ).resolves.toBeNull();
      t.setCurrent(t.entry);
      await expect(
        t.refresh.recordedRefresh(
          'p',
          'w',
          () => {
            t.setCurrent(other);
            return Promise.reject(new Error('boom'));
          },
          STANDS,
        ),
      ).resolves.toBeNull();
      // Each superseded refresh records its attempt and nothing after it.
      expect(t.ledger.map((l) => l.outcome.kind)).toEqual([
        'attempt',
        'attempt',
      ]);
      expect(t.entry.steadyHydrationGeneration).toBe(0);
    });

    it('unreadable worktree skips; removal pending stops tracking', async () => {
      const t = setup({
        isReadAvailable: () => Promise.resolve(false),
        isRemovalPending: () => true,
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toBeNull();
      expect(t.ledger).toHaveLength(0);
      expect(t.stopped).toEqual(['p/w']);
    });

    it('untracked worktree answers null', async () => {
      const t = setup({ ensureTracked: () => undefined });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toBeNull();
      expect(t.ledger).toHaveLength(0);
    });

    it('no targets applies the empty refresh', async () => {
      let empty = 0;
      const t = setup({
        resolveTargets: () => Promise.resolve([]),
        applyEmpty: () => {
          empty += 1;
          return Promise.resolve(null);
        },
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toBeNull();
      expect(empty).toBe(1);
      expect(t.ledger.map((l) => l.outcome)).toContainEqual({
        kind: 'success',
        at: 1_000,
        dataChanged: false,
        nextDueAt: 301_000,
      });
    });

    it('git read refusal yields no reads', async () => {
      const t = setup({ withGitRead: (_p, _w, u) => Promise.resolve(u) });
      await t.refresh.refreshNow('p', 'w', STANDS);
      expect(t.applied[0]).toEqual([]);
    });

    it('comment fetch skip notices are throttled to one a minute', () => {
      const t = setup();
      const n = {
        kind: 'primary' as const,
        retryAt: 'x',
        retryAfterSeconds: 1,
      };
      t.refresh.notifyCommentFetchSkipped('m', undefined);
      t.setNow(100_000);
      t.refresh.notifyCommentFetchSkipped('m', n);
      t.setNow(159_999);
      t.refresh.notifyCommentFetchSkipped('m', n);
      t.setNow(160_000);
      t.refresh.notifyCommentFetchSkipped('m2', n);
      expect(t.emitted).toEqual([
        { message: 'm', ...n },
        { message: 'm2', ...n },
      ]);
    });

    it('rememberRead keeps lastFullReadAt for the same pull request', () => {
      const t = setup();
      const read = {
        dispatchScope: undefined,
        authenticationScope: 'a',
        credentialScope: 'c',
        remote: { owner: 'o', repo: 'r' },
        target: {
          target: 'project' as const,
          repoName: 'r',
          repoPath: '/r',
          repoStorageKey: 'k',
        },
        branchName: 'b',
        hookActionsByTrigger: null,
        includeCommentCollections: false,
      };
      const data: RepoPrTrackingData = {
        status: null,
        snapshot: null,
        branchName: 'b',
        remote: null,
      };
      const pr = {
        number: 5,
        checksInFlight: true,
        fingerprint: { status: 's', remarks: 'r' },
      };
      const staged = new Map<string, SweptTarget>();
      t.refresh.rememberRead(
        'k1',
        read,
        data,
        { pullRequest: pr, fullRead: true, now: 10 },
        staged,
      );
      t.refresh.commitSweptTargets(staged);
      const staged2 = new Map<string, SweptTarget>();
      t.refresh.rememberRead(
        'k1',
        read,
        data,
        { pullRequest: pr, fullRead: false, now: 20 },
        staged2,
      );
      expect(staged2.get(sweptTargetKey('k1', 'k'))).toMatchObject({
        lastFullReadAt: 10,
        pullRequestNumber: 5,
        checksInFlight: true,
        fingerprint: { status: 's', remarks: 'r' },
      });
      const staged3 = new Map<string, SweptTarget>();
      t.refresh.rememberRead(
        'k1',
        { ...read, credentialScope: 'other' },
        data,
        { pullRequest: pr, fullRead: false, now: 30 },
        staged3,
      );
      expect(staged3.get(sweptTargetKey('k1', 'k'))?.lastFullReadAt).toBe(30);
    });

    /*
     * The one guard (CAN-9912 revive, finding G): the recorder and the read
     * path recheck it after every await, so a fall while one is suspended
     * opens no ledger attempt, starts no GitHub read and publishes nothing.
     */
    it('G: opens no ledger attempt once the guard falls during the availability check', async () => {
      let stands = true;
      const check = suspended(true);
      const t = setup({ isReadAvailable: check.wait });
      const refreshing = t.refresh.refreshNow('p', 'w', () => stands);
      await check.started;
      stands = false;
      check.release();
      await expect(refreshing).resolves.toBeNull();
      expect(t.ledger).toEqual([]);
      expect(t.reads).toEqual([]);
      expect(t.applied).toEqual([]);
    });

    it('G: reads nothing once the guard falls while the attempt is recorded', async () => {
      let stands = true;
      const attempt = suspended({ consecutiveFailures: 0 });
      const outcomes: string[] = [];
      const t = setup({
        ledger: {
          record: async (_target, outcome) => {
            outcomes.push(outcome.kind);
            return attempt.wait();
          },
        },
      });
      const refreshing = t.refresh.refreshNow('p', 'w', () => stands);
      await attempt.started;
      stands = false;
      attempt.release();
      await expect(refreshing).resolves.toBeNull();
      expect(outcomes).toEqual(['attempt']);
      expect(t.reads).toEqual([]);
      expect(t.applied).toEqual([]);
    });

    it.each([
      ['the identity read', 'readIdentity'],
      ['the target lookup', 'resolveTargets'],
      ['the script timeout read', 'scriptTimeoutMinutes'],
    ] as const)(
      'G: starts no GitHub read and applies nothing once the guard falls during %s',
      async (_name, port) => {
        let stands = true;
        const answers = {
          readIdentity: {
            dispatchScope: { credentialScope: 'c1' },
            authenticationScope: 'a1',
            credentialScope: 'c1',
          },
          resolveTargets: [
            {
              target: 'project' as const,
              repoName: 'r',
              repoPath: '/repo',
              repoStorageKey: 'project',
            },
          ],
          scriptTimeoutMinutes: 7,
        };
        const step = suspended<unknown>(answers[port]);
        const empty: unknown[] = [];
        const t = setup({
          [port]: step.wait,
          applyEmpty: () => {
            empty.push(true);
            return Promise.resolve(null);
          },
        });
        const refreshing = t.refresh.refreshNow('p', 'w', () => stands);
        await step.started;
        stands = false;
        step.release();
        await expect(refreshing).resolves.toBeNull();
        expect(t.reads).toEqual([]);
        expect(t.applied).toEqual([]);
        expect(empty).toEqual([]);
        // Superseded: no outcome is recorded for the old observation.
        expect(t.ledger.map((entry) => entry.outcome.kind)).toEqual([
          'attempt',
        ]);
      },
    );

    it('G: starts no read once the read identity is no longer current', async () => {
      let current = true;
      const identity = suspended({
        dispatchScope: { credentialScope: 'c1' },
        authenticationScope: 'a1',
        credentialScope: 'c1',
      });
      const t = setup({
        readIdentity: identity.wait,
        identityCurrent: () => current,
      });
      const refreshing = t.refresh.refreshNow('p', 'w', STANDS);
      await identity.started;
      current = false;
      identity.release();
      // Not a failure of the current account: nothing recorded, no backoff.
      await expect(refreshing).resolves.toBeNull();
      expect(t.reads).toEqual([]);
      expect(t.applied).toEqual([]);
      expect(t.ledger.map((entry) => entry.outcome.kind)).toEqual(['attempt']);
    });

    it('passes the worktree guard to the apply and keeps no swept read once it falls', async () => {
      let stands = true;
      const guards: PrPollerGuard[] = [];
      const t = setup({
        apply: (_p, _w, _r, _timeout, guard) => {
          guards.push(guard);
          stands = false;
          return Promise.resolve({ tag: 'ok' });
        },
      });
      await t.refresh.refreshNow('p', 'w', () => stands);
      expect(guards).toHaveLength(1);
      expect(guards[0]?.()).toBe(false);
      expect(t.refresh.sweptTargets.size).toBe(0);
    });
    it('G: starts no read once the guard falls while the repositories are prepared', async () => {
      let stands = true;
      const remote = suspended({ owner: 'o', repo: 'r' });
      const t = setup({ resolveRemote: remote.wait });
      const refreshing = t.refresh.refreshNow('p', 'w', () => stands);
      await remote.started;
      stands = false;
      remote.release();
      await expect(refreshing).resolves.toBeNull();
      expect(t.reads).toEqual([]);
      expect(t.applied).toEqual([]);
    });

    it('G: starts no second repository read once the guard falls during the first', async () => {
      let stands = true;
      const first = suspended<RepoPrTrackingData>({
        status: null,
        snapshot: null,
        branchName: 'feat',
        remote: { owner: 'o', repo: 'a' },
      });
      const fetched: string[] = [];
      const t = setup({
        resolveTargets: () =>
          Promise.resolve(
            ['a', 'b'].map((repo) => ({
              target: 'workspace-repo' as const,
              repoId: repo,
              repoName: repo,
              repoPath: `/ws/${repo}`,
              repoStorageKey: repo,
            })),
          ),
        reader: {
          fetchRepoPrTrackingDataForRemote: (remote) => {
            fetched.push(remote.repo);
            return first.wait();
          },
        },
        resolveRemote: (path) =>
          Promise.resolve({ owner: 'o', repo: path.slice(4) }),
      });
      const refreshing = t.refresh.refreshNow('p', 'w', () => stands);
      await first.started;
      stands = false;
      first.release();
      await expect(refreshing).resolves.toBeNull();
      expect(fetched).toEqual(['a']);
      expect(t.applied).toEqual([]);
    });

    it.each(['success', 'failure'] as const)(
      'G: leaves the cadence alone once the guard falls while the %s is recorded',
      async (outcome) => {
        let stands = true;
        const record = suspended({ consecutiveFailures: 0 });
        const t = setup({
          ...(outcome === 'failure' && {
            apply: (): Promise<S | null> => Promise.reject(new Error('x')),
          }),
          ledger: {
            record: async (_target, written) => {
              if (written.kind === 'attempt') return { consecutiveFailures: 0 };
              return record.wait();
            },
          },
        });
        const refreshing = t.refresh.refreshNow('p', 'w', () => stands);
        await record.started;
        stands = false;
        record.release();
        await expect(refreshing).resolves.toBeNull();
        expect(t.entry).toMatchObject({
          lastCheckedAt: 0,
          steadyDueAt: 0,
          steadyHydrationGeneration: 0,
          steadyHydrationPending: true,
        });
      },
    );

    it('answers no status read under an account that switched while the success was recorded', async () => {
      let current = true;
      const t = setup({
        identityCurrent: () => current,
        ledger: {
          record: (_target, written) => {
            if (written.kind === 'success') current = false;
            return Promise.resolve({ consecutiveFailures: 0 });
          },
        },
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toBeNull();
      // Hydration still finishes, but the new account is due immediately.
      expect(t.entry.lastCheckedAt).toBe(0);
      expect(t.entry.steadyDueAt).toBe(0);
      expect(t.entry.steadyHydrationPending).toBe(false);
    });
    it('sends no comment-budget notice for a read that no longer stands', async () => {
      let current = true;
      const t = setup({
        identityCurrent: () => current,
        reader: {
          fetchRepoPrTrackingDataForRemote: (remote, branch, options) => {
            current = false;
            options?.onCommentFetchSkipped?.('skipped acme/app#7', {
              kind: 'primary',
              retryAt: 1,
            } as never);
            return Promise.resolve({
              status: null,
              snapshot: null,
              branchName: branch,
              remote,
            });
          },
        },
      });
      await t.refresh.refreshNow('p', 'w', STANDS).catch(() => undefined);
      expect(t.emitted).toEqual([]);
    });
    it('records no failure and moves no cadence for a read that failed because its account switched', async () => {
      let current = true;
      const t = setup({
        identityCurrent: () => current,
        reader: {
          fetchRepoPrTrackingDataForRemote: () => {
            // The switch aborts the read in flight.
            current = false;
            return Promise.reject(new Error('aborted'));
          },
        },
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toBeNull();
      expect(t.ledger.map((entry) => entry.outcome.kind)).toEqual(['attempt']);
      expect(t.entry.steadyHydrationPending).toBe(true);
    });

    it('builds each read guard once: an identity that fell during the read and came back records and answers nothing', async () => {
      let current = true;
      const t = setup({
        identityCurrent: () => current,
        reader: {
          fetchRepoPrTrackingDataForRemote: (remote, branch, options) => {
            // The account switches while GitHub answers (a request check
            // sees it), then switches back before the apply.
            current = false;
            expect(options?.requestStands?.()).toBe(false);
            current = true;
            return Promise.resolve({
              status: null,
              snapshot: null,
              branchName: branch,
              remote,
            });
          },
        },
      });
      await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toBeNull();
      // The apply got the same fallen guard, not a fresh one.
      expect(t.applied).toHaveLength(1);
      expect(t.applied[0]?.[0]?.stands?.()).toBe(false);
      expect(t.ledger.map((entry) => entry.outcome.kind)).toEqual(['attempt']);
      expect(t.refresh.sweptTargets.size).toBe(0);
    });

    it('hands the caller the reads guard to recheck where it answers', async () => {
      let current = true;
      const t = setup({ identityCurrent: () => current });
      const { status, stands } = await t.refresh.refreshNowReading(
        'p',
        'w',
        STANDS,
      );
      expect(status).toEqual({ tag: 'ok' });
      expect(stands()).toBe(true);
      current = false;
      expect(stands()).toBe(false);
    });

    it('writes no success to the real ledger once the account switches while it is queued, so no later tracked.sync can hydrate it', async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'pr-ledger-')));
      try {
        const store = createRefreshLedgerStore({
          dataRoot: root,
          platform: process.platform,
        });
        let current = true;
        let switchOnSuccess = true;
        const t = setup({
          identityCurrent: () => current,
          ledger: {
            record: (target, outcome, options) => {
              const writing = store.record(target, outcome, options);
              // The switch lands while the success waits its turn.
              if (outcome.kind === 'success' && switchOnSuccess) {
                switchOnSuccess = false;
                current = false;
              }
              return writing;
            },
          },
        });
        await expect(
          t.refresh.refreshNow('p', 'w', STANDS),
        ).resolves.toBeNull();
        // What the scheduler's hydration reads on the next tracked.sync.
        const durable = await store.read({
          projectId: 'p',
          worktreeId: 'w',
          createdAt: '2026-01-01T00:00:00.000Z',
        });
        expect(durable?.lastAttemptAt).toBeDefined();
        expect(durable?.lastSuccessAt).toBeUndefined();
        expect(durable?.nextDueAt).toBeUndefined();
        expect(t.entry.steadyDueAt).toBe(0);

        // The same account's success still lands and advances cadence.
        current = true;
        t.setNow(5_000);
        await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toEqual({
          tag: 'ok',
        });
        const after = await createRefreshLedgerStore({
          dataRoot: root,
          platform: process.platform,
        }).read({ projectId: 'p', worktreeId: 'w' });
        expect(after?.nextDueAt).toBe(new Date(65_000).toISOString());
        expect(t.entry.steadyDueAt).toBe(65_000);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('discards an outcome whose account switched while its admitted rename was in flight, so no later tracked.sync can hydrate it', async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'pr-ledger-')));
      try {
        const { rename } = await import('node:fs/promises');
        let current = true;
        let switchDuringRename = false;
        let armOnSuccess = true;
        const store = createRefreshLedgerStore({
          dataRoot: root,
          platform: process.platform,
          // The guard passed and the rename was submitted; the switch
          // lands before it settles.
          rename: async (from, to) => {
            await rename(from, to);
            if (switchDuringRename) {
              switchDuringRename = false;
              current = false;
            }
          },
        });
        const t = setup({
          identityCurrent: () => current,
          ledger: {
            record: (target, outcome, options) => {
              if (outcome.kind === 'success' && armOnSuccess) {
                armOnSuccess = false;
                switchDuringRename = true;
              }
              return store.record(target, outcome, options);
            },
          },
        });
        await expect(
          t.refresh.refreshNow('p', 'w', STANDS),
        ).resolves.toBeNull();
        const target = {
          projectId: 'p',
          worktreeId: 'w',
          createdAt: '2026-01-01T00:00:00.000Z',
        };
        // Neither this process's hydration nor a restarted daemon's sees it.
        for (const reader of [
          store,
          createRefreshLedgerStore({
            dataRoot: root,
            platform: process.platform,
          }),
        ]) {
          const durable = await reader.read(target);
          expect(durable?.lastAttemptAt).toBeDefined();
          expect(durable?.lastSuccessAt).toBeUndefined();
          expect(durable?.nextDueAt).toBeUndefined();
        }
        expect(t.entry.steadyDueAt).toBe(0);

        // A failure admitted the same way leaves no backoff behind.
        current = true;
        switchDuringRename = true;
        await store.record(
          target,
          { kind: 'failure', at: 7_000 },
          { stands: () => current },
        );
        expect(current).toBe(false);
        for (const reader of [
          store,
          createRefreshLedgerStore({
            dataRoot: root,
            platform: process.platform,
          }),
        ]) {
          const durable = await reader.read(target);
          expect(durable?.retryAfterAt).toBeUndefined();
          expect(durable?.consecutiveFailures).toBe(0);
        }

        // The same account's success still lands and advances cadence.
        current = true;
        t.setNow(5_000);
        await expect(t.refresh.refreshNow('p', 'w', STANDS)).resolves.toEqual({
          tag: 'ok',
        });
        const after = await createRefreshLedgerStore({
          dataRoot: root,
          platform: process.platform,
        }).read({ projectId: 'p', worktreeId: 'w' });
        expect(after?.nextDueAt).toBe(new Date(65_000).toISOString());
        expect(t.entry.steadyDueAt).toBe(65_000);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
