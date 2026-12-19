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

/** Registered from daemon-github-broker.test.ts (the CAN-4109 golden). */
export function registerPrPollerRefreshSuite(): void {
  describe('the PR poller interactive refresh path (CAN-9912 S3d)', () => {
    it('reads interactively under the sampled identity and records success', async () => {
      const t = setup();
      await expect(t.refresh.refreshNow('p', 'w')).resolves.toEqual({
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
      await t.refresh.refreshNow('p', 'w');
      expect(t.reads[0].options).toMatchObject({
        includeCommentCollections: false,
      });
    });

    it('a hook resolution failure does not stop the read', async () => {
      const t = setup({ hookActions: async () => Promise.reject(new Error()) });
      await t.refresh.refreshNow('p', 'w');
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
      await t.refresh.refreshNow('p', 'w');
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
      await t.refresh.refreshNow('p', 'w');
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
      await expect(t.refresh.refreshNow('p', 'w')).rejects.toThrow(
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
      await expect(t.refresh.refreshNow('p', 'w')).rejects.toThrow(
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
      await t.refresh.refreshNow('p', 'w');
      await t.refresh.refreshNow('p', 'w2');
      expect(t.refresh.sweptTargets.size).toBe(4);
      t.refresh.forgetSweptTargets(worktreeKey('p', 'w'));
      expect(Array.from(t.refresh.sweptTargets.keys())).toEqual([
        sweptTargetKey(worktreeKey('p', 'w2'), 'a'),
        sweptTargetKey(worktreeKey('p', 'w2'), 'b'),
      ]);
    });

    it('apply failure leaves the swept cache uncommitted', async () => {
      const t = setup({ apply: async () => Promise.reject(new Error('x')) });
      await expect(t.refresh.refreshNow('p', 'w')).rejects.toThrow('x');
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
      await expect(t.refresh.refreshNow('p', 'w')).rejects.toThrow();
      expect(t.entry.steadyDueAt).toBe(99_000);
    });

    it('falls back to the steady interval with no ledger entry', async () => {
      const t = setup({
        ledger: { record: async () => Promise.reject(new Error('disk')) },
        apply: async () => Promise.reject(new Error('x')),
      });
      await expect(t.refresh.refreshNow('p', 'w')).rejects.toThrow('x');
      expect(t.entry.steadyDueAt).toBe(301_000);
    });

    it('superseded entry answers null on success and failure', async () => {
      const t = setup();
      const other = { ...t.entry };
      await expect(
        t.refresh.recordedRefresh('p', 'w', () => {
          t.setCurrent(other);
          return Promise.resolve({ tag: 'x' });
        }),
      ).resolves.toBeNull();
      t.setCurrent(t.entry);
      await expect(
        t.refresh.recordedRefresh('p', 'w', () => {
          t.setCurrent(other);
          return Promise.reject(new Error('boom'));
        }),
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
      await expect(t.refresh.refreshNow('p', 'w')).resolves.toBeNull();
      expect(t.ledger).toHaveLength(0);
      expect(t.stopped).toEqual(['p/w']);
    });

    it('untracked worktree answers null', async () => {
      const t = setup({ ensureTracked: () => undefined });
      await expect(t.refresh.refreshNow('p', 'w')).resolves.toBeNull();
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
      await expect(t.refresh.refreshNow('p', 'w')).resolves.toBeNull();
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
      await t.refresh.refreshNow('p', 'w');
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
  });
}
