// CAN-9912 L6 ghpoller S3e: the daemon's copy of the PR poller's batch sweep
// (sweep fetch, per-PR read, 3-phase run), ported from Electron main's
// github-pr-sweep.ts and github-poller.ts. Run by daemon-github-broker.test.ts (the jest golden
// budget is full).
import { GitHubBrokerError } from '../broker/errors';
import {
  createDaemonGitHubBroker,
  type DaemonGitHubBroker,
  type GitHubReadDocuments,
} from '../daemon-github-broker';
import {
  createPrPollerSweepRead,
  fetchPullRequestSweep,
  isGitHubRateLimitError,
  withCapturedAt,
  type PrPollerSweepReadPorts,
  type PullRequestSweptEvent,
  type SweepRepoRead,
} from '../pr-poller-sweep-read';
import { prPollerGuardFor } from '../pr-poller-guard';
import type { SweepReadMark, SweptTarget } from '../pr-poller-refresh';
import {
  createPrPollerSweep,
  remoteKey,
  type PrPollerSweepPorts,
  type SweepReadIdentity,
  type SweepRefreshRead,
  type SweepRunRecorder,
  type SweepTrackedEntry,
} from '../pr-poller-sweep';
import {
  OPEN_PR_GRAPHQL_STATE_QUERY,
  PULL_REQUEST_FULL_READ_INTERVAL_MS,
  type SweptPullRequest,
} from '../pr-sweep';
import type { PrStatusData, RepoPrTrackingData } from '../pr-tracking-model';
import type { PrTrackingReadOptions } from '../pr-tracking-snapshot';
import { isRecord } from '../../type-guards';

const REMOTE = { owner: 'acme', repo: 'app' };
const NOW = Date.parse('2026-12-17T12:00:00Z');

type Node = Record<string, unknown>;

function sweepNode(number: number, overrides: Node = {}): Node {
  return {
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    title: 'Fix it',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    mergedAt: null,
    headRefOid: 'abc123',
    baseRefName: 'develop',
    headRepositoryOwner: { login: 'acme' },
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    isInMergeQueue: false,
    mergeQueueEntry: null,
    comments: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 0, nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    queueEvents: { filteredCount: 0 },
    commits: { nodes: [] },
    ...overrides,
  };
}

function json(body: unknown, status = 200, headers: Node = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function swept(overrides: Partial<SweptPullRequest> = {}): SweptPullRequest {
  return {
    number: 7,
    url: 'https://github.com/acme/app/pull/7',
    title: 'Fix it',
    state: 'open',
    isDraft: false,
    headSha: 'abc123',
    baseRefName: 'develop',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    mergedAt: null,
    checksInFlight: false,
    fingerprint: { status: 's1', remarks: 'r1' },
    ...overrides,
  };
}

function status(overrides: Partial<PrStatusData> = {}): PrStatusData {
  return {
    state: 'open',
    checkStatus: 'success',
    checkDetails: [],
    unresolvedReviewThreadCount: 2,
    ...overrides,
  } as PrStatusData;
}

function tracking(
  overrides: Partial<RepoPrTrackingData> = {},
): RepoPrTrackingData {
  return {
    status: status(),
    snapshot: {
      capturedAt: '2026-12-17T11:00:00.000Z',
      mergeQueue: undefined,
    } as unknown as RepoPrTrackingData['snapshot'],
    branchName: 'feat/a',
    remote: REMOTE,
    ...overrides,
  };
}

function read(overrides: Partial<SweepRepoRead> = {}): SweepRepoRead {
  return {
    dispatchScope: { credentialScope: 'pat-scope' },
    authenticationScope: 'pat:1',
    credentialScope: 'pat-scope',
    remote: REMOTE,
    target: { repoStorageKey: 'repo-1' },
    branchName: 'feat/a',
    includeCommentCollections: false,
    ...overrides,
  };
}

function target(overrides: Partial<SweptTarget> = {}): SweptTarget {
  return {
    authenticationScope: 'pat:1',
    credentialScope: 'pat-scope',
    branchName: 'feat/a',
    trackingData: tracking(),
    pullRequestNumber: 7,
    fingerprint: { status: 's1', remarks: 'r1' },
    checksInFlight: false,
    lastFullReadAt: NOW - 60_000,
    includesComments: false,
    ...overrides,
  };
}

interface Harness {
  ports: PrPollerSweepReadPorts<SweepRepoRead>;
  remembered: {
    key: string;
    trackingData: RepoPrTrackingData;
    mark: SweepReadMark;
  }[];
  emitted: PullRequestSweptEvent[];
  paused: { retryAt?: number }[];
  lookups: [string, string][];
  forRemote: jest.Mock;
  tracked: jest.Mock;
  verify: jest.Mock;
  stored: SweptTarget | undefined;
  identityCurrent: boolean;
}

function harness(): Harness {
  const h: Harness = {
    remembered: [],
    emitted: [],
    paused: [],
    lookups: [],
    stored: undefined,
    identityCurrent: true,
    forRemote: jest.fn(
      (): Promise<RepoPrTrackingData> =>
        Promise.resolve(tracking({ status: status({ checkStatus: 'none' }) })),
    ),
    tracked: jest.fn(() =>
      Promise.resolve({
        trackingData: tracking({ status: status({ title: 'fresh' }) }),
        complete: true,
      }),
    ),
    verify: jest.fn(() => Promise.resolve()),
    ports: undefined as unknown as PrPollerSweepReadPorts<SweepRepoRead>,
  };
  h.ports = {
    reader: {
      fetchRepoPrTrackingDataForRemote: h.forRemote,
      fetchTrackedPullRequestData: h.tracked,
    },
    sweptTarget: (key, repoStorageKey): SweptTarget | undefined => {
      h.lookups.push([key, repoStorageKey]);
      return h.stored;
    },
    rememberRead: (key, _read, trackingData, mark, staged): void => {
      h.remembered.push({ key, trackingData, mark });
      staged.set(key, target({ trackingData }));
    },
    notifyCommentFetchSkipped: (): void => undefined,
    verifyIdentity: h.verify,
    isIdentityCurrent: (): boolean => h.identityCurrent,
    emitSwept: (event): void => {
      h.emitted.push(event);
    },
    pauseSweep: (error): void => {
      h.paused.push(error);
    },
    now: (): number => NOW,
  };
  return h;
}

const STANDS = (): boolean => true;

export function registerPrPollerSweepSuite(): void {
  describe('fetchPullRequestSweep over the daemon broker (CAN-9912 S3e-1)', () => {
    let calls: {
      operation: string;
      credentialScope?: string;
      branches: string[];
    }[];
    let respond: (branches: string[]) => Response;
    let broker: DaemonGitHubBroker;
    // Runs where the host transport delivers the credential, before it sends.
    let atDelivery: () => void;

    beforeEach(() => {
      calls = [];
      atDelivery = (): void => undefined;
      broker = createDaemonGitHubBroker({
        documents: {
          'core.pullRequest.poller.poll': [OPEN_PR_GRAPHQL_STATE_QUERY],
        } as unknown as GitHubReadDocuments,
        log: () => undefined,
        transport: (r) => {
          // As the daemon's transport: the caller's check, made after the
          // credential wait, sends nothing once it falls.
          atDelivery();
          if (r.stands && !r.stands())
            return Promise.reject(
              new GitHubBrokerError('cancelled', 'no longer stands'),
            );
          const body: unknown = r.body ? JSON.parse(r.body) : undefined;
          const variables =
            isRecord(body) && isRecord(body.variables) ? body.variables : {};
          const branches = Object.keys(variables)
            .filter((name) => /^b\d+_head$/.test(name))
            .map((name) => String(variables[name]));
          calls.push({
            operation: r.audience.operation,
            ...(r.credentialScope
              ? { credentialScope: r.credentialScope }
              : {}),
            branches,
          });
          return Promise.resolve(respond(branches));
        },
      });
    });
    afterEach(() => broker.shutdown());

    const repository = (branches: string[], found: string[]): Node =>
      Object.fromEntries(
        branches.flatMap((branch, i) => {
          const nodes = found.includes(branch) ? [sweepNode(i + 1)] : [];
          return [
            [`b${i}`, { nodes }],
            [`b${i}_latest`, { nodes }],
          ];
        }),
      );

    it('resolves each branch in one poller dispatch per chunk under the sampled credential', async () => {
      respond = (branches): Response =>
        json({ data: { repository: repository(branches, ['feat/a']) } });
      const lookups = await fetchPullRequestSweep(
        broker,
        REMOTE,
        ['feat/a', 'feat/b'],
        { dispatchScope: { credentialScope: 'pat-scope' } },
      );
      expect(lookups.get('feat/a')).toMatchObject({
        kind: 'found',
        pullRequest: { number: 1, state: 'open' },
      });
      expect(lookups.get('feat/b')).toEqual({ kind: 'none' });
      expect(calls).toEqual([
        {
          operation: 'core.pullRequest.poller.poll',
          credentialScope: 'pat-scope',
          branches: ['feat/a', 'feat/b'],
        },
      ]);
    });

    it('sends no branch whose worktrees no longer stand, and no chunk once none stands', async () => {
      const branches = Array.from({ length: 27 }, (_, i) => `feat/${i}`);
      respond = (chunk): Response =>
        json({ data: { repository: repository(chunk, chunk) } });
      let stopped = false;
      const lookups = await fetchPullRequestSweep(broker, REMOTE, branches, {
        dispatchScope: { credentialScope: 'pat-scope' },
        branchStands: (branch) => {
          if (calls.length === 1) stopped = true;
          return !stopped && branch !== 'feat/3';
        },
      });
      // The first chunk leaves out the stale branch; the stop after it
      // sends nothing more.
      expect(calls).toHaveLength(1);
      expect(calls[0]?.branches).not.toContain('feat/3');
      expect(calls[0]?.branches).toHaveLength(25);
      expect(lookups.has('feat/3')).toBe(false);
      expect(lookups.has('feat/25')).toBe(true);
      expect(lookups.has('feat/26')).toBe(false);
    });

    it('rechecks a chunk where the broker makes its request, and asks again for the branches that still stand', async () => {
      respond = (chunk): Response =>
        json({ data: { repository: repository(chunk, chunk) } });
      let asked = 0;
      const lookups = await fetchPullRequestSweep(
        broker,
        REMOTE,
        ['feat/a', 'feat/b'],
        {
          dispatchScope: { credentialScope: 'pat-scope' },
          // feat/b stands when the chunk is built, then its worktree goes
          // while the request waits in the broker.
          branchStands: (branch) => branch !== 'feat/b' || (asked += 1) < 2,
        },
      );
      expect(calls.map((call) => call.branches)).toEqual([['feat/a']]);
      expect(lookups.has('feat/a')).toBe(true);
      expect(lookups.has('feat/b')).toBe(false);
    });

    it('hands the chunk check to the transport: a branch whose last worktree goes during the credential wait is never sent, and the chunk is asked again without it (CAN-9912)', async () => {
      respond = (chunk): Response =>
        json({ data: { repository: repository(chunk, chunk) } });
      let removed = false;
      // No change notification: feat/b's worktree is removed while the
      // credential is minted, after every check before the broker.
      atDelivery = (): void => {
        removed = true;
      };
      const lookups = await fetchPullRequestSweep(
        broker,
        REMOTE,
        ['feat/a', 'feat/b'],
        {
          dispatchScope: { credentialScope: 'pat-scope' },
          branchStands: (branch) => branch !== 'feat/b' || !removed,
        },
      );
      expect(calls.map((call) => call.branches)).toEqual([['feat/a']]);
      expect(lookups.get('feat/a')?.kind).toBe('found');
      expect(lookups.has('feat/b')).toBe(false);
    });

    it('leaves only a failed chunk unresolved and keeps the other chunks', async () => {
      const branches = Array.from({ length: 26 }, (_, i) => `feat/${i}`);
      respond = (chunk): Response =>
        chunk.length === 1
          ? json({ message: 'Not Found' }, 404)
          : json({ data: { repository: repository(chunk, chunk) } });
      const lookups = await fetchPullRequestSweep(broker, REMOTE, branches, {
        dispatchScope: { credentialScope: 'pat-scope' },
      });
      expect(calls.map((c) => c.branches.length)).toEqual([25, 1]);
      expect(lookups.get('feat/0')?.kind).toBe('found');
      expect(lookups.get('feat/24')?.kind).toBe('found');
      expect(lookups.get('feat/25')).toEqual({ kind: 'unresolved' });
    });

    it('reads a malformed sweep or a non-200 answer as unresolved', async () => {
      respond = (): Response => json({ data: {} });
      expect(
        await fetchPullRequestSweep(broker, REMOTE, ['feat/a'], {
          dispatchScope: { credentialScope: 'pat-scope' },
        }),
      ).toEqual(new Map([['feat/a', { kind: 'unresolved' }]]));
      respond = (): Response => json({ message: 'Not Found' }, 404);
      expect(
        await fetchPullRequestSweep(broker, REMOTE, ['feat/a'], {
          dispatchScope: { credentialScope: 'pat-scope' },
        }),
      ).toEqual(new Map([['feat/a', { kind: 'unresolved' }]]));
    });

    it('rethrows a GraphQL rate limit so the caller backs off', async () => {
      respond = (): Response =>
        json({ data: null, errors: [{ type: 'RATE_LIMITED' }] }, 200, {
          'x-ratelimit-resource': 'graphql',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': '1',
        });
      const failure = await fetchPullRequestSweep(broker, REMOTE, ['feat/a'], {
        dispatchScope: { credentialScope: 'pat-scope' },
      }).catch((error: unknown) => error);
      expect(isGitHubRateLimitError(failure)).toBe(true);
    });

    it('sends nothing for no branches', async () => {
      expect(
        await fetchPullRequestSweep(broker, REMOTE, [], {
          dispatchScope: { credentialScope: 'pat-scope' },
        }),
      ).toEqual(new Map());
      expect(calls).toEqual([]);
    });

    it.each([
      ['no scope', undefined],
      ['a scope that binds no credential', {}],
      ['an empty credential scope', { credentialScope: '' }],
    ])('refuses to sweep under %s, sending nothing', async (_name, scope) => {
      respond = (branches): Response =>
        json({ data: { repository: repository(branches, branches) } });
      await expect(
        fetchPullRequestSweep(broker, REMOTE, ['feat/a'], {
          dispatchScope: scope,
        }),
      ).rejects.toThrow('GitHub credential unavailable.');
      expect(calls).toEqual([]);
    });

    it('sweeps under a gh sign-in scope', async () => {
      respond = (branches): Response =>
        json({ data: { repository: repository(branches, branches) } });
      const lookups = await fetchPullRequestSweep(broker, REMOTE, ['feat/a'], {
        dispatchScope: { githubCliScope: 'gh-scope' },
      });
      expect(lookups.get('feat/a')?.kind).toBe('found');
    });
  });

  describe('PR poller swept read (CAN-9912 S3e-1)', () => {
    it('classifies only broker rate limits as rate limits', () => {
      expect(
        isGitHubRateLimitError(new GitHubBrokerError('rate_limited', 'x')),
      ).toBe(true);
      expect(
        isGitHubRateLimitError(new GitHubBrokerError('network', 'x')),
      ).toBe(false);
      expect(isGitHubRateLimitError(new Error('rate_limited'))).toBe(false);
    });

    it('pauses the scheduler at the broker retry time, or lets it fall back', () => {
      const h = harness();
      const sweep = createPrPollerSweepRead(h.ports);
      sweep.pauseSweep(
        new GitHubBrokerError('rate_limited', 'x', { retryAt: NOW + 5_000 }),
      );
      sweep.pauseSweep(new GitHubBrokerError('rate_limited', 'x'));
      expect(h.paused).toEqual([
        { retryAt: NOW + 5_000 },
        { retryAt: undefined },
      ]);
    });

    it('restamps capturedAt only when there is a snapshot', () => {
      const data = tracking();
      expect(withCapturedAt(data, NOW).snapshot?.capturedAt).toBe(
        new Date(NOW).toISOString(),
      );
      expect(data.snapshot?.capturedAt).toBe('2026-12-17T11:00:00.000Z');
      const empty = tracking({ snapshot: null });
      expect(withCapturedAt(empty, NOW)).toBe(empty);
    });

    it('returns an empty read for a repository with no GitHub remote', async () => {
      const h = harness();
      const staged = new Map<string, SweptTarget>();
      const result = await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read({ remote: null, dispatchScope: undefined }),
        { kind: 'none' },
        staged,
        STANDS,
      );
      expect(result).toEqual({
        status: null,
        snapshot: null,
        branchName: 'feat/a',
        remote: null,
      });
      expect(h.remembered).toEqual([]);
    });

    it.each([
      ['dispatch scope', { dispatchScope: undefined }],
      ['credential-bound dispatch scope', { dispatchScope: {} }],
      ['authentication scope', { authenticationScope: undefined }],
    ])('fails closed without a %s', async (_name, overrides) => {
      const h = harness();
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          'p/w',
          read(overrides),
          { kind: 'none' },
          new Map(),
          STANDS,
        ),
      ).rejects.toThrow('GitHub credential unavailable.');
      expect(h.remembered).toEqual([]);
    });

    it.each(['', 'p/w\0x'])('refuses worktree key %j', async (key) => {
      const h = harness();
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          key,
          read(),
          { kind: 'none' },
          new Map(),
          STANDS,
        ),
      ).rejects.toThrow('Invalid worktree key.');
      expect(h.lookups).toEqual([]);
    });

    it('records a branch with no pull request as a full read with nothing read', async () => {
      const h = harness();
      const staged = new Map<string, SweptTarget>();
      const result = await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'none' },
        staged,
        STANDS,
      );
      expect(result).toEqual({
        status: null,
        snapshot: null,
        branchName: 'feat/a',
        remote: REMOTE,
      });
      expect(h.remembered).toEqual([
        {
          key: 'p/w',
          trackingData: result,
          mark: { pullRequest: null, fullRead: true, now: NOW },
        },
      ]);
      expect(staged.has('p/w')).toBe(true);
      expect(h.forRemote).not.toHaveBeenCalled();
      expect(h.tracked).not.toHaveBeenCalled();
      expect(h.emitted).toEqual([]);
    });

    it('reads an unresolved branch per pull request under the read credential', async () => {
      const h = harness();
      const result = await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read({ includeCommentCollections: true }),
        { kind: 'unresolved' },
        new Map(),
        STANDS,
      );
      expect(h.forRemote).toHaveBeenCalledWith(
        REMOTE,
        'feat/a',
        expect.objectContaining({
          includeCommentCollections: true,
          priority: 'normal',
          caller: 'pr-poller',
          dispatchScope: { credentialScope: 'pat-scope' },
        }),
      );
      expect(h.remembered[0]?.mark).toEqual({
        pullRequest: null,
        fullRead: true,
        now: NOW,
      });
      expect(result.status?.checkStatus).toBe('none');
      expect(h.emitted).toEqual([]);
    });

    it('reads a new pull request in full, then verifies identity and emits pr_swept', async () => {
      const h = harness();
      const order: string[] = [];
      h.verify.mockImplementation(() => {
        order.push('verify');
        return Promise.resolve();
      });
      const emit = h.ports.emitSwept.bind(h.ports);
      h.ports.emitSwept = (event): void => {
        order.push('emit');
        emit(event);
      };
      const pr = swept();
      const result = await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'found', pullRequest: pr },
        new Map(),
        STANDS,
      );
      expect(h.lookups).toEqual([['p/w', 'repo-1']]);
      const call = h.tracked.mock.calls[0] as unknown as [
        { options: PrTrackingReadOptions; reuseGraphQlState?: unknown },
      ];
      expect(call[0]).toMatchObject({
        remote: REMOTE,
        branchName: 'feat/a',
        pullRequest: pr,
        options: { includeCommentCollections: false, caller: 'pr-poller' },
      });
      expect(call[0]).not.toHaveProperty('reuseGraphQlState');
      expect(h.remembered[0]?.mark).toEqual({
        pullRequest: pr,
        fullRead: true,
        now: NOW,
      });
      expect(order).toEqual(['verify', 'emit']);
      expect(h.emitted).toEqual([
        {
          owner: 'acme',
          repo: 'app',
          number: 7,
          fingerprint: pr.fingerprint,
          status: result.status,
        },
      ]);
    });

    it.each(['found', 'unresolved'] as const)(
      'stages nothing and emits no pr_swept once the worktree guard falls during a %s read',
      async (kind) => {
        const h = harness();
        let stands = true;
        h.verify.mockImplementation(() => {
          // A re-sync, stop or removal lands while the read is verified.
          stands = false;
          return Promise.resolve();
        });
        await expect(
          createPrPollerSweepRead(h.ports).readSwept(
            'p/w',
            read(),
            kind === 'found'
              ? { kind: 'found', pullRequest: swept() }
              : { kind: 'unresolved' },
            new Map(),
            () => stands,
          ),
        ).rejects.toThrow('The PR read no longer stands');
        expect(h.remembered).toEqual([]);
        expect(h.emitted).toEqual([]);
      },
    );

    it('passes the guard signal to every GitHub read it makes', async () => {
      const h = harness();
      const controller = new AbortController();
      await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'unresolved' },
        new Map(),
        STANDS,
        controller.signal,
      );
      const [, , options] = h.forRemote.mock.calls[0] as [
        unknown,
        unknown,
        { signal?: AbortSignal },
      ];
      expect(options.signal).toBe(controller.signal);
    });

    it('starts no read for a worktree whose guard already fell', async () => {
      const h = harness();
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          'p/w',
          read(),
          { kind: 'found', pullRequest: swept() },
          new Map(),
          () => false,
        ),
      ).rejects.toThrow('The PR read no longer stands');
      expect(h.tracked).not.toHaveBeenCalled();
      expect(h.forRemote).not.toHaveBeenCalled();
    });

    it('records an incomplete read without its pull request, so the next sweep reads again', async () => {
      const h = harness();
      h.tracked.mockResolvedValueOnce({
        trackingData: tracking({ status: null }),
        complete: false,
      });
      await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'found', pullRequest: swept() },
        new Map(),
        STANDS,
      );
      expect(h.remembered[0]?.mark.pullRequest).toBeNull();
      expect(h.emitted[0]).not.toHaveProperty('status');
    });

    it('reuses an unchanged pull request without reading, restamping capturedAt', async () => {
      const h = harness();
      h.stored = target();
      const result = await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'found', pullRequest: swept() },
        new Map(),
        STANDS,
      );
      expect(h.tracked).not.toHaveBeenCalled();
      expect(result.snapshot?.capturedAt).toBe(new Date(NOW).toISOString());
      expect(result.status).toBe(h.stored.trackingData.status);
      expect(h.remembered[0]?.mark).toMatchObject({ fullRead: false });
      expect(h.emitted).toHaveLength(1);
    });

    it('re-reads REST but reuses GraphQL state while checks are still running', async () => {
      const h = harness();
      h.stored = target({
        trackingData: tracking({ status: status({ checkStatus: 'pending' }) }),
      });
      await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'found', pullRequest: swept() },
        new Map(),
        STANDS,
      );
      const call = h.tracked.mock.calls[0] as unknown as [
        { reuseGraphQlState?: unknown },
      ];
      expect(call[0].reuseGraphQlState).toEqual({
        unresolvedReviewThreadCount: 2,
        mergeQueue: undefined,
        mergeQueueSnapshot: undefined,
      });
    });

    it('reads GraphQL again when the fingerprint moved, and comments when remarks moved', async () => {
      const h = harness();
      h.stored = target();
      await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read({ includeCommentCollections: true }),
        {
          kind: 'found',
          pullRequest: swept({ fingerprint: { status: 's1', remarks: 'r2' } }),
        },
        new Map(),
        STANDS,
      );
      const call = h.tracked.mock.calls[0] as unknown as [
        { options: PrTrackingReadOptions; reuseGraphQlState?: unknown },
      ];
      expect(call[0]).not.toHaveProperty('reuseGraphQlState');
      expect(call[0].options.includeCommentCollections).toBe(true);
    });

    it.each([
      [
        'another credential or Cloud account',
        { authenticationScope: 'gh:other' },
      ],
      ['another credential scope', { credentialScope: 'other' }],
      ['another branch', { branchName: 'feat/b' }],
      ['another pull request', { pullRequestNumber: 8 }],
    ])('never reuses a target read under %s', async (_name, overrides) => {
      const h = harness();
      h.stored = target(overrides);
      await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'found', pullRequest: swept() },
        new Map(),
        STANDS,
      );
      expect(h.tracked).toHaveBeenCalledTimes(1);
      expect(h.remembered[0]?.mark.fullRead).toBe(true);
    });

    it('reads in full once the full-read interval has passed', async () => {
      const h = harness();
      h.stored = target({
        lastFullReadAt: NOW - PULL_REQUEST_FULL_READ_INTERVAL_MS,
      });
      await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read(),
        { kind: 'found', pullRequest: swept() },
        new Map(),
        STANDS,
      );
      expect(h.tracked).toHaveBeenCalledTimes(1);
      expect(h.remembered[0]?.mark.fullRead).toBe(true);
    });

    it('emits nothing when an identity generation moved after verification', async () => {
      const h = harness();
      h.verify.mockImplementationOnce(() => {
        h.identityCurrent = false;
        return Promise.resolve();
      });
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          'p/w',
          read(),
          { kind: 'found', pullRequest: swept() },
          new Map(),
          STANDS,
        ),
      ).rejects.toThrow('GitHub acquisition identity changed.');
      expect(h.emitted).toEqual([]);
    });

    it('latches the read guard: an identity that fell during the read and came back stages and emits nothing', async () => {
      const h = harness();
      const tracked = h.ports.reader.fetchTrackedPullRequestData;
      const ports: PrPollerSweepReadPorts<SweepRepoRead> = {
        ...h.ports,
        reader: {
          ...h.ports.reader,
          fetchTrackedPullRequestData: (
            args: Parameters<typeof tracked>[0],
          ): ReturnType<typeof tracked> => {
            // A request check sees the switch; the account switches back
            // before the read is used.
            h.identityCurrent = false;
            expect(args.options?.requestStands?.()).toBe(false);
            h.identityCurrent = true;
            return tracked(args);
          },
        },
      };
      await expect(
        createPrPollerSweepRead(ports).readSwept(
          'p/w',
          read(),
          { kind: 'found', pullRequest: swept() },
          new Map(),
          STANDS,
        ),
      ).rejects.toThrow();
      expect(h.remembered).toEqual([]);
      expect(h.emitted).toEqual([]);
    });

    it('stages no unresolved read made across an identity change', async () => {
      const h = harness();
      h.identityCurrent = false;
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          'p/w',
          read(),
          { kind: 'unresolved' },
          new Map(),
          STANDS,
        ),
      ).rejects.toThrow('GitHub acquisition identity changed.');
      expect(h.verify).toHaveBeenCalledTimes(1);
      expect(h.remembered).toEqual([]);
    });

    it('reports its own failed identity check to the caller, whose latch then falls (CAN-9912)', async () => {
      const h = harness();
      h.identityCurrent = false;
      const lapse = jest.fn();
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          'p/w',
          read(),
          { kind: 'unresolved' },
          new Map(),
          STANDS,
          undefined,
          lapse,
        ),
      ).rejects.toThrow('GitHub acquisition identity changed.');
      expect(lapse).toHaveBeenCalled();
    });

    it('never reuses a target read without a credential scope', async () => {
      const h = harness();
      h.stored = target({ credentialScope: undefined });
      await createPrPollerSweepRead(h.ports).readSwept(
        'p/w',
        read({ credentialScope: undefined }),
        { kind: 'found', pullRequest: swept() },
        new Map(),
        STANDS,
      );
      expect(h.tracked).toHaveBeenCalledTimes(1);
      expect(h.remembered[0]?.mark.fullRead).toBe(true);
    });

    it.each(['found', 'unresolved'] as const)(
      'latches a rejected async verifier for a %s sweep read',
      async (kind) => {
        const h = harness();
        const lapse = jest.fn();
        h.verify.mockRejectedValueOnce(new Error('identity changed'));
        await expect(
          createPrPollerSweepRead(h.ports).readSwept(
            'p/w',
            read(),
            kind === 'found' ? { kind, pullRequest: swept() } : { kind },
            new Map(),
            STANDS,
            undefined,
            lapse,
          ),
        ).rejects.toThrow('identity changed');
        expect(lapse).toHaveBeenCalledTimes(1);
        expect(h.remembered).toEqual([]);
        expect(h.emitted).toEqual([]);
      },
    );

    it('emits nothing when the read identity changed during the read', async () => {
      const h = harness();
      h.verify.mockRejectedValueOnce(
        new Error('GitHub acquisition identity changed.'),
      );
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          'p/w',
          read(),
          { kind: 'found', pullRequest: swept() },
          new Map(),
          STANDS,
        ),
      ).rejects.toThrow('GitHub acquisition identity changed.');
      expect(h.emitted).toEqual([]);
    });

    it('propagates a reader failure without recording the read', async () => {
      const h = harness();
      h.tracked.mockRejectedValueOnce(
        new GitHubBrokerError('rate_limited', 'x'),
      );
      await expect(
        createPrPollerSweepRead(h.ports).readSwept(
          'p/w',
          read(),
          { kind: 'found', pullRequest: swept() },
          new Map(),
          STANDS,
        ),
      ).rejects.toMatchObject({ code: 'rate_limited' });
      expect(h.remembered).toEqual([]);
      expect(h.verify).not.toHaveBeenCalled();
    });
  });

  describe('PR poller batch sweep (CAN-9912 S3e-2)', () => {
    type Read = SweepRepoRead & SweepReadIdentity;
    type Entry = SweepTrackedEntry & { tag?: string; createdAt?: string };
    const IDENTITY: SweepReadIdentity = {
      dispatchScope: { credentialScope: 'pat-scope' },
      authenticationScope: 'pat:1',
      credentialScope: 'pat-scope',
    };
    const UNAVAILABLE: SweepReadIdentity = {
      dispatchScope: undefined,
      authenticationScope: undefined,
      credentialScope: undefined,
    };

    interface SweepHarness {
      ports: PrPollerSweepPorts<Entry, SweepReadIdentity, Read, string, string>;
      tracked: Map<string, Entry>;
      events: string[];
      stopped: boolean;
      sweepCalls: { branches: string[]; scope: unknown }[];
      sweepResponse: () => Promise<unknown>;
      readSwept: jest.Mock;
      applied: { ids: string; reads: SweepRefreshRead<Read>[] }[];
      reads: (projectId: string, worktreeId: string) => Read[];
      committed: number;
      commits: string[][];
      paused: unknown[];
      identityReads: number;
      identityCurrent: boolean;
    }

    function prepared(branch: string, remote = REMOTE): Read {
      return {
        ...UNAVAILABLE,
        remote,
        target: { repoStorageKey: `repo-${branch}` },
        branchName: branch,
        includeCommentCollections: false,
      };
    }

    function sweepNodeFor(branches: string[]): unknown {
      return {
        data: {
          repository: Object.fromEntries(
            branches.flatMap((_, i) => [
              [`b${i}`, { nodes: [sweepNode(i + 1)] }],
              [`b${i}_latest`, { nodes: [sweepNode(i + 1)] }],
            ]),
          ),
        },
      };
    }

    function sweepHarness(): SweepHarness {
      const h = {
        tracked: new Map<string, Entry>(),
        events: [] as string[],
        stopped: false,
        sweepCalls: [] as { branches: string[]; scope: unknown }[],
        applied: [] as { ids: string; reads: SweepRefreshRead<Read>[] }[],
        committed: 0,
        commits: [],
        paused: [] as unknown[],
        identityReads: 0,
        identityCurrent: true,
        reads: (_p: string, w: string): Read[] => [prepared(`feat/${w}`)],
      } as unknown as SweepHarness;
      h.sweepResponse = (): Promise<unknown> => Promise.resolve(undefined);
      h.readSwept = jest.fn(
        (
          key: string,
          read: Read,
          lookup: { kind: string },
          staged: Map<string, SweptTarget>,
        ) => {
          staged.set(`${key}|${read.target.repoStorageKey}`, target());
          h.events.push(
            `read:${key}:${lookup.kind}:${read.authenticationScope}`,
          );
          return Promise.resolve(tracking({ branchName: read.branchName }));
        },
      );
      const broker = {
        dispatch: (_op: string, run: () => Promise<unknown>, scope: unknown) =>
          run().then((value) => {
            const last = h.sweepCalls.at(-1);
            if (last) last.scope = scope;
            return value;
          }),
        current: () => ({
          execute: async (
            fn: (client: unknown) => Promise<{ data: unknown }>,
          ): Promise<{ kind: 'read'; status: 200; data: unknown }> => {
            const raw = await fn({
              request: async (
                _route: string,
                params: { variables: Record<string, unknown> },
              ) => {
                const branches = Object.keys(params.variables)
                  .filter((name) => /^b\d+_head$/.test(name))
                  .map((name) => String(params.variables[name]));
                h.sweepCalls.push({ branches, scope: undefined });
                h.events.push(`fetch:${branches.join(',')}`);
                const data = await h.sweepResponse();
                return {
                  status: 200,
                  headers: {},
                  data: data ?? sweepNodeFor(branches),
                };
              },
            });
            return { kind: 'read', status: 200, data: raw.data };
          },
        }),
      } as unknown as Pick<DaemonGitHubBroker, 'dispatch' | 'current'>;
      h.ports = {
        broker,
        swept: {
          readSwept: h.readSwept as never,
          pauseSweep: (error): void => {
            h.paused.push(error);
          },
        },
        // The composition's one guard: the same tracked entry, sampled now.
        sampleGuard: (entry): (() => boolean) => {
          const key = `${entry.projectId}/${entry.worktreeId}`;
          const { createdAt } = entry;
          return (): boolean =>
            h.tracked.get(key) === entry && entry.createdAt === createdAt;
        },
        isStopped: (): boolean => h.stopped,
        resolveRefreshTargets: (p, w): Promise<string[]> =>
          Promise.resolve([`${p}/${w}`]),
        prepareRepoRefreshes: (p, w): Promise<Read[]> => {
          h.events.push(`prepare:${p}/${w}`);
          return Promise.resolve(h.reads(p, w));
        },
        readScriptTimeoutMinutes: (): Promise<number> => Promise.resolve(5),
        readIdentity: (): Promise<SweepReadIdentity> => {
          h.identityReads += 1;
          h.events.push('identity');
          return Promise.resolve(IDENTITY);
        },
        unavailableIdentity: (): SweepReadIdentity => UNAVAILABLE,
        isIdentityCurrent: (): boolean => h.identityCurrent,
        // As the host must: no attempt once the guard is false.
        recordedRefresh: (
          _p,
          _w,
          refresh,
          isCurrent,
        ): Promise<string | null> =>
          isCurrent() ? refresh(() => undefined) : Promise.resolve(null),
        applyRepoRefreshes: (p, w, reads): Promise<string | null> => {
          h.events.push(`apply:${p}/${w}`);
          h.applied.push({ ids: `${p}/${w}`, reads });
          return Promise.resolve('status');
        },
        applyEmptyRefresh: (p, w): Promise<string | null> => {
          h.events.push(`empty:${p}/${w}`);
          return Promise.resolve(null);
        },
        commitSweptTargets: (staged): void => {
          h.committed += 1;
          h.commits.push(Array.from(staged.keys()));
          h.events.push('commit');
        },
        now: (): number => NOW,
      };
      return h;
    }

    function track(
      h: SweepHarness,
      projectId: string,
      worktreeId: string,
    ): Entry {
      const entry: Entry = { projectId, worktreeId };
      h.tracked.set(`${projectId}/${worktreeId}`, entry);
      return entry;
    }

    it('keys remotes case-insensitively', () => {
      expect(remoteKey({ owner: 'Acme', repo: 'App' })).toBe('acme/app');
    });

    it('prepares every worktree, samples identity once, sends one sweep per remote, then refreshes', async () => {
      const h = sweepHarness();
      const a = track(h, 'p', 'a');
      const b = track(h, 'p', 'b');
      await createPrPollerSweep(h.ports).sweep([a, b]);
      expect(h.events).toEqual([
        'prepare:p/a',
        'prepare:p/b',
        'identity',
        'fetch:feat/a,feat/b',
        'read:p/a:found:pat:1',
        'apply:p/a',
        'commit',
        'read:p/b:found:pat:1',
        'apply:p/b',
        'commit',
      ]);
      expect(h.identityReads).toBe(1);
      expect(h.sweepCalls[0]?.scope).toEqual({ credentialScope: 'pat-scope' });
      expect(h.applied[0]?.reads[0]).toMatchObject({
        ...IDENTITY,
        branchName: 'feat/a',
        trackingData: { branchName: 'feat/a' },
      });
    });

    it('sends one sweep per repository and keeps their lookups apart', async () => {
      const h = sweepHarness();
      const other = { owner: 'acme', repo: 'web' };
      h.reads = (_p, w): Read[] => [
        prepared('feat/x', w === 'a' ? REMOTE : other),
      ];
      h.sweepResponse = (): Promise<unknown> =>
        Promise.resolve(
          h.sweepCalls.length === 1
            ? sweepNodeFor(['feat/x'])
            : {
                data: {
                  repository: { b0: { nodes: [] }, b0_latest: { nodes: [] } },
                },
              },
        );
      await createPrPollerSweep(h.ports).sweep([
        track(h, 'p', 'a'),
        track(h, 'p', 'b'),
      ]);
      expect(h.sweepCalls.map((c) => c.branches)).toEqual([
        ['feat/x'],
        ['feat/x'],
      ]);
      expect(h.events).toContain('read:p/a:found:pat:1');
      expect(h.events).toContain('read:p/b:none:pat:1');
    });

    it('M1: hands the recorder a guard that turns false once the poller stops', async () => {
      const h = sweepHarness();
      const seen: boolean[] = [];
      h.ports.recordedRefresh = (
        _p,
        _w,
        _refresh,
        isCurrent,
      ): Promise<string | null> => {
        seen.push(isCurrent());
        h.stopped = true;
        seen.push(isCurrent());
        return Promise.resolve(null);
      };
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(seen).toEqual([true, false]);
      expect(h.readSwept).not.toHaveBeenCalled();
    });

    it('groups branches by remote, ignoring owner and name case', async () => {
      const h = sweepHarness();
      h.reads = (_p, w): Read[] => [
        prepared(
          `feat/${w}`,
          w === 'a' ? REMOTE : { owner: 'ACME', repo: 'App' },
        ),
      ];
      await createPrPollerSweep(h.ports).sweep([
        track(h, 'p', 'a'),
        track(h, 'p', 'b'),
      ]);
      expect(h.sweepCalls.map((c) => c.branches)).toEqual([
        ['feat/a', 'feat/b'],
      ]);
    });

    it('skips identity and lookups when no read has a remote', async () => {
      const h = sweepHarness();
      h.reads = (): Read[] => [prepared('feat/a', null as never)];
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.identityReads).toBe(0);
      expect(h.sweepCalls).toEqual([]);
      expect(h.events).toContain('apply:p/a');
    });

    it('sweeps nothing under an unknown credential and reads each branch unresolved', async () => {
      const h = sweepHarness();
      h.ports.readIdentity = (): Promise<SweepReadIdentity> =>
        Promise.resolve(UNAVAILABLE);
      const skipped: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(skipped);
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.sweepCalls).toEqual([]);
      expect(skipped).toContain('recordLookupSkippedNoToken');
      expect(h.events).toContain('read:p/a:unresolved:undefined');
    });

    it('sweeps nothing under a scope that binds no credential', async () => {
      const h = sweepHarness();
      h.ports.readIdentity = (): Promise<SweepReadIdentity> =>
        Promise.resolve({ ...IDENTITY, dispatchScope: {} });
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(calls);
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.sweepCalls).toEqual([]);
      expect(calls).toContain('recordLookupSkippedNoToken');
    });

    it('applies and commits nothing when an identity generation moved during the reads', async () => {
      const h = sweepHarness();
      h.readSwept.mockImplementationOnce(() => {
        h.identityCurrent = false;
        return Promise.resolve(tracking());
      });
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(calls);
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.events).not.toContain('apply:p/a');
      expect(h.committed).toBe(0);
      expect(calls).toContain('recordRefresh:failed');
    });

    it('latches the worktree guard: an identity that fell during a read and came back applies and commits nothing', async () => {
      const h = sweepHarness();
      h.readSwept.mockImplementationOnce(
        (_key, _read, _lookup, _staged, stands: () => boolean) => {
          h.identityCurrent = false;
          expect(stands()).toBe(false);
          h.identityCurrent = true;
          return Promise.resolve(tracking());
        },
      );
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.events).not.toContain('apply:p/a');
      expect(h.committed).toBe(0);
    });

    it('carries one latched guard into the apply: an identity the advance saw fall, back before it settled, commits nothing and records no success (CAN-9912)', async () => {
      const h = sweepHarness();
      let bound: (() => boolean) | undefined;
      h.ports.recordedRefresh = (
        _p,
        _w,
        refresh,
        isCurrent,
      ): Promise<string | null> =>
        isCurrent()
          ? refresh((readGuard) => {
              bound = readGuard;
            })
          : Promise.resolve(null);
      h.ports.applyRepoRefreshes = (
        _p,
        _w,
        reads,
        _timeout,
        isCurrent,
      ): Promise<string | null> => {
        // As the advance: each read's own guard when the sweep passed one,
        // else the worktree guard and the read's identity, checked at the
        // row write while the identity is briefly invalid.
        h.identityCurrent = false;
        const read = reads[0];
        const stood = read?.stands?.() ?? (isCurrent() && h.identityCurrent);
        h.identityCurrent = true;
        return Promise.resolve(stood ? 'status' : null);
      };
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.committed).toBe(0);
      // The recorder's outcome check sees the same fallen guard.
      expect(bound?.()).toBe(false);
    });

    it('fails the shared latch when a read lapses on its own identity check: the recorder sees a recovered attempt as stale (CAN-9912)', async () => {
      const h = sweepHarness();
      let bound: (() => boolean) | undefined;
      let outcomeCurrent: boolean | undefined;
      h.ports.recordedRefresh = (
        _p,
        _w,
        refresh,
        isCurrent,
      ): Promise<string | null> =>
        isCurrent()
          ? refresh((readGuard) => {
              bound = readGuard;
            }).catch((error: unknown) => {
              // The recorder's error path: failure backoff only while current.
              outcomeCurrent = isCurrent();
              throw error;
            })
          : Promise.resolve(null);
      h.readSwept.mockImplementationOnce(
        (
          _key: string,
          _read: Read,
          _lookup: unknown,
          _staged: unknown,
          _stands: unknown,
          _signal: unknown,
          lapse?: () => void,
        ) => {
          // The read's identity lapses and comes back before the recorder.
          lapse?.();
          return Promise.reject(
            new Error('GitHub acquisition identity changed.'),
          );
        },
      );
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(outcomeCurrent).toBe(false);
      expect(bound?.()).toBe(false);
    });

    it('latches the guard when it samples: a worktree whose removal is pending then is never prepared, read, applied or committed, even once the removal rolls back (CAN-9912)', async () => {
      const h = sweepHarness();
      const b = track(h, 'p', 'b');
      let removalPending = true;
      // The composition's guard: no generation bump, the removal rolls back.
      h.ports.sampleGuard = (entry): (() => boolean) =>
        prPollerGuardFor(
          {
            isStopped: () => h.stopped,
            trackedEntry: (p, w) => h.tracked.get(`${p}/${w}`),
            isRemovalPending: () => removalPending,
            removalGeneration: () => 0,
          },
          entry.projectId,
          entry.worktreeId,
          entry,
          entry.createdAt,
          0,
        );
      const resolve = h.ports.resolveRefreshTargets.bind(h.ports);
      h.ports.resolveRefreshTargets = (p, w): Promise<string[]> => {
        removalPending = false;
        return resolve(p, w);
      };
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => ({
        ...recorder(calls),
        endPhase1: (): void => {
          removalPending = false;
        },
      });
      await createPrPollerSweep(h.ports).sweep([b]);
      expect(h.events).not.toContain('prepare:p/b');
      expect(h.sweepCalls).toEqual([]);
      expect(h.readSwept).not.toHaveBeenCalled();
      expect(h.applied).toEqual([]);
      expect(h.committed).toBe(0);
      expect(calls).toContain('recordRefreshSkipped');
    });

    it('commits nothing when an identity generation moved during the apply', async () => {
      const h = sweepHarness();
      h.ports.applyRepoRefreshes = (): Promise<string | null> => {
        h.identityCurrent = false;
        return Promise.resolve('status');
      };
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.committed).toBe(0);
    });

    it.each(['removed', 'stopped'])(
      'M1/M2: applies nothing for a worktree %s during its reads',
      async (how) => {
        const h = sweepHarness();
        h.readSwept.mockImplementationOnce(() => {
          if (how === 'removed') h.tracked.delete('p/a');
          else h.stopped = true;
          return Promise.resolve(tracking());
        });
        await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
        expect(h.events).not.toContain('apply:p/a');
        expect(h.committed).toBe(0);
      },
    );

    it.each(['re-tracked', 'removed', 'stopped'])(
      'M1/M2: reads nothing for a worktree %s while the recorder awaits availability and the ledger',
      async (how) => {
        const h = sweepHarness();
        const a = track(h, 'p', 'a');
        h.ports.recordedRefresh = async (
          _p,
          _w,
          refresh,
        ): Promise<string | null> => {
          await Promise.resolve();
          if (how === 're-tracked')
            h.tracked.set('p/a', { projectId: 'p', worktreeId: 'a' });
          else if (how === 'removed') h.tracked.delete('p/a');
          else h.stopped = true;
          return refresh(() => undefined);
        };
        await expect(createPrPollerSweep(h.ports).sweep([a])).resolves.toBe(
          undefined,
        );
        expect(h.readSwept).not.toHaveBeenCalled();
        expect(h.events).not.toContain('apply:p/a');
        expect(h.committed).toBe(0);
      },
    );

    it('commits exactly the staged targets of every repository, only after the apply resolves', async () => {
      const h = sweepHarness();
      h.reads = (): Read[] => [prepared('feat/a'), prepared('feat/b')];
      let resolveApply: (status: string) => void = () => undefined;
      h.ports.applyRepoRefreshes = (): Promise<string | null> =>
        new Promise((resolve) => {
          resolveApply = resolve;
        });
      const done = createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.committed).toBe(0);
      resolveApply('status');
      await done;
      expect(h.commits).toEqual([['p/a|repo-feat/a', 'p/a|repo-feat/b']]);
    });

    it.each(['re-tracked', 'removed', 'stopped', 'identity'])(
      'M1/M2: hands apply a guard that turns false once the worktree is %s mid-apply',
      async (how) => {
        const h = sweepHarness();
        const seen: boolean[] = [];
        h.ports.applyRepoRefreshes = (
          _p,
          _w,
          _reads,
          _minutes,
          isCurrent,
        ): Promise<string | null> => {
          seen.push(isCurrent());
          if (how === 're-tracked')
            h.tracked.set('p/a', { projectId: 'p', worktreeId: 'a' });
          else if (how === 'removed') h.tracked.delete('p/a');
          else if (how === 'stopped') h.stopped = true;
          else h.identityCurrent = false;
          seen.push(isCurrent());
          return Promise.resolve('status');
        };
        await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
        // The apply's guard is the worktree's latched guard with the sampled
        // identity, the same one the reads, commit and recorder use.
        expect(seen).toEqual([true, false]);
        expect(h.committed).toBe(0);
      },
    );

    it('hands the empty apply a guard on the tracked entry', async () => {
      const h = sweepHarness();
      h.reads = (): Read[] => [];
      const seen: boolean[] = [];
      h.ports.applyEmptyRefresh = (
        _p,
        _w,
        isCurrent,
      ): Promise<string | null> => {
        seen.push(isCurrent());
        h.tracked.delete('p/a');
        seen.push(isCurrent());
        return Promise.resolve(null);
      };
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(seen).toEqual([true, false]);
    });

    it('commits nothing when the apply rejects', async () => {
      const h = sweepHarness();
      h.ports.applyRepoRefreshes = (): Promise<string | null> =>
        Promise.reject(new Error('apply failed'));
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.committed).toBe(0);
    });

    it('pauses on a rate limit even when the recorder drops the superseded refresh', async () => {
      const h = sweepHarness();
      const limit = new GitHubBrokerError('rate_limited', 'x', {
        retryAt: NOW + 9_000,
      });
      h.readSwept.mockRejectedValueOnce(limit);
      h.ports.recordedRefresh = (_p, _w, refresh): Promise<string | null> =>
        refresh(() => undefined).catch(() => null);
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(calls);
      await createPrPollerSweep(h.ports).sweep([
        track(h, 'p', 'a'),
        track(h, 'p', 'b'),
      ]);
      expect(h.paused).toEqual([limit]);
      expect(calls).toContain('markStoppedForRateLimit');
      expect(h.events).not.toContain('apply:p/b');
    });

    it('reads a branch unresolved when its sweep chunk failed', async () => {
      const h = sweepHarness();
      h.sweepResponse = (): Promise<unknown> => Promise.resolve({ data: {} });
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.events).toContain('read:p/a:unresolved:pat:1');
    });

    it.each(['batch', 'detail'])(
      'ignores a late %s rate limit from the previous identity',
      async (phase) => {
        const h = sweepHarness();
        const fail = (): Promise<never> => {
          h.identityCurrent = false;
          return Promise.reject(new GitHubBrokerError('rate_limited', 'x'));
        };
        if (phase === 'batch') h.sweepResponse = fail;
        else h.readSwept.mockImplementationOnce(fail);
        await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
        expect(h.paused).toEqual([]);
      },
    );

    it('stops the sweep and pauses the scheduler on a sweep rate limit', async () => {
      const h = sweepHarness();
      const limit = new GitHubBrokerError('rate_limited', 'x', {
        retryAt: NOW + 1_000,
      });
      h.sweepResponse = (): Promise<unknown> => Promise.reject(limit);
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(calls);
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.paused).toEqual([limit]);
      expect(calls).toContain('markStoppedForRateLimit');
      expect(calls).not.toContain('beginPhase3');
      expect(h.readSwept).not.toHaveBeenCalled();
    });

    it('stops at a rate limit during a refresh, leaving later worktrees for the next sweep', async () => {
      const h = sweepHarness();
      const limit = new GitHubBrokerError('rate_limited', 'x');
      h.readSwept.mockRejectedValueOnce(limit);
      await createPrPollerSweep(h.ports).sweep([
        track(h, 'p', 'a'),
        track(h, 'p', 'b'),
      ]);
      expect(h.paused).toEqual([limit]);
      expect(h.events).not.toContain('apply:p/b');
      expect(h.committed).toBe(0);
    });

    it('carries on past a failed worktree refresh', async () => {
      const h = sweepHarness();
      h.readSwept.mockRejectedValueOnce(new Error('boom'));
      await createPrPollerSweep(h.ports).sweep([
        track(h, 'p', 'a'),
        track(h, 'p', 'b'),
      ]);
      expect(h.events).not.toContain('apply:p/a');
      expect(h.events).toContain('apply:p/b');
      expect(h.committed).toBe(1);
    });

    it('applies an empty refresh for a worktree with no repositories', async () => {
      const h = sweepHarness();
      h.reads = (): Read[] => [];
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.events).toEqual(['prepare:p/a', 'empty:p/a']);
    });

    it('fails a worktree whose targets could not be prepared, and refreshes the rest', async () => {
      const h = sweepHarness();
      const resolve = h.ports.resolveRefreshTargets.bind(h.ports);
      h.ports.resolveRefreshTargets = (p, w): Promise<string[]> =>
        w === 'a' ? Promise.reject(new Error('gone')) : resolve(p, w);
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(calls);
      await createPrPollerSweep(h.ports).sweep([
        track(h, 'p', 'a'),
        track(h, 'p', 'b'),
      ]);
      expect(calls.filter((c) => c === 'recordRefresh:failed')).toHaveLength(1);
      expect(h.events).toContain('apply:p/b');
    });

    it('reads a branchless repository without a lookup', async () => {
      const h = sweepHarness();
      h.reads = (): Read[] => [prepared('')];
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(h.readSwept).not.toHaveBeenCalled();
      expect(h.applied[0]?.reads[0]?.trackingData).toBeNull();
    });

    it('M2: skips a worktree untracked or re-tracked before its refresh', async () => {
      const h = sweepHarness();
      const a = track(h, 'p', 'a');
      const b = track(h, 'p', 'b');
      const prepare = h.ports.prepareRepoRefreshes.bind(h.ports);
      h.ports.prepareRepoRefreshes = async (p, w, t): Promise<Read[]> => {
        const reads = await prepare(p, w, t);
        if (w === 'b') {
          h.tracked.delete('p/a');
          h.tracked.set('p/b', { projectId: 'p', worktreeId: 'b' });
        }
        return reads;
      };
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(calls);
      await createPrPollerSweep(h.ports).sweep([a, b]);
      expect(calls.filter((c) => c === 'recordRefreshSkipped')).toHaveLength(2);
      expect(h.readSwept).not.toHaveBeenCalled();
      expect(h.tracked.has('p/b')).toBe(true);
    });

    it('M2: skips a worktree a re-sync regenerated in place before its refresh', async () => {
      const h = sweepHarness();
      const a: Entry = track(h, 'p', 'a');
      a.createdAt = '2026-12-01T00:00:00Z';
      const prepare = h.ports.prepareRepoRefreshes.bind(h.ports);
      h.ports.prepareRepoRefreshes = async (p, w, t): Promise<Read[]> => {
        const reads = await prepare(p, w, t);
        // The same entry object now names a newer worktree.
        a.createdAt = '2026-12-17T00:00:00Z';
        return reads;
      };
      const calls: string[] = [];
      h.ports.beginRun = (): SweepRunRecorder => recorder(calls);
      await createPrPollerSweep(h.ports).sweep([a]);
      expect(calls.filter((c) => c === 'recordRefreshSkipped')).toHaveLength(1);
      expect(h.readSwept).not.toHaveBeenCalled();
    });

    it('hands the recorder the worktree and sampled identity guard before its preflight', async () => {
      const h = sweepHarness();
      const guards: Array<() => boolean> = [];
      const recorded = h.ports.recordedRefresh.bind(h.ports);
      h.ports.recordedRefresh = (
        p,
        w,
        refresh,
        isCurrent,
      ): Promise<string | null> => {
        guards.push(isCurrent);
        return recorded(p, w, refresh, isCurrent);
      };
      await createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]);
      expect(guards).toHaveLength(1);
      expect(guards[0]?.()).toBe(true);
      h.identityCurrent = false;
      expect(guards[0]?.()).toBe(false);
    });

    it('M2: commits no swept targets for a worktree removed during its read', async () => {
      const h = sweepHarness();
      const a = track(h, 'p', 'a');
      h.ports.applyRepoRefreshes = (): Promise<string | null> => {
        h.tracked.delete('p/a');
        return Promise.resolve('status');
      };
      await createPrPollerSweep(h.ports).sweep([a]);
      expect(h.committed).toBe(0);
    });

    it.each(['prepare', 'identity', 'fetch', 'apply'])(
      'M1: writes no state after the poller stops during %s',
      async (at) => {
        const h = sweepHarness();
        const limit = new GitHubBrokerError('rate_limited', 'x');
        const stopOn = (event: string): void => {
          if (event.startsWith(at)) h.stopped = true;
        };
        const push = h.events.push.bind(h.events);
        h.events.push = (...items: string[]): number => {
          items.forEach(stopOn);
          return push(...items);
        };
        if (at === 'fetch')
          h.sweepResponse = (): Promise<unknown> => Promise.reject(limit);
        await createPrPollerSweep(h.ports).sweep([
          track(h, 'p', 'a'),
          track(h, 'p', 'b'),
        ]);
        expect(h.committed).toBe(0);
        expect(h.paused).toEqual([]);
        expect(h.events.filter((e) => e.startsWith(at))).toHaveLength(1);
      },
    );

    it('M2: never sweeps worktrees whose ids would collide in a key', async () => {
      const h = sweepHarness();
      const bad: Entry[] = [
        { projectId: 'p/x', worktreeId: 'a' },
        { projectId: '', worktreeId: 'a' },
        { projectId: 'p', worktreeId: 'a\0b' },
      ];
      bad.forEach((e) => h.tracked.set(`${e.projectId}/${e.worktreeId}`, e));
      await createPrPollerSweep(h.ports).sweep(bad);
      expect(h.events).toEqual([]);
    });

    it('M3: never adds or removes tracked entries', async () => {
      const h = sweepHarness();
      const a = track(h, 'p', 'a');
      h.ports.resolveRefreshTargets = (): Promise<string[]> =>
        Promise.reject(new Error('gone'));
      await createPrPollerSweep(h.ports).sweep([
        a,
        { projectId: 'p', worktreeId: 'z' },
      ]);
      expect(Array.from(h.tracked.keys())).toEqual(['p/a']);
    });

    it('finishes the run recorder even when the sweep throws', async () => {
      const h = sweepHarness();
      h.ports.readScriptTimeoutMinutes = (): Promise<number> =>
        Promise.reject(new Error('x'));
      const finished: SweepRunRecorder[] = [];
      const run = recorder([]);
      h.ports.beginRun = (n): SweepRunRecorder => {
        expect(n).toBe(1);
        return run;
      };
      h.ports.finishRun = (r): void => {
        finished.push(r);
      };
      await expect(
        createPrPollerSweep(h.ports).sweep([track(h, 'p', 'a')]),
      ).rejects.toThrow('x');
      expect(finished).toEqual([run]);
    });
  });
}

function recorder(calls: string[]): SweepRunRecorder {
  const note =
    (name: string) =>
    (...args: unknown[]): void => {
      const outcome = args.find((a) => a === 'ok' || a === 'failed');
      calls.push(outcome ? `${name}:${String(outcome)}` : name);
    };
  return {
    beginPhase1: note('beginPhase1'),
    recordPrepareWorktree: note('recordPrepareWorktree'),
    endPhase1: note('endPhase1'),
    recordIdentity: note('recordIdentity'),
    beginPhase2: note('beginPhase2'),
    recordLookupSkippedNoToken: note('recordLookupSkippedNoToken'),
    recordLookup: note('recordLookup'),
    beginPhase3: note('beginPhase3'),
    recordRefreshSkipped: note('recordRefreshSkipped'),
    recordRefresh: note('recordRefresh'),
    markStoppedForRateLimit: note('markStoppedForRateLimit'),
  };
}
