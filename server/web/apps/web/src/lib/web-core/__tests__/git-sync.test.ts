jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The grant source is all this file reads of the manifest's domains.
jest.mock('@/lib/web-core/chat', () => ({ WEB_CORE_CHAT_HANDLERS: {} }));

import {
  CoreOperationCancelResultSchema,
  CoreOperationGetResultSchema,
  WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  WorkerGitOperationHandleSchema,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_PULL_REQUEST_DEADLINE_PASSED,
  CloudPullRequestError,
} from '@/lib/cloud/cloud-pull-request-errors';
import type { CloudPullRequestTarget } from '@/lib/cloud/cloud-pull-request-target';
import { generateCommitMessage } from '@/lib/cloud/cloud-commit-message';
import {
  cancelCloudGitOperation,
  commitMessage,
  readCloudGitOperation,
  runCloudGitAction,
  type CloudGitActionDeps,
  type CloudGitActionInput,
} from '@/lib/cloud/cloud-worktree-git-actions';
import {
  commitWebCoreGit,
  fetchWebCoreGit,
  pullWebCoreGit,
  pushWebCoreGit,
  WEB_CORE_GIT_SYNC_OPERATIONS,
  type WebCoreGitOperationDeps,
  type WebCoreGitSyncDeps,
} from '@/lib/web-core/git-sync';
import type { WebCoreOperationRecord } from '@/lib/web-core/idempotency';
import { webCoreGrants } from '@/lib/web-core/manifest';
import {
  cancelWebCoreOperation,
  getWebCoreOperation,
  type WebCoreOperationReads,
} from '@/lib/web-core/operation-get';
import { outcome, webCoreTestSession } from './outcome';

const SESSION = webCoreTestSession(7);
const HEAD = 'a'.repeat(40);
const REMOTE = 'b'.repeat(40);
const SCOPE = { workspaceId: 'ws-1', worktreeId: 'wt-1' };
const KEY = { _meta: { idempotencyKey: 'key-1' } };

const TARGET: CloudPullRequestTarget = {
  userId: 7,
  coreAccountId: 'account-1',
  coreSessionId: 'git-session-1',
  worktreeExternalId: 'wt-1',
  repository: {
    externalId: 'repo-row-1',
    coreRepoId: 'mount-1',
    owner: 'acme',
    name: 'app',
    githubRepositoryId: '1001',
    branchName: 'feature/login',
    baseBranch: 'main',
  },
};

type Mocked<T> = { [K in keyof T]: jest.Mock };

function deps(
  overrides: Partial<WebCoreGitSyncDeps> = {},
): Mocked<WebCoreGitSyncDeps> {
  return {
    resolveTarget: jest.fn().mockResolvedValue(TARGET),
    sample: jest
      .fn()
      .mockResolvedValue({ branch: 'feature/login', headSha: HEAD }),
    headBranch: jest.fn().mockResolvedValue('feature/login'),
    remoteHead: jest.fn().mockResolvedValue(REMOTE),
    pull: jest.fn().mockResolvedValue({ status: 'succeeded', headSha: HEAD }),
    fetch: jest.fn().mockResolvedValue({ status: 'succeeded', headSha: null }),
    commit: jest.fn().mockResolvedValue({
      status: 'succeeded',
      headSha: 'c'.repeat(40),
      operationId: 'core-op-1',
    }),
    commitMessage: jest.fn().mockResolvedValue('Update files'),
    push: jest.fn().mockResolvedValue({
      status: 'succeeded',
      headSha: HEAD,
      operationId: 'core-op-2',
    }),
    withIdempotency: jest.fn(
      async (_session, _operation, _key, _params, run: () => unknown) => run(),
    ),
    ...overrides,
  } as Mocked<WebCoreGitSyncDeps>;
}

/** No Core, GitHub or idempotency call was made. */
function expectUntouched(d: Mocked<WebCoreGitSyncDeps>): void {
  for (const call of [
    d.sample,
    d.headBranch,
    d.remoteHead,
    d.pull,
    d.fetch,
    d.commit,
    d.commitMessage,
    d.push,
    d.withIdempotency,
  ])
    expect(call).not.toHaveBeenCalled();
}

const notTheirs = () =>
  deps({
    resolveTarget: jest
      .fn()
      .mockRejectedValue(new CloudPullRequestError('not-found')),
  });

const PULL = {
  scope: SCOPE,
  branch: 'feature/login',
  strategy: 'fast-forward' as const,
};
const COMMIT = {
  scope: SCOPE,
  message: '  Add search  ',
  expectedHeadSha: HEAD,
  ...KEY,
};
const PUSH = {
  scope: SCOPE,
  remote: 'origin',
  branch: 'feature/login',
  expectedLocalHeadSha: HEAD,
  expectedRemoteHeadSha: REMOTE,
  setUpstream: true,
  ...KEY,
};

describe('the owner gate runs first on every Git write', () => {
  it("refuses another user's worktree as an invalid scope before any Core, GitHub or store call", async () => {
    const cases: readonly (readonly [
      string,
      (d: WebCoreGitSyncDeps) => Promise<unknown>,
    ])[] = [
      [
        'worker.git.pull',
        (d: WebCoreGitSyncDeps) => pullWebCoreGit(SESSION, PULL, d),
      ],
      [
        'worker.git.fetch',
        (d: WebCoreGitSyncDeps) =>
          fetchWebCoreGit(SESSION, { scope: SCOPE, prune: false }, d),
      ],
      [
        'worker.git.commit',
        (d: WebCoreGitSyncDeps) => commitWebCoreGit(SESSION, COMMIT, d),
      ],
      [
        'worker.git.push',
        (d: WebCoreGitSyncDeps) => pushWebCoreGit(SESSION, PUSH, d),
      ],
    ];
    for (const [namespace, run] of cases) {
      const d = notTheirs();
      expect(await outcome(run(d))).toMatchObject({
        ok: false,
        error: {
          kind: 'invalid_argument',
          code: `${namespace}.invalidScope`,
        },
      });
      expect(d.resolveTarget).toHaveBeenCalledWith(7, SCOPE);
      expectUntouched(d);
    }
  });

  it('grants worker.git.write to signed-in users only, so no other caller reaches a write', () => {
    expect(webCoreGrants('user:u-7').has('worker.git.write')).toBe(true);
    for (const principal of ['guest:1', 'service:sweep', 'portal:device-1'])
      expect(webCoreGrants(principal).has('worker.git.write')).toBe(false);
    for (const name of [
      'worker.git.pull',
      'worker.git.fetch',
      'worker.git.commit',
      'worker.git.push',
    ] as const)
      expect(
        WEB_CORE_GIT_SYNC_OPERATIONS[name].definition.requiredGrants,
      ).toEqual(['worker.git.write']);
  });
});

describe('worker.git.pull', () => {
  it("fast-forwards the checked-out branch through the panel's pull, as sampled", async () => {
    const d = deps();
    expect(
      await pullWebCoreGit(
        SESSION,
        { ...PULL, expected: { branch: 'feature/login' } },
        d,
      ),
    ).toEqual({ outcome: 'pulled' });
    expect(d.pull).toHaveBeenCalledWith(TARGET, {
      idempotencyKey: expect.any(String),
      expectedBranch: 'feature/login',
      expectedHeadSha: HEAD,
    });
    // Finished in the request: nothing is recorded for core.operation.get.
    expect(d.withIdempotency).not.toHaveBeenCalled();
  });

  it('refuses what Core cannot pull before any Git action', async () => {
    const d = deps();
    for (const params of [
      { ...PULL, strategy: 'rebase' as const },
      { ...PULL, branch: 'main' },
      { ...PULL, scope: { ...SCOPE, targetId: 'elsewhere' } },
    ])
      expect(await outcome(pullWebCoreGit(SESSION, params, d))).toMatchObject({
        error: { kind: 'capability_unavailable' },
      });
    expect(d.pull).not.toHaveBeenCalled();
  });

  it('answers another branch as headChanged', async () => {
    const moved = deps();
    expect(
      await outcome(
        pullWebCoreGit(
          SESSION,
          { ...PULL, expected: { branch: 'other' } },
          moved,
        ),
      ),
    ).toMatchObject({
      error: { kind: 'conflict', code: 'worker.git.pull.headChanged' },
    });
    expect(moved.pull).not.toHaveBeenCalled();
  });

  // CAN-6093: the head the caller saw goes to the panel's pull, whose own
  // check (its sample, else Core's lease) refuses a moved one as stale-state.
  it("pins the caller's head through the panel's pull, which refuses a moved head before any post", async () => {
    const pinned = deps();
    await pullWebCoreGit(
      SESSION,
      { ...PULL, expectedHeadSha: 'C'.repeat(40) },
      pinned,
    );
    expect(pinned.pull).toHaveBeenCalledWith(TARGET, {
      idempotencyKey: expect.any(String),
      expectedBranch: 'feature/login',
      expectedHeadSha: 'c'.repeat(40),
    });
    const core = {
      getSessionGitStatus: jest.fn().mockResolvedValue({
        repositories: [
          {
            repoId: 'mount-1',
            state: 'OK',
            branch: 'feature/login',
            headSha: HEAD,
          },
        ],
      }),
      postSessionGitPull: jest.fn(),
    };
    const actionDeps = {
      core,
      openGitHub: jest.fn(),
      generateCommitMessage: jest.fn(),
      sleep: jest.fn(),
      now: Date.now,
    } as unknown as CloudGitActionDeps;
    const stale = deps({
      pull: jest.fn(
        (target: CloudPullRequestTarget, input: CloudGitActionInput) =>
          runCloudGitAction('pull', target, input, actionDeps),
      ),
    });
    expect(
      await outcome(
        pullWebCoreGit(
          SESSION,
          { ...PULL, expectedHeadSha: 'd'.repeat(40) },
          stale,
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'conflict',
        code: 'worker.git.pull.headChanged',
        details: { cloudCode: 'stale-state' },
      },
    });
    expect(core.postSessionGitPull).not.toHaveBeenCalled();
    expect(
      await outcome(
        pullWebCoreGit(SESSION, { ...PULL, expectedHeadSha: 'd'.repeat(7) }),
      ),
    ).toMatchObject({ error: { kind: 'capability_unavailable' } });
  });
});

describe('worker.git.fetch', () => {
  it("fetches origin through the panel's fetch, and refuses a prune", async () => {
    const d = deps();
    expect(
      await fetchWebCoreGit(SESSION, { scope: SCOPE, prune: false }, d),
    ).toEqual({ remote: 'origin', pruned: false });
    expect(d.fetch).toHaveBeenCalledWith(TARGET, {
      idempotencyKey: expect.any(String),
    });
    expect(d.withIdempotency).not.toHaveBeenCalled();
    const pruning = deps();
    expect(
      await outcome(
        fetchWebCoreGit(SESSION, { scope: SCOPE, prune: true }, pruning),
      ),
    ).toMatchObject({ error: { kind: 'capability_unavailable' } });
    expect(pruning.resolveTarget).not.toHaveBeenCalled();
  });
});

describe('worker.git.commit', () => {
  it("commits through the panel's commit on the sampled branch, keyed, and answers Core's operation", async () => {
    const d = deps();
    const handle = await commitWebCoreGit(SESSION, COMMIT, d);
    expect(WorkerGitOperationHandleSchema.parse(handle)).toEqual({
      operationId: 'core-op-1',
      kind: 'worker.git.commit',
      status: 'completed',
    });
    expect(d.commit).toHaveBeenCalledWith(TARGET, {
      idempotencyKey: expect.stringMatching(/^webcore-[\w-]{43}$/),
      expectedBranch: 'feature/login',
      expectedHeadSha: HEAD,
      message: 'Add search',
      // Core's own head check decides, so a same-key retry replays.
      skipSample: true,
    });
    expect(d.withIdempotency).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ name: 'worker.git.commit' }),
      'key-1',
      expect.objectContaining({ expectedHeadSha: HEAD }),
      expect.any(Function),
    );
    // The stored outcome keeps the scope it ran on, by the repository's own
    // id, and the Core session and mount it ran on.
    const stored: unknown = await d.withIdempotency.mock.results[0]?.value;
    expect(stored).toMatchObject({
      operationId: 'core-op-1',
      scope: { ...SCOPE, repoId: 'repo-row-1' },
      binding: { coreSessionId: 'git-session-1', coreRepoId: 'mount-1' },
    });
  });

  it('holds the commit to the branch the caller saw, not the one checked out now', async () => {
    const d = deps();
    // The checkout moved to another branch at the same head.
    d.headBranch.mockResolvedValue('main');
    await commitWebCoreGit(
      SESSION,
      { ...COMMIT, expected: { branch: 'feature/login' } },
      d,
    );
    expect(d.commit).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ expectedBranch: 'feature/login' }),
    );
  });

  it('answers revision 2 callers the new head, and revision 1 callers the handle alone', async () => {
    const d = deps();
    expect(
      await commitWebCoreGit(SESSION, { ...COMMIT, revision: 2 }, d),
    ).toEqual({
      operationId: 'core-op-1',
      kind: 'worker.git.commit',
      status: 'completed',
      headSha: 'c'.repeat(40),
    });
    expect(
      WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS[
        'worker.git.commit'
      ].result.parse(await commitWebCoreGit(SESSION, COMMIT, deps())),
    ).not.toHaveProperty('headSha');
  });

  it('answers a commit Core still runs as running', async () => {
    const d = deps({
      commit: jest
        .fn()
        .mockResolvedValue({ status: 'pending', operationId: 'core-op-9' }),
    });
    expect(await commitWebCoreGit(SESSION, COMMIT, d)).toEqual({
      operationId: 'core-op-9',
      kind: 'worker.git.commit',
      status: 'running',
    });
  });

  it('refuses what the panel does not commit before any read', async () => {
    for (const params of [
      { ...COMMIT, paths: ['a.ts'] },
      { ...COMMIT, amend: true },
      { ...COMMIT, sign: true },
      { ...COMMIT, message: 'x'.repeat(20_001) },
      { ...COMMIT, expectedHeadSha: 'abc1234' },
    ]) {
      const d = deps();
      expect(await outcome(commitWebCoreGit(SESSION, params, d))).toMatchObject(
        { error: { kind: 'capability_unavailable' } },
      );
      expect(d.resolveTarget).not.toHaveBeenCalled();
    }
  });

  it('commits without a message, or a blank one, with the message the panel writes, else its fallback', async () => {
    /** The panel's commit over a mocked Core and GitHub, for what it posts. */
    function panel(generate: CloudGitActionDeps['generateCommitMessage']) {
      const core = {
        getSessionGitChanges: jest.fn().mockResolvedValue({
          files: [
            { filePath: 'src/search.ts', status: 'modified' },
            { filePath: 'src/index.ts', status: 'modified' },
          ],
        }),
        postSessionGitCommit: jest.fn().mockResolvedValue({
          id: 'core-op-1',
          type: 'COMMIT',
          status: 'SUCCEEDED',
          result: { headSha: 'c'.repeat(40) },
          error: null,
        }),
      };
      const actionDeps = {
        core,
        openGitHub: jest.fn().mockResolvedValue({
          get: async (path: string, parse: (body: unknown) => unknown) => {
            if (path !== '/user') throw new Error(`unexpected ${path}`);
            return parse({ login: 'octo', id: 1 });
          },
          send: jest.fn(),
        }),
        generateCommitMessage: jest.fn(generate),
        sleep: jest.fn(),
        now: Date.now,
      } as unknown as CloudGitActionDeps;
      const d = deps({
        commit: jest.fn(
          (target: CloudPullRequestTarget, input: CloudGitActionInput) =>
            runCloudGitAction('commit', target, input, actionDeps),
        ),
        commitMessage: jest.fn((target: CloudPullRequestTarget) =>
          commitMessage(target, {}, actionDeps),
        ),
      });
      const posted = (): unknown =>
        core.postSessionGitCommit.mock.calls[0]?.[3];
      return { d, posted };
    }
    const omitted = { scope: SCOPE, expectedHeadSha: HEAD, ...KEY };
    for (const params of [omitted, { ...COMMIT, message: '  ' }]) {
      const { d, posted } = panel(async () => 'Add search');
      expect(await commitWebCoreGit(SESSION, params, d)).toMatchObject({
        status: 'completed',
      });
      expect(posted()).toMatchObject({ message: 'Add search', all: true });
    }
    // The model gateway fails: the panel's fallback names the changed files.
    const failing = panel((files) =>
      generateCommitMessage(files, () =>
        Promise.reject(new Error('gateway down')),
      ),
    );
    await commitWebCoreGit(SESSION, omitted, failing.d);
    expect(failing.posted()).toMatchObject({ message: 'Update 2 files' });
  });

  it('retries a commit without a message with the message it wrote, after a lost answer', async () => {
    // Outcomes stored per operation and key, a failed run releasing its claim.
    const records = new Map<string, unknown>();
    const withIdempotency = jest.fn(
      async (
        _session: unknown,
        operation: { name: string },
        key: string,
        _params: unknown,
        run: () => Promise<unknown>,
      ) => {
        const id = `${operation.name}:${key}`;
        if (records.has(id)) return records.get(id);
        const outcome = await run();
        records.set(id, outcome);
        return outcome;
      },
    );
    // Core committed, but its answer was lost; the checkout is clean after.
    const commit = jest
      .fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValue({
        status: 'succeeded',
        headSha: 'c'.repeat(40),
        operationId: 'core-op-1',
      });
    const written = jest
      .fn()
      .mockResolvedValueOnce('Add search')
      .mockResolvedValue('Update files');
    const d = deps({
      commit,
      commitMessage: written,
      withIdempotency:
        withIdempotency as unknown as WebCoreGitSyncDeps['withIdempotency'],
    });
    const omitted = { scope: SCOPE, expectedHeadSha: HEAD, ...KEY };
    await expect(commitWebCoreGit(SESSION, omitted, d)).rejects.toThrow();
    expect(await commitWebCoreGit(SESSION, omitted, d)).toMatchObject({
      operationId: 'core-op-1',
    });
    // The same commit both times, under the same Core key.
    expect(commit.mock.calls.map(([, input]) => input.message)).toEqual([
      'Add search',
      'Add search',
    ]);
    expect(commit.mock.calls[1]?.[1].idempotencyKey).toBe(
      commit.mock.calls[0]?.[1].idempotencyKey,
    );
    expect(written).toHaveBeenCalledTimes(1);
  });

  it('maps the panel refusals to the catalog codes', async () => {
    const answer = (error: CloudPullRequestError) =>
      outcome(
        commitWebCoreGit(
          SESSION,
          COMMIT,
          deps({ commit: jest.fn().mockRejectedValue(error) }),
        ),
      );
    expect(
      await answer(new CloudPullRequestError('stale-state')),
    ).toMatchObject({
      error: {
        kind: 'conflict',
        code: 'worker.git.commit.headChanged',
        retry: { kind: 'after_refresh' },
      },
    });
    expect(
      await answer(new CloudPullRequestError('nothing-to-commit')),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'worker.git.commit.nothingToCommit',
      },
    });
    for (const code of ['worktree-busy', 'git-busy'] as const)
      expect(await answer(new CloudPullRequestError(code))).toMatchObject({
        error: { kind: 'failed_precondition', details: { reason: code } },
      });
    expect(
      await answer(new CloudPullRequestError('git-network-unavailable')),
    ).toMatchObject({ error: { kind: 'unavailable' } });
    expect(
      await answer(new CloudPullRequestError('github-needs-reauth')),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        details: { reason: 'github-needs-reauth' },
      },
    });
  });

  it('admits the keyed _meta the wire carries and requires its key', async () => {
    const { handle } = WEB_CORE_GIT_SYNC_OPERATIONS['worker.git.commit'];
    expect(
      await outcome(
        handle({ session: SESSION, params: { ...COMMIT, _meta: {} } }),
      ),
    ).toMatchObject({ error: { kind: 'invalid_argument' } });
  });
});

describe('worker.git.push', () => {
  it("pushes the checked-out branch to origin through the panel's push once GitHub is where the caller saw it", async () => {
    const d = deps();
    expect(await pushWebCoreGit(SESSION, PUSH, d)).toEqual({
      operationId: 'core-op-2',
      kind: 'worker.git.push',
      status: 'completed',
    });
    expect(d.remoteHead).toHaveBeenCalledWith(TARGET, 'feature/login');
    expect(d.push).toHaveBeenCalledWith(TARGET, {
      idempotencyKey: expect.stringMatching(/^webcore-/),
      expectedBranch: 'feature/login',
      expectedHeadSha: HEAD,
      skipSample: true,
    });
    const running = deps({
      push: jest
        .fn()
        .mockResolvedValue({ status: 'pending', operationId: 'core-op-3' }),
    });
    expect(await pushWebCoreGit(SESSION, PUSH, running)).toMatchObject({
      status: 'running',
    });
  });

  it('answers a remote branch that moved, or appeared, as remoteChanged and pushes nothing', async () => {
    for (const [expected, actual] of [
      [REMOTE, 'd'.repeat(40)],
      [null, REMOTE],
      [REMOTE, null],
    ] as const) {
      const d = deps({ remoteHead: jest.fn().mockResolvedValue(actual) });
      expect(
        await outcome(
          pushWebCoreGit(
            SESSION,
            { ...PUSH, expectedRemoteHeadSha: expected },
            d,
          ),
        ),
      ).toMatchObject({
        error: { kind: 'conflict', code: 'worker.git.push.remoteChanged' },
      });
      expect(d.push).not.toHaveBeenCalled();
    }
    // A branch GitHub does not have yet, as the caller expected.
    const first = deps({ remoteHead: jest.fn().mockResolvedValue(null) });
    await pushWebCoreGit(
      SESSION,
      { ...PUSH, expectedRemoteHeadSha: null },
      first,
    );
    expect(first.push).toHaveBeenCalled();
  });

  it("pushes without an expected remote head as the panel does, never reading GitHub's branch", async () => {
    const d = deps({ remoteHead: jest.fn().mockResolvedValue('d'.repeat(40)) });
    const unpinned = {
      scope: SCOPE,
      remote: 'origin',
      branch: 'feature/login',
      expectedLocalHeadSha: HEAD,
      setUpstream: true,
      ...KEY,
    };
    expect(await pushWebCoreGit(SESSION, unpinned, d)).toMatchObject({
      status: 'completed',
    });
    expect(d.remoteHead).not.toHaveBeenCalled();
    expect(d.push).toHaveBeenCalledWith(TARGET, {
      idempotencyKey: expect.stringMatching(/^webcore-/),
      expectedBranch: 'feature/login',
      expectedHeadSha: HEAD,
      skipSample: true,
    });
  });

  it('retries a push Core already ran: GitHub at the pushed head is posted again, for Core to replay', async () => {
    const d = deps({ remoteHead: jest.fn().mockResolvedValue(HEAD) });
    expect(await pushWebCoreGit(SESSION, PUSH, d)).toMatchObject({
      operationId: 'core-op-2',
    });
    expect(d.push).toHaveBeenCalled();
  });

  it("passes the caller's deadline to the panel's action, and answers its refusal as deadline_exceeded", async () => {
    const deadlineAt = '2999-01-01T00:00:00Z';
    const passed = new CloudPullRequestError('cancelled', {
      cause: CLOUD_PULL_REQUEST_DEADLINE_PASSED,
    });
    for (const run of [
      (d: WebCoreGitSyncDeps) =>
        pushWebCoreGit(
          SESSION,
          { ...PUSH, _meta: { idempotencyKey: 'key-1', deadlineAt } },
          d,
        ),
      (d: WebCoreGitSyncDeps) =>
        commitWebCoreGit(
          SESSION,
          { ...COMMIT, _meta: { idempotencyKey: 'key-1', deadlineAt } },
          d,
        ),
    ]) {
      const d = deps({
        push: jest.fn().mockRejectedValue(passed),
        commit: jest.fn().mockRejectedValue(passed),
      });
      expect(await outcome(run(d))).toMatchObject({
        error: {
          kind: 'deadline_exceeded',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      const action = d.push.mock.calls.length > 0 ? d.push : d.commit;
      expect(action).toHaveBeenCalledWith(
        TARGET,
        expect.objectContaining({ deadlineAt: Date.parse(deadlineAt) }),
      );
    }
    // A cancel in Core is still a cancel.
    const cancelled = deps({
      push: jest.fn().mockRejectedValue(new CloudPullRequestError('cancelled')),
    });
    expect(
      await outcome(pushWebCoreGit(SESSION, PUSH, cancelled)),
    ).toMatchObject({ error: { kind: 'cancelled' } });
  });

  it("the panel's push skips its sample when asked and posts nothing past the deadline", async () => {
    const core = {
      getSessionGitStatus: jest.fn(),
      postSessionGitPush: jest.fn(),
    };
    const actionDeps = {
      core,
      openGitHub: jest.fn().mockResolvedValue({
        get: async (path: string, parse: (body: unknown) => unknown) => {
          if (path !== '/repos/acme/app') throw new Error(`unexpected ${path}`);
          return parse({ id: 1001, permissions: { push: true } });
        },
        send: jest.fn(),
      }),
      generateCommitMessage: jest.fn(),
      sleep: jest.fn(),
      now: () => Date.parse('2026-11-04T12:00:00Z'),
    } as unknown as CloudGitActionDeps;
    await expect(
      runCloudGitAction(
        'push',
        TARGET,
        {
          idempotencyKey: 'webcore-key',
          expectedBranch: 'feature/login',
          expectedHeadSha: HEAD,
          skipSample: true,
          deadlineAt: Date.parse('2026-11-04T11:59:59Z'),
        },
        actionDeps,
      ),
    ).rejects.toMatchObject({
      code: 'cancelled',
      cause: CLOUD_PULL_REQUEST_DEADLINE_PASSED,
    });
    expect(core.getSessionGitStatus).not.toHaveBeenCalled();
    expect(core.postSessionGitPush).not.toHaveBeenCalled();
  });

  it("the panel's push checks the deadline again before a lease-conflict retry", async () => {
    const core = {
      getSessionGitStatus: jest.fn(),
      // The first attempt ran nothing: Core's read lease held the checkout.
      postSessionGitPush: jest.fn().mockResolvedValue({
        id: 'core-op-9',
        type: 'PUSH',
        status: 'FAILED',
        result: null,
        error: { code: 'SANDBOX_LEASE_CONFLICT', message: 'busy', details: {} },
      }),
    };
    const deadlineAt = Date.parse('2026-11-04T12:00:00Z');
    const actionDeps = {
      core,
      openGitHub: jest.fn().mockResolvedValue({
        get: async (path: string, parse: (body: unknown) => unknown) => {
          if (path !== '/repos/acme/app') throw new Error(`unexpected ${path}`);
          return parse({ id: 1001, permissions: { push: true } });
        },
        send: jest.fn(),
      }),
      generateCommitMessage: jest.fn(),
      sleep: jest.fn(),
      // Before the deadline at the first send, past it at the retry.
      now: jest
        .fn()
        .mockReturnValueOnce(deadlineAt - 1)
        .mockReturnValue(deadlineAt + 1),
    } as unknown as CloudGitActionDeps;
    await expect(
      runCloudGitAction(
        'push',
        TARGET,
        {
          idempotencyKey: 'webcore-key',
          expectedBranch: 'feature/login',
          expectedHeadSha: HEAD,
          skipSample: true,
          deadlineAt,
        },
        actionDeps,
      ),
    ).rejects.toMatchObject({
      code: 'cancelled',
      cause: CLOUD_PULL_REQUEST_DEADLINE_PASSED,
    });
    expect(core.postSessionGitPush).toHaveBeenCalledTimes(1);
  });

  it('refuses what the panel does not push', async () => {
    for (const params of [
      { ...PUSH, remote: 'upstream' },
      { ...PUSH, setUpstream: false },
      { ...PUSH, setUpstream: undefined },
    ]) {
      const d = deps();
      expect(await outcome(pushWebCoreGit(SESSION, params, d))).toMatchObject({
        error: { kind: 'capability_unavailable' },
      });
      expect(d.resolveTarget).not.toHaveBeenCalled();
    }
    const other = deps();
    expect(
      await outcome(
        pushWebCoreGit(SESSION, { ...PUSH, branch: 'main' }, other),
      ),
    ).toMatchObject({ error: { kind: 'capability_unavailable' } });
    expect(other.remoteHead).not.toHaveBeenCalled();
    expect(other.push).not.toHaveBeenCalled();
  });

  it('answers a rejected push as rejected', async () => {
    for (const code of [
      'push-rejected',
      'push-rejected-workflow',
      'push-rejected-protected-branch',
    ] as const)
      expect(
        await outcome(
          pushWebCoreGit(
            SESSION,
            PUSH,
            deps({
              push: jest
                .fn()
                .mockRejectedValue(new CloudPullRequestError(code)),
            }),
          ),
        ),
      ).toMatchObject({
        error: {
          kind: 'failed_precondition',
          code: 'worker.git.push.rejected',
          details: { reason: code },
        },
      });
  });
});

describe('core.operation.get and cancel of a Git write', () => {
  const AT = new Date('2026-11-04T10:00:00Z');

  function record(status: 'running' | 'completed'): WebCoreOperationRecord {
    return {
      operation: 'worker.git.push',
      key: 'key-1',
      outcome: {
        operationId: 'core-op-2',
        kind: 'worker.git.push',
        status,
        scope: SCOPE,
        binding: { coreSessionId: 'git-session-1', coreRepoId: 'mount-1' },
      },
      createdAt: AT,
      updatedAt: AT,
    };
  }

  function git(
    state: Awaited<ReturnType<WebCoreGitOperationDeps['read']>> = {
      status: 'running',
    },
  ): Mocked<WebCoreGitOperationDeps> {
    return {
      resolveTarget: jest.fn().mockResolvedValue(TARGET),
      read: jest.fn().mockResolvedValue(state),
      cancel: jest.fn().mockResolvedValue(undefined),
    };
  }

  function reads(
    found: WebCoreOperationRecord | null,
    g: WebCoreGitOperationDeps,
  ): WebCoreOperationReads {
    return {
      readRecord: jest.fn().mockResolvedValue(found),
      readWorktree: jest.fn(),
      readRepository: jest.fn(),
      readCombine: jest.fn().mockResolvedValue(null),
      git: g,
      readRun: jest.fn().mockResolvedValue(null),
    };
  }

  const cancelDeps = (
    found: WebCoreOperationRecord | null,
    g: WebCoreGitOperationDeps,
  ) => ({
    readRecord: jest.fn().mockResolvedValue(found),
    git: g,
    combine: {
      findCombine: jest.fn().mockResolvedValue(null),
    } as never,
    cancelRun: jest.fn().mockResolvedValue(null),
  });

  it("re-reads a running one from Core after the owner gate, and maps Core's status", async () => {
    for (const [state, status] of [
      [{ status: 'running' }, 'running'],
      [{ status: 'succeeded' }, 'completed'],
      [{ status: 'cancelled' }, 'cancelled'],
      [
        { status: 'failed', error: new CloudPullRequestError('push-rejected') },
        'failed',
      ],
    ] as const) {
      const g = git(state);
      const { operation } = CoreOperationGetResultSchema.parse(
        await getWebCoreOperation(
          SESSION,
          { operationId: 'core-op-2' },
          reads(record('running'), g),
        ),
      );
      expect(operation).toMatchObject({
        operationId: 'core-op-2',
        kind: 'worker.git.push',
        status,
        scope: SCOPE,
        revision: status === 'running' ? 1 : 2,
      });
      expect(g.resolveTarget).toHaveBeenCalledWith(7, SCOPE);
      expect(g.read).toHaveBeenCalledWith(TARGET, 'core-op-2');
      if (status === 'failed')
        expect(operation.error).toMatchObject({
          code: 'worker.git.push.rejected',
        });
      if (status === 'completed')
        expect(operation.outcome).toEqual({
          operationId: 'core-op-2',
          kind: 'worker.git.push',
          status: 'running',
        });
    }
  });

  it('answers unavailable, never the stale running record, when the gate or Core cannot be read now', async () => {
    for (const g of [
      {
        ...git(),
        read: jest
          .fn()
          .mockRejectedValue(new CloudPullRequestError('git-failed')),
      },
      {
        ...git(),
        resolveTarget: jest
          .fn()
          .mockRejectedValue(new CloudPullRequestError('worktree-busy')),
      },
    ]) {
      expect(
        await outcome(
          getWebCoreOperation(
            SESSION,
            { operationId: 'core-op-2' },
            reads(record('running'), g),
          ),
        ),
      ).toMatchObject({
        error: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    }
  });

  it('follows a running one on the Core session and mount it ran on after recovery replaced them', async () => {
    const recovered: CloudPullRequestTarget = {
      ...TARGET,
      coreSessionId: 'git-session-2',
      repository: { ...TARGET.repository, coreRepoId: 'mount-2' },
    };
    const ranOn = TARGET;
    const g = {
      ...git(),
      resolveTarget: jest.fn().mockResolvedValue(recovered),
    };
    const { operation } = CoreOperationGetResultSchema.parse(
      await getWebCoreOperation(
        SESSION,
        { operationId: 'core-op-2' },
        reads(record('running'), g),
      ),
    );
    expect(operation.status).toBe('running');
    expect(g.read).toHaveBeenCalledWith(ranOn, 'core-op-2');
    const cancelled = await cancelWebCoreOperation(
      SESSION,
      { operationId: 'core-op-2', reason: 'user' },
      cancelDeps(record('running'), g),
    );
    expect(cancelled.outcome).toBe('requested');
    expect(g.cancel).toHaveBeenCalledWith(ranOn, 'core-op-2');
  });

  it('answers a commit Core finished with the head it left in the outcome', async () => {
    const commit: WebCoreOperationRecord = {
      ...record('running'),
      operation: 'worker.git.commit',
      outcome: {
        ...Object(record('running').outcome),
        kind: 'worker.git.commit',
      },
    };
    const { operation } = CoreOperationGetResultSchema.parse(
      await getWebCoreOperation(
        SESSION,
        { operationId: 'core-op-2' },
        reads(commit, git({ status: 'succeeded', headSha: 'c'.repeat(40) })),
      ),
    );
    expect(operation).toMatchObject({
      status: 'completed',
      outcome: { kind: 'worker.git.commit', headSha: 'c'.repeat(40) },
    });
  });

  it('answers a finished one from its record without Core', async () => {
    const g = git();
    const { operation } = await getWebCoreOperation(
      SESSION,
      { operationId: 'core-op-2' },
      reads(record('completed'), g),
    );
    expect(operation.status).toBe('completed');
    expect(g.resolveTarget).not.toHaveBeenCalled();
    expect(g.read).not.toHaveBeenCalled();
  });

  it("answers another user's operation, or a worktree its caller lost, as notFound without Core", async () => {
    const theirs = git();
    expect(
      await outcome(
        getWebCoreOperation(
          SESSION,
          { operationId: 'core-op-2' },
          reads(null, theirs),
        ),
      ),
    ).toMatchObject({ error: { code: 'core.operation.notFound' } });
    expect(
      await outcome(
        cancelWebCoreOperation(
          SESSION,
          { operationId: 'core-op-2', reason: 'Stop' },
          cancelDeps(null, theirs),
        ),
      ),
    ).toMatchObject({ error: { code: 'core.operation.notFound' } });
    for (const call of [theirs.resolveTarget, theirs.read, theirs.cancel])
      expect(call).not.toHaveBeenCalled();

    const lost = {
      ...git(),
      resolveTarget: jest
        .fn()
        .mockRejectedValue(new CloudPullRequestError('not-found')),
    };
    expect(
      await outcome(
        getWebCoreOperation(
          SESSION,
          { operationId: 'core-op-2' },
          reads(record('running'), lost),
        ),
      ),
    ).toMatchObject({ error: { code: 'core.operation.notFound' } });
    expect(
      await outcome(
        cancelWebCoreOperation(
          SESSION,
          { operationId: 'core-op-2', reason: 'Stop' },
          cancelDeps(record('running'), lost),
        ),
      ),
    ).toMatchObject({ error: { code: 'core.operation.notFound' } });
    expect(lost.read).not.toHaveBeenCalled();
    expect(lost.cancel).not.toHaveBeenCalled();
  });

  it('cancels a running one in Core, honouring the revision, and leaves a finished one', async () => {
    const g = git();
    const answer = CoreOperationCancelResultSchema.parse(
      await cancelWebCoreOperation(
        SESSION,
        { operationId: 'core-op-2', reason: 'Stop', expectedRevision: 1 },
        cancelDeps(record('running'), g),
      ),
    );
    expect(answer).toMatchObject({
      outcome: 'requested',
      operation: { status: 'running', cancellation: { reason: 'Stop' } },
    });
    expect(g.cancel).toHaveBeenCalledWith(TARGET, 'core-op-2');

    const stale = git();
    expect(
      await outcome(
        cancelWebCoreOperation(
          SESSION,
          { operationId: 'core-op-2', reason: 'Stop', expectedRevision: 2 },
          cancelDeps(record('running'), stale),
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'conflict',
        code: 'core.operation.revisionConflict',
        details: { reason: 'REVISION_CONFLICT', currentRevision: 1 },
      },
    });
    expect(stale.cancel).not.toHaveBeenCalled();

    const done = git({ status: 'succeeded' });
    expect(
      await cancelWebCoreOperation(
        SESSION,
        { operationId: 'core-op-2', reason: 'Stop' },
        cancelDeps(record('running'), done),
      ),
    ).toMatchObject({
      outcome: 'already-terminal',
      operation: { status: 'completed' },
    });
    expect(done.cancel).not.toHaveBeenCalled();
  });

  /** The still-running refusal, naming Core's operation for get and cancel. */
  const stillRunning = (resource: string) => ({
    ok: false,
    error: {
      kind: 'unavailable',
      message: 'The Git action is still running.',
      details: { reason: 'still_running', operationId: 'core-op-7' },
      retry: { kind: 'after_refresh', resource },
    },
  });

  /**
   * A pull or fetch Core still runs past the call: its still-running refusal
   * names Core's operation, and the record get and cancel follow.
   */
  async function outlived(
    namespace: 'worker.git.pull' | 'worker.git.fetch',
    write: (d: WebCoreGitSyncDeps) => Promise<unknown>,
  ): Promise<WebCoreOperationRecord> {
    const records: WebCoreOperationRecord[] = [];
    const withIdempotency = jest.fn(
      async (
        _session: unknown,
        operation: { name: string },
        key: string,
        _params: unknown,
        run: () => Promise<unknown>,
      ) => {
        const stored = await run();
        records.push({
          operation: operation.name,
          key,
          outcome: stored,
          createdAt: AT,
          updatedAt: AT,
        });
        return stored;
      },
    );
    const pending = jest
      .fn()
      .mockResolvedValue({ status: 'pending', operationId: 'core-op-7' });
    const answer = await outcome(
      write(
        deps({
          pull: pending,
          fetch: pending,
          withIdempotency:
            withIdempotency as unknown as WebCoreGitSyncDeps['withIdempotency'],
        }),
      ),
    );
    expect(answer).toMatchObject(stillRunning(namespace));
    const [recorded] = records;
    if (recorded === undefined) throw new Error('nothing was recorded');
    return recorded;
  }

  it("refuses a pull Core still runs as still running with Core's operation id, which get follows to its outcome", async () => {
    const recorded = await outlived('worker.git.pull', (d) =>
      pullWebCoreGit(SESSION, PULL, d),
    );
    // Recorded under Core's id, with the scope and Core session it ran on.
    expect(recorded).toMatchObject({
      operation: 'worker.git.pull',
      key: 'core-op-7',
      outcome: {
        scope: { ...SCOPE, repoId: 'repo-row-1' },
        binding: { coreSessionId: 'git-session-1', coreRepoId: 'mount-1' },
      },
    });
    for (const [state, status, result] of [
      [{ status: 'running' }, 'running', null],
      [{ status: 'succeeded' }, 'completed', { outcome: 'pulled' }],
      [{ status: 'cancelled' }, 'cancelled', null],
      [
        { status: 'failed', error: new CloudPullRequestError('stale-state') },
        'failed',
        null,
      ],
    ] as const) {
      const g = git(state);
      const { operation } = CoreOperationGetResultSchema.parse(
        await getWebCoreOperation(
          SESSION,
          { operationId: 'core-op-7' },
          reads(recorded, g),
        ),
      );
      expect(operation).toMatchObject({
        operationId: 'core-op-7',
        kind: 'worker.git.pull',
        status,
        outcome: result,
        // Unkeyed: the caller sent no idempotency key.
        receipt: { idempotencyKey: null },
      });
      expect(g.resolveTarget).toHaveBeenCalledWith(7, {
        ...SCOPE,
        repoId: 'repo-row-1',
      });
      expect(g.read).toHaveBeenCalledWith(TARGET, 'core-op-7');
      if (status === 'failed')
        expect(operation.error).toMatchObject({
          kind: 'conflict',
          code: 'worker.git.pull.headChanged',
        });
    }
  });

  it("refuses a fetch Core still runs as still running with Core's operation id, which get follows to its outcome", async () => {
    const recorded = await outlived('worker.git.fetch', (d) =>
      fetchWebCoreGit(SESSION, { scope: SCOPE, prune: false }, d),
    );
    expect(recorded).toMatchObject({
      operation: 'worker.git.fetch',
      key: 'core-op-7',
    });
    for (const [state, status, result] of [
      [{ status: 'running' }, 'running', null],
      [
        { status: 'succeeded' },
        'completed',
        { remote: 'origin', pruned: false },
      ],
    ] as const) {
      const { operation } = CoreOperationGetResultSchema.parse(
        await getWebCoreOperation(
          SESSION,
          { operationId: 'core-op-7' },
          reads(recorded, git(state)),
        ),
      );
      expect(operation).toMatchObject({
        kind: 'worker.git.fetch',
        status,
        outcome: result,
      });
    }
  });

  it('refuses a pull Core still runs as before, naming no operation, when it could not be recorded', async () => {
    const pending = jest
      .fn()
      .mockResolvedValue({ status: 'pending', operationId: 'core-op-7' });
    const withIdempotency = jest.fn(async () => {
      throw new Error('database unavailable');
    });
    const answer = await outcome(
      pullWebCoreGit(
        SESSION,
        PULL,
        deps({
          pull: pending,
          withIdempotency:
            withIdempotency as unknown as WebCoreGitSyncDeps['withIdempotency'],
        }),
      ),
    );
    expect(answer).toEqual({
      ok: false,
      error: expect.objectContaining({
        kind: 'unavailable',
        message: 'The Git action is still running.',
        details: { reason: 'still_running' },
        retry: { kind: 'after_refresh', resource: 'worker.git.pull' },
      }),
    });
  });

  it("cancels a running pull through Core's sandbox command cancel, as the panel's cancel does", async () => {
    const recorded = await outlived('worker.git.pull', (d) =>
      pullWebCoreGit(SESSION, PULL, d),
    );
    const core = {
      getSessionGitOperation: jest.fn().mockResolvedValue({
        id: 'core-op-7',
        sandboxId: 'sandbox-1',
        status: 'RUNNING',
      }),
      cancelSandboxCommand: jest.fn().mockResolvedValue(undefined),
    };
    const g = {
      ...git(),
      cancel: jest.fn((target: CloudPullRequestTarget, operationId: string) =>
        cancelCloudGitOperation(target, operationId, { core }),
      ),
    };
    const answer = CoreOperationCancelResultSchema.parse(
      await cancelWebCoreOperation(
        SESSION,
        { operationId: 'core-op-7', reason: 'Stop' },
        cancelDeps(recorded, g),
      ),
    );
    expect(answer).toMatchObject({
      outcome: 'requested',
      operation: {
        kind: 'worker.git.pull',
        status: 'running',
        cancellation: { reason: 'Stop' },
      },
    });
    expect(core.getSessionGitOperation).toHaveBeenCalledWith(
      'account-1',
      'git-session-1',
      'core-op-7',
      { key: 'cloud', repoId: 'mount-1' },
    );
    expect(core.cancelSandboxCommand).toHaveBeenCalledWith(
      'account-1',
      'sandbox-1',
      'core-op-7',
    );
  });

  it("reads Core's receipt once, without waking, as the operation's state", async () => {
    const receipt = (status: string, error: unknown = null) => ({
      id: 'core-op-2',
      type: 'PUSH',
      status,
      result: null,
      error,
    });
    const getSessionGitOperation = jest.fn();
    const actionDeps = {
      core: { getSessionGitOperation },
    } as unknown as CloudGitActionDeps;
    for (const [core, status] of [
      [receipt('QUEUED'), 'running'],
      [receipt('RUNNING'), 'running'],
      [receipt('SUCCEEDED'), 'succeeded'],
      [receipt('CANCELLED'), 'cancelled'],
      [receipt('TIMED_OUT'), 'failed'],
      [
        receipt('FAILED', {
          code: 'GIT_PUSH_REJECTED',
          message: 'no',
          details: { reason: 'protected_branch' },
        }),
        'failed',
      ],
    ] as const) {
      getSessionGitOperation.mockResolvedValueOnce(core);
      expect(
        await readCloudGitOperation(TARGET, 'core-op-2', actionDeps),
      ).toMatchObject({ status });
    }
    expect(getSessionGitOperation).toHaveBeenCalledWith(
      'account-1',
      'git-session-1',
      'core-op-2',
      { key: 'cloud', repoId: 'mount-1' },
    );
  });
});
