// CAN-9912 L6 ghpoller S3e-0: the daemon's copy of the pull request sweep
// decoder and read plan, ported from Electron main's github-pr-sweep.ts. Run
// by daemon-github-broker.test.ts (the jest golden budget is full).
import {
  buildPullRequestSweepDocuments,
  decodePullRequestSweepResponse,
  planPullRequestRead,
  PULL_REQUEST_FULL_READ_INTERVAL_MS,
  PullRequestSweepBatchError,
  type BranchPullRequestLookup,
  type PreviousPullRequestRead,
  type PullRequestReadPlan,
  type SweptPullRequest,
} from '../pr-sweep';

const REMOTE = { owner: 'Acme', repo: 'app' };

type Node = Record<string, unknown>;

function identity(overrides: Node = {}): Node {
  return {
    number: 7,
    url: 'https://github.com/acme/app/pull/7',
    title: 'Fix it',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    mergedAt: null,
    headRefOid: 'abc123',
    baseRefName: 'develop',
    headRepositoryOwner: { login: 'acme' },
    ...overrides,
  };
}

function openNode(overrides: Node = {}): Node {
  return {
    ...identity(),
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    isInMergeQueue: false,
    mergeQueueEntry: null,
    comments: {
      totalCount: 2,
      nodes: [{ lastEditedAt: '2026-12-01T05:00:00Z' }, { lastEditedAt: null }],
    },
    reviews: { totalCount: 0, nodes: [] },
    reviewThreads: {
      totalCount: 2,
      nodes: [{ isResolved: true }, { isResolved: false }],
    },
    queueEvents: { filteredCount: 0 },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                checkRunCountsByState: [
                  { state: 'SUCCESS', count: 3 },
                  { state: 'FAILURE', count: 0 },
                ],
                statusContextCountsByState: [],
              },
            },
          },
        },
      ],
    },
    ...overrides,
  };
}

function decode(
  branches: string[],
  repository: Record<string, unknown> | undefined,
  errors?: unknown,
): Map<string, BranchPullRequestLookup> {
  const [document] = buildPullRequestSweepDocuments(REMOTE, branches);
  if (!document) throw new Error('no document');
  return decodePullRequestSweepResponse(
    { data: { repository }, ...(errors === undefined ? {} : { errors }) },
    document,
    REMOTE.owner,
  );
}

function found(
  lookups: Map<string, BranchPullRequestLookup>,
  branch: string,
): SweptPullRequest {
  const lookup = lookups.get(branch);
  if (lookup?.kind !== 'found') {
    throw new Error(`expected found for ${branch}, got ${lookup?.kind}`);
  }
  return lookup.pullRequest;
}

export function registerPrSweepDecodeSuite(): void {
  describe('decodePullRequestSweepResponse (CAN-9912 S3e-0)', () => {
    it('decodes an open pull request from the repository owner, case-insensitively', () => {
      const lookups = decode(['feat/a'], {
        b0: { nodes: [openNode()] },
        b0_latest: { nodes: [identity()] },
      });
      const pr = found(lookups, 'feat/a');
      expect(pr).toMatchObject({
        number: 7,
        state: 'open',
        headSha: 'abc123',
        baseRefName: 'develop',
        mergedAt: null,
        checksInFlight: false,
      });
      expect(JSON.parse(pr.fingerprint.status)).toEqual([
        'open',
        false,
        'MERGEABLE',
        'abc123',
        'develop',
        '2026-12-02T00:00:00Z',
        null,
        false,
        null,
        null,
        null,
        0,
        [['SUCCESS', 3]],
        [],
      ]);
      expect(JSON.parse(pr.fingerprint.remarks)).toEqual([
        2,
        '2026-12-01T05:00:00Z',
        0,
        '',
        2,
        1,
      ]);
    });

    it('sorts check counts so the fingerprint ignores GitHub ordering, and flags in-flight checks', () => {
      const rollup = (runs: unknown[], contexts: unknown[]): Node =>
        openNode({
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      checkRunCountsByState: runs,
                      statusContextCountsByState: contexts,
                    },
                  },
                },
              },
            ],
          },
        });
      const a = found(
        decode(['x'], {
          b0: {
            nodes: [
              rollup(
                [
                  { state: 'SUCCESS', count: 1 },
                  { state: 'IN_PROGRESS', count: 1 },
                ],
                [],
              ),
            ],
          },
          b0_latest: { nodes: [] },
        }),
        'x',
      );
      const b = found(
        decode(['x'], {
          b0: {
            nodes: [
              rollup(
                [
                  { state: 'IN_PROGRESS', count: 1 },
                  { state: 'SUCCESS', count: 1 },
                ],
                [],
              ),
            ],
          },
          b0_latest: { nodes: [] },
        }),
        'x',
      );
      expect(a.fingerprint).toEqual(b.fingerprint);
      expect(a.checksInFlight).toBe(true);
      const pendingStatus = found(
        decode(['x'], {
          b0: { nodes: [rollup([], [{ state: 'EXPECTED', count: 1 }])] },
          b0_latest: { nodes: [] },
        }),
        'x',
      );
      expect(pendingStatus.checksInFlight).toBe(true);
    });

    it('falls back to the newest closed or merged pull request with identity-only fingerprints', () => {
      const lookups = decode(['done'], {
        b0: { nodes: [] },
        b0_latest: {
          nodes: [
            identity({ state: 'MERGED', mergedAt: '2026-12-03T00:00:00Z' }),
          ],
        },
      });
      const pr = found(lookups, 'done');
      expect(pr.state).toBe('merged');
      expect(pr.checksInFlight).toBe(false);
      expect(JSON.parse(pr.fingerprint.status)).toEqual([
        'merged',
        false,
        'abc123',
        'develop',
        '2026-12-02T00:00:00Z',
        '2026-12-03T00:00:00Z',
      ]);
      expect(JSON.parse(pr.fingerprint.remarks)).toEqual([
        '2026-12-02T00:00:00Z',
      ]);
    });

    it('answers none, or unresolved for forks, failed aliases, malformed nodes and an open latest', () => {
      const lookups = decode(
        ['empty', 'fork', 'failed', 'malformed', 'openLatest', 'noNodes'],
        {
          b0: { nodes: [] },
          b0_latest: { nodes: [] },
          b1: {
            nodes: [openNode({ headRepositoryOwner: { login: 'someone' } })],
          },
          b1_latest: { nodes: [] },
          b2: null,
          b2_latest: { nodes: [] },
          b3: { nodes: [openNode({ comments: null })] },
          b3_latest: { nodes: [] },
          b4: { nodes: [] },
          b4_latest: { nodes: [identity()] },
          b5: {},
          b5_latest: { nodes: [] },
        },
        [{ path: ['repository', 'b2'], message: 'boom' }],
      );
      expect(Object.fromEntries(lookups)).toEqual({
        empty: { kind: 'none' },
        fork: { kind: 'unresolved' },
        failed: { kind: 'unresolved' },
        malformed: { kind: 'unresolved' },
        openLatest: { kind: 'unresolved' },
        noNodes: { kind: 'unresolved' },
      });
    });

    it('throws a batch error for a missing repository or an error outside a branch alias', () => {
      expect(() => decode(['a'], undefined)).toThrow(
        PullRequestSweepBatchError,
      );
      expect(() =>
        decode(['a'], { b0: { nodes: [] }, b0_latest: { nodes: [] } }, [
          { type: 'RATE_LIMITED', message: 'slow down' },
        ]),
      ).toThrow(PullRequestSweepBatchError);
      expect(() =>
        decode(['a'], { b0: { nodes: [] }, b0_latest: { nodes: [] } }, 'nope'),
      ).toThrow(PullRequestSweepBatchError);
    });

    it('marks only the branch whose open or latest alias errored, and accepts errors: null', () => {
      const valid = { nodes: [openNode()] };
      for (const alias of ['b1', 'b1_latest']) {
        const lookups = decode(
          ['a', 'b'],
          {
            b0: valid,
            b0_latest: { nodes: [] },
            b1: valid,
            b1_latest: { nodes: [] },
          },
          [{ path: ['repository', alias, 'nodes'], message: 'boom' }],
        );
        expect(lookups.get('a')?.kind).toBe('found');
        expect(lookups.get('b')).toEqual({ kind: 'unresolved' });
      }
      expect(
        found(decode(['a'], { b0: valid, b0_latest: { nodes: [] } }, null), 'a')
          .number,
      ).toBe(7);
      expect(() =>
        decode(['a'], { b0: valid, b0_latest: { nodes: [] } }, [
          { path: ['repository', 0] },
        ]),
      ).toThrow(PullRequestSweepBatchError);
    });

    it('fingerprints a queue entry and status contexts, and flags every in-flight state', () => {
      const pr = found(
        decode(['q'], {
          b0: {
            nodes: [
              openNode({
                isInMergeQueue: true,
                mergeQueueEntry: { id: 'MQE_1', state: 'QUEUED', position: 2 },
                queueEvents: { filteredCount: 1 },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            checkRunCountsByState: [],
                            statusContextCountsByState: [
                              { state: 'SUCCESS', count: 2 },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              }),
            ],
          },
          b0_latest: { nodes: [] },
        }),
        'q',
      );
      expect((JSON.parse(pr.fingerprint.status) as unknown[]).slice(7)).toEqual(
        [true, 'MQE_1', 'QUEUED', 2, 1, [], [['SUCCESS', 2]]],
      );
      expect(pr.checksInFlight).toBe(false);
      const cases: Array<
        [state: string, contexts: boolean, inFlight: boolean]
      > = [
        ['QUEUED', false, true],
        ['IN_PROGRESS', false, true],
        ['WAITING', false, true],
        ['PENDING', false, true],
        ['REQUESTED', false, true],
        ['COMPLETED', false, false],
        ['PENDING', true, true],
        ['EXPECTED', true, true],
        ['QUEUED', true, false],
      ];
      for (const [state, contexts, inFlight] of cases) {
        const counts = [{ state, count: 1 }];
        const node = openNode({
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      checkRunCountsByState: contexts ? [] : counts,
                      statusContextCountsByState: contexts ? counts : [],
                    },
                  },
                },
              },
            ],
          },
        });
        expect(
          found(
            decode(['c'], { b0: { nodes: [node] }, b0_latest: { nodes: [] } }),
            'c',
          ).checksInFlight,
        ).toBe(inFlight);
      }
    });
  });

  describe('planPullRequestRead (CAN-9912 S3e-0)', () => {
    const current: SweptPullRequest = {
      number: 7,
      url: 'u',
      title: 't',
      state: 'open',
      isDraft: false,
      headSha: 'abc',
      baseRefName: 'develop',
      createdAt: 'c',
      updatedAt: 'u1',
      mergedAt: null,
      checksInFlight: false,
      fingerprint: { status: 's1', remarks: 'r1' },
    };
    const now = 10 * PULL_REQUEST_FULL_READ_INTERVAL_MS;
    const previous = (
      overrides: Partial<PreviousPullRequestRead> = {},
    ): PreviousPullRequestRead => ({
      number: 7,
      fingerprint: { status: 's1', remarks: 'r1' },
      checksInFlight: false,
      lastFullReadAt: now - 1,
      includesComments: true,
      ...overrides,
    });
    const plan = (
      prev: PreviousPullRequestRead | null,
      cur: SweptPullRequest = current,
      needsComments = false,
    ): PullRequestReadPlan =>
      planPullRequestRead({ previous: prev, current: cur, needsComments, now });

    it('reads everything the first time, for a new number, and once the full-read interval passes', () => {
      const full = { read: true, graphQl: true, comments: false, full: true };
      expect(plan(null)).toEqual(full);
      expect(plan(previous({ number: 8 }))).toEqual(full);
      expect(
        plan(
          previous({
            lastFullReadAt: now - PULL_REQUEST_FULL_READ_INTERVAL_MS,
          }),
        ),
      ).toEqual(full);
      expect(plan(null, current, true).comments).toBe(true);
    });

    it('skips an unchanged pull request and re-reads only what moved', () => {
      expect(plan(previous())).toEqual({
        read: false,
        graphQl: false,
        comments: false,
        full: false,
      });
      expect(
        plan(previous({ fingerprint: { status: 's0', remarks: 'r1' } })),
      ).toEqual({
        read: true,
        graphQl: true,
        comments: false,
        full: false,
      });
      expect(plan(previous({ fingerprint: null }))).toMatchObject({
        read: true,
        graphQl: true,
      });
      expect(
        plan(
          previous({ fingerprint: { status: 's1', remarks: 'r0' } }),
          current,
          true,
        ),
      ).toEqual({ read: true, graphQl: true, comments: true, full: false });
    });

    it('keeps reading REST while checks run, and fetches comments it never fetched', () => {
      expect(plan(previous({ checksInFlight: true }))).toEqual({
        read: true,
        graphQl: false,
        comments: false,
        full: false,
      });
      expect(plan(previous(), { ...current, checksInFlight: true })).toEqual({
        read: true,
        graphQl: false,
        comments: false,
        full: false,
      });
      expect(
        plan(previous({ includesComments: false }), current, true),
      ).toEqual({
        read: true,
        graphQl: false,
        comments: true,
        full: false,
      });
    });

    it('uses a literal 30-minute full-read cadence and gates comments on remarks', () => {
      expect(plan(previous({ lastFullReadAt: now - 30 * 60_000 })).full).toBe(
        true,
      );
      expect(
        plan(previous({ lastFullReadAt: now - 30 * 60_000 + 1 })).full,
      ).toBe(false);
      expect(
        plan(previous({ fingerprint: { status: 's1', remarks: 'r0' } })),
      ).toEqual({ read: true, graphQl: true, comments: false, full: false });
      expect(
        plan(
          previous({ fingerprint: { status: 's0', remarks: 'r1' } }),
          current,
          true,
        ),
      ).toEqual({ read: true, graphQl: true, comments: false, full: false });
    });
  });
}
