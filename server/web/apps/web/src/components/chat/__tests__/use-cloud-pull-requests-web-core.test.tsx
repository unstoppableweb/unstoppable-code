/** @jest-environment jsdom */

import { act, useEffect, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import type { RemoteControlPrActionPayload } from '@canopy/protocol/remote-control/shell';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import { cloudWorktreeSummary } from '@/lib/web-core/__tests__/outcome';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  buildCloudShellState,
  cloudWorktreeLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import { CloudPullRequestRequestError } from '@/lib/cloud-client/cloud-pull-request-requests';
import {
  useCloudPullRequests,
  type CloudPullRequestsState,
  type UseCloudPullRequestsOptions,
} from '../use-cloud-pull-requests';
import {
  useCloudWorktreeChanges,
  type CloudWorktreeChanges,
} from '../use-cloud-worktree-changes';
import { createCloudCanopyClient } from '@/lib/canopy-client/cloud-canopy-client';
import { WORKER_GIT_DIFF_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';

// The panel hook's refresh, Create PR and Merge (CAN-6093): without a web core
// connection (canopy-web-core-client off) it sends the pr/refresh, pr/create
// and pr/action routes' requests, unchanged; with one it calls
// core.pullRequest.refresh for the project the shell state places the
// worktree in, and core.pullRequest.create and merge on the ids that refresh
// listed, each followed by a refresh, and never a route.

const WORKTREE = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';
const HEAD = 'a'.repeat(40);
const PR_HEAD = 'c'.repeat(40);
const UPDATED = '2026-11-04T10:00:00Z';
const REPOSITORY_ID = `cloudrepo1.${WORKTREE}.repo`;
const PULL_REQUEST_ID = `cloudpr1.${WORKTREE}.repo.12`;

// The route's view: one repository with an open pull request.
const VIEW = {
  status: null,
  git: {
    branch: 'feature/login',
    headSha: HEAD,
    upstream: 'origin/feature/login',
    ahead: 0,
    behind: 0,
    dirty: false,
  },
  actions: {
    busy: false,
    repos: [
      {
        repoId: 'repo-app',
        repoName: 'app',
        headBranch: 'feature/login',
        canCreate: true,
        canMerge: false,
        mergeWarning: false,
      },
    ],
  },
  refreshedAt: '2026-11-12T10:00:00.000Z',
};

const routes: { path: string; method?: string; body?: unknown }[] = [];
/** The git routes' next answers, in order; then settled. */
const routeAnswers: unknown[] = [];
/** The pr/refresh route's next answers, in order; then VIEW. */
const refreshAnswers: unknown[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string, init: RequestInit = {}) => {
    routes.push({ path, method: init.method, body: init.body });
    const answer = path.endsWith('/git/cancel')
      ? { cancelled: true }
      : /\/(pr\/action|git\/push|git\/pull)$/.test(path)
        ? (routeAnswers.shift() ?? { pending: false, view: VIEW })
        : (refreshAnswers.shift() ?? VIEW);
    return Promise.resolve({ ok: true, json: async () => answer });
  },
}));

// Core's revision 2 refresh of the same repository.
const REFRESHED = {
  repositories: [
    {
      repositoryId: REPOSITORY_ID,
      repoId: 'repo-app',
      repoName: 'app',
      available: true,
      pullRequestId: PULL_REQUEST_ID,
      pullRequest: {
        number: 12,
        url: 'https://github.com/acme/app/pull/12',
        state: 'open',
        draft: false,
        title: 'Add login',
        checkStatus: 'passing',
        checks: [],
        reviewDecision: 'approved',
        hasConflicts: false,
        mergeReady: true,
        unresolvedReviewThreadCount: 0,
        revision: Date.parse(UPDATED),
        baseBranch: 'main',
        labels: [],
        commentCount: 0,
        updatedAt: UPDATED,
      },
      baseBranch: 'main',
      headBranch: 'feature/login',
      headSha: HEAD,
      prHeadSha: PR_HEAD,
      dirty: false,
      ahead: 0,
      behind: 0,
      published: true,
      commitsAheadOfBase: true,
      canCreate: false,
      createBlockedReason: 'pr_open',
      canMerge: true,
      mergeWarning: false,
    },
  ],
  refreshedAt: '2026-11-12T10:00:00.000Z',
  checkout: { branch: 'feature/login', upstream: 'origin/feature/login' },
};

// Revision 2 of one repository's comparison.
const DIFFED = {
  files: [
    {
      path: 'src/a.ts',
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 1,
      patch: 'diff --git a/src/a.ts b/src/a.ts\n',
    },
  ],
  truncated: false,
  repoId: 'mount-app',
  headSha: HEAD,
  base: null,
  mergeBaseSha: null,
  filesTruncated: false,
};

const calls: { method: string; params: unknown }[] = [];
/** The web core's next replies by method, in order; else the default. */
const replies: Record<string, unknown[]> = {};
const connection: WebCoreConnection = {
  getSnapshot: () => ({
    state: 'online',
    authorityId: 'web-core-authority',
    generation: 1,
    error: null,
  }),
  subscribe: () => () => undefined,
  signal: new AbortController().signal,
  close: () => Promise.resolve(),
  invoker: {
    request: async (method, params) => {
      calls.push({ method, params });
      const scripted = replies[method]?.shift();
      if (scripted !== undefined) return scripted as never;
      // A create or merge answers its pull request, which the panel ignores.
      return {
        ok: true,
        value:
          method === 'core.pullRequest.refresh'
            ? REFRESHED
            : method === 'worker.git.diff.get'
              ? DIFFED
              : {},
      };
    },
    openStream: () => Promise.reject(new Error('no streams')),
  },
};

const workspace: CloudWorkspaceSummary = {
  externalId: PROJECT,
  name: 'Project',
  description: null,
  color: null,
  coreSandboxId: null,
  createdAtMs: 1,
  retainedChatCount: 0,
  deletionRetentionDays: 30,
  executionKind: 'REPOSITORY',
  worktrees: [
    cloudWorktreeSummary({
      externalId: WORKTREE,
      workspaceId: PROJECT,
      state: 'READY',
    }),
  ],
  chats: [],
};
const shell = buildCloudShellState([workspace], [], {});
const LOCAL_ID = cloudWorktreeLocalId(WORKTREE);
const SCOPE = { workspaceId: PROJECT, worktreeId: WORKTREE };
const READ = { method: 'core.pullRequest.refresh', params: { scope: SCOPE } };
const KEYED = { _meta: { idempotencyKey: expect.any(String) } };
const MERGE: RemoteControlPrActionPayload = {
  workspaceLocalId: 'unused',
  worktreeLocalId: LOCAL_ID,
  action: 'merge',
  expectedPrNumber: 12,
  expectedBaseBranch: 'main',
  expectedHeadBranch: 'feature/login',
  expectedHeadSha: PR_HEAD,
};

const stateRef: { current: CloudPullRequestsState | null } = { current: null };
function Harness({
  options,
}: {
  readonly options: UseCloudPullRequestsOptions;
}): JSX.Element | null {
  const state = useCloudPullRequests(options);
  useEffect(() => {
    stateRef.current = state;
  });
  return null;
}

type Port = NonNullable<CloudPullRequestsState['port']>;

/** Mounts the hook and runs `steps` against its port. */
async function withPort(
  webCore: WebCoreConnection | null,
  steps: (port: Port) => Promise<void>,
  sleep: (ms: number) => Promise<void> = async () => undefined,
): Promise<void> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => {
      root.render(
        <Harness
          options={{
            enabled: true,
            webCore: { current: webCore },
            readShell: () => shell,
            sleep,
          }}
        />,
      );
    });
    const port = stateRef.current?.port;
    if (port === undefined) throw new Error('no port');
    await act(() => steps(port));
  } finally {
    await act(async () => root.unmount());
  }
}

const refresh = (port: Port): Promise<void> =>
  port.refresh(CHAT, LOCAL_ID).catch(() => undefined);

beforeEach(() => {
  routes.length = 0;
  calls.length = 0;
  routeAnswers.length = 0;
  refreshAnswers.length = 0;
  for (const method of Object.keys(replies)) delete replies[method];
});

it('refreshes over the pr/refresh route, unchanged, without a connection', async () => {
  await withPort(null, refresh);
  expect(routes).toEqual([
    {
      path: `/cloud/chats/${CHAT}/pr/refresh`,
      method: 'POST',
      body: '{}',
    },
  ]);
  expect(calls).toEqual([]);
});

it("refreshes over core.pullRequest.refresh for the shell's project with one", async () => {
  await withPort(connection, refresh);
  expect(calls).toEqual([READ]);
  expect(routes).toEqual([]);
});

it('creates over the pr/create route, unchanged, without a connection', async () => {
  await withPort(null, async (port) => {
    await refresh(port);
    await port.create(CHAT, LOCAL_ID, { expectedBaseBranch: 'main' });
  });
  expect(routes.slice(1)).toEqual([
    {
      path: `/cloud/chats/${CHAT}/pr/create`,
      method: 'POST',
      body: JSON.stringify({
        expectedBaseBranch: 'main',
        expectedHeadBranch: 'feature/login',
        expectedHeadSha: HEAD,
      }),
    },
    { path: `/cloud/chats/${CHAT}/pr/refresh`, method: 'POST', body: '{}' },
  ]);
  expect(calls).toEqual([]);
});

it('merges over the pr/action route, unchanged, without a connection', async () => {
  await withPort(null, (port) => port.action(CHAT, LOCAL_ID, MERGE));
  expect(routes).toEqual([
    {
      path: `/cloud/chats/${CHAT}/pr/action`,
      method: 'POST',
      body: JSON.stringify({
        action: 'merge',
        expectedPrNumber: 12,
        expectedBaseBranch: 'main',
        expectedHeadBranch: 'feature/login',
        expectedHeadSha: PR_HEAD,
      }),
    },
  ]);
  expect(calls).toEqual([]);
});

it('creates over core.pullRequest.create on the repository the refresh listed, then refreshes', async () => {
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.create(CHAT, LOCAL_ID, { expectedBaseBranch: 'main' });
  });
  expect(calls).toEqual([
    READ,
    {
      method: 'core.pullRequest.create',
      params: {
        integrationId: 'github',
        repositoryId: REPOSITORY_ID,
        baseBranch: 'main',
        headBranch: 'feature/login',
        expectedHeadSha: HEAD,
        draft: false,
        ...KEYED,
      },
    },
    // The create's answer, then the read every create is followed by.
    READ,
    READ,
  ]);
  expect(routes).toEqual([]);
});

const MERGED = {
  method: 'core.pullRequest.merge',
  params: {
    pullRequestId: PULL_REQUEST_ID,
    expectedRevision: Date.parse(UPDATED),
    expectedHeadSha: PR_HEAD,
    expectedBaseBranch: 'main',
    expectedHeadBranch: 'feature/login',
    ...KEYED,
  },
};

it('merges over core.pullRequest.merge at the revision read just before it, then refreshes', async () => {
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, MERGE);
  });
  expect(calls).toEqual([READ, READ, MERGED, READ]);
  expect(stateRef.current?.actionStates[LOCAL_ID]).toMatchObject({
    pendingPayload: null,
    operationId: null,
    error: null,
  });
  expect(routes).toEqual([]);
});

it('refreshes over the web core first when no refresh has listed the ids yet', async () => {
  await withPort(connection, (port) => port.action(CHAT, LOCAL_ID, MERGE));
  expect(calls).toEqual([READ, READ, MERGED, READ]);
  expect(routes).toEqual([]);
});

// Push and Pull (CAN-6093 slice 3): without a connection the git/push,
// git/pull and git/cancel routes, unchanged; with one worker.git.push and
// pull, a running step followed by core.operation.get and cancelled by
// core.operation.cancel, and never a route.
const action = (name: 'push' | 'pull'): RemoteControlPrActionPayload => ({
  workspaceLocalId: 'unused',
  worktreeLocalId: LOCAL_ID,
  action: name,
});
const ROUTE_BODY = {
  idempotencyKey: expect.any(String),
  expectedBranch: 'feature/login',
  expectedHeadSha: HEAD,
};
const sentRoutes = () =>
  routes.map(({ path, body }) => ({
    path,
    body: typeof body === 'string' ? JSON.parse(body) : body,
  }));
const PUSHED = {
  method: 'worker.git.push',
  params: {
    scope: SCOPE,
    remote: 'origin',
    branch: 'feature/login',
    expectedLocalHeadSha: HEAD,
    setUpstream: true,
    ...KEYED,
  },
};
const PULLED = {
  method: 'worker.git.pull',
  params: {
    scope: SCOPE,
    branch: 'feature/login',
    strategy: 'fast-forward',
    expected: { branch: 'feature/login' },
    expectedHeadSha: HEAD,
  },
};
const operation = (status: string) => ({
  ok: true,
  value: {
    operation: {
      operationId: 'op-1',
      kind: 'worker.git.push',
      status,
      revision: 1,
      parentOperationId: null,
      rootOperationId: 'op-1',
      authorityId: 'web-core-authority',
      executionTargetId: null,
      runtimeDelegationId: null,
      scope: SCOPE,
      origin: { kind: 'client', sourceId: 'principal' },
      owner: { kind: 'principal', id: 'principal' },
      receipt: {
        idempotencyKey: 'key',
        acceptedAt: UPDATED,
        outcome: 'recorded',
      },
      createdAt: UPDATED,
      updatedAt: UPDATED,
      completedAt: status === 'running' ? null : UPDATED,
      progress: null,
      outcome: null,
      error: null,
      cancellation: null,
      restart: null,
    },
  },
});
const FOLLOWED = {
  method: 'core.operation.get',
  params: { operationId: 'op-1' },
};

it('pushes, pulls and cancels over the git routes, unchanged, without a connection', async () => {
  await withPort(null, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, action('push'));
    await port.action(CHAT, LOCAL_ID, action('pull'));
  });
  routeAnswers.push({ pending: true, operationId: 'op-1', view: null });
  await withPort(
    null,
    async (port) => {
      await refresh(port);
      await port.action(CHAT, LOCAL_ID, action('push'));
    },
    () =>
      stateRef.current!.port!.action(CHAT, LOCAL_ID, {
        ...action('push'),
        action: 'cancel',
      }),
  );
  const refreshRoute = { path: `/cloud/chats/${CHAT}/pr/refresh`, body: {} };
  expect(sentRoutes()).toEqual([
    refreshRoute,
    { path: `/cloud/chats/${CHAT}/git/push`, body: ROUTE_BODY },
    { path: `/cloud/chats/${CHAT}/git/pull`, body: ROUTE_BODY },
    refreshRoute,
    { path: `/cloud/chats/${CHAT}/git/push`, body: ROUTE_BODY },
    { path: `/cloud/chats/${CHAT}/git/cancel`, body: { operationId: 'op-1' } },
    // A cancelled action reads the row again.
    refreshRoute,
  ]);
  expect(calls).toEqual([]);
});

it('pushes over worker.git.push with the click key, following a running push through core.operation.get', async () => {
  replies['worker.git.push'] = [
    {
      ok: true,
      value: {
        operationId: 'op-1',
        kind: 'worker.git.push',
        status: 'running',
      },
    },
  ];
  replies['core.operation.get'] = [
    operation('running'),
    operation('completed'),
  ];
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, action('push'));
  });
  expect(calls).toEqual([READ, PUSHED, FOLLOWED, FOLLOWED, READ]);
  expect(stateRef.current?.actionStates[LOCAL_ID]).toMatchObject({
    pendingPayload: null,
    operationId: null,
    error: null,
  });
  expect(routes).toEqual([]);
});

// The route waits on Core at each resend (about 15 s), so its 40 resends
// follow a push for about 12 minutes; core.operation.get answers at once.
it('follows a long push over core.operation.get as long as the route follows one', async () => {
  replies['worker.git.push'] = [
    {
      ok: true,
      value: {
        operationId: 'op-1',
        kind: 'worker.git.push',
        status: 'running',
      },
    },
  ];
  replies['core.operation.get'] = [
    ...Array.from({ length: 60 }, () => operation('running')),
    operation('completed'),
  ];
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, action('push'));
  });
  expect(
    calls.filter((call) => call.method === 'core.operation.get'),
  ).toHaveLength(61);
  expect(stateRef.current?.actionStates[LOCAL_ID]).toMatchObject({
    pendingPayload: null,
    error: null,
  });
});

it('pulls over worker.git.pull, following one still running by the id its refusal names', async () => {
  replies['worker.git.pull'] = [
    {
      ok: false,
      error: {
        kind: 'unavailable',
        message: 'The Git action is still running.',
        details: { reason: 'still_running', operationId: 'op-1' },
        retry: { kind: 'after_refresh', resource: 'worker.git.pull' },
      },
    },
  ];
  replies['core.operation.get'] = [operation('completed')];
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, action('pull'));
  });
  expect(calls).toEqual([READ, PULLED, FOLLOWED, READ]);
  expect(routes).toEqual([]);
});

it("answers a pull conflict as the route's moved state", async () => {
  replies['worker.git.pull'] = [
    { ok: true, value: { outcome: 'conflict', conflict: 'rebase' } },
  ];
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, action('pull')).catch(() => undefined);
  });
  expect(stateRef.current?.actionStates[LOCAL_ID]?.error).toBe(
    new CloudPullRequestRequestError('stale-state', null).message,
  );
  expect(routes).toEqual([]);
});

it('cancels a running push over core.operation.cancel', async () => {
  replies['worker.git.push'] = [
    {
      ok: true,
      value: {
        operationId: 'op-1',
        kind: 'worker.git.push',
        status: 'running',
      },
    },
  ];
  await withPort(
    connection,
    async (port) => {
      await refresh(port);
      await port.action(CHAT, LOCAL_ID, action('push'));
    },
    () =>
      stateRef.current!.port!.action(CHAT, LOCAL_ID, {
        ...action('push'),
        action: 'cancel',
      }),
  );
  expect(calls).toEqual([
    READ,
    PUSHED,
    {
      method: 'core.operation.cancel',
      params: { operationId: 'op-1', reason: expect.any(String) },
    },
    READ,
  ]);
  expect(stateRef.current?.actionStates[LOCAL_ID]).toMatchObject({
    pendingPayload: null,
    error: null,
  });
  expect(routes).toEqual([]);
});

// Commit, Commit & Push, Pull, Commit & Push and Create PR (CAN-6093 slice
// 4): with a connection that advertises worker.git.commit revision 2, the
// pr/action chains run as worker.git.pull, commit and push, each pinned to
// the head the step before it left, then core.pullRequest.create for Create
// PR, and never a route; without one, or without the revision, the
// pr/action route as before.
const ADVERTISED: WebCoreConnection = {
  ...connection,
  schemaRevision: (method) => (method === 'worker.git.commit' ? 2 : 1),
};
const COMMITTED_HEAD = 'e'.repeat(40);
const commitAction = (
  overrides: {
    readonly push?: boolean;
    readonly pullFirst?: boolean;
    readonly commitMessage?: string;
  } = {},
): RemoteControlPrActionPayload => ({
  workspaceLocalId: 'unused',
  worktreeLocalId: LOCAL_ID,
  action: 'commit',
  ...overrides,
});
const CREATE_AUTO: RemoteControlPrActionPayload = {
  workspaceLocalId: 'unused',
  worktreeLocalId: LOCAL_ID,
  action: 'create_auto',
  expectedBaseBranch: 'main',
  expectedHeadBranch: 'feature/login',
};
const handle = (kind: string, status: string, headSha?: string) => ({
  ok: true,
  value: {
    operationId: 'op-1',
    kind,
    status,
    ...(headSha === undefined ? {} : { headSha }),
  },
});
const COMMITTED = {
  method: 'worker.git.commit',
  // The branch the panel showed, which Core holds the commit to.
  params: {
    scope: SCOPE,
    expectedHeadSha: HEAD,
    expected: { branch: 'feature/login' },
    ...KEYED,
  },
};
const pushedAt = (head: string) => ({
  ...PUSHED,
  params: { ...PUSHED.params, expectedLocalHeadSha: head },
});
const created = (head: string) => ({
  method: 'core.pullRequest.create',
  params: {
    integrationId: 'github',
    repositoryId: REPOSITORY_ID,
    baseBranch: 'main',
    headBranch: 'feature/login',
    expectedHeadSha: head,
    draft: false,
    ...KEYED,
  },
});
/** Core's refresh of the worktree with `row` over the shown repository. */
const refreshed = (row: Record<string, unknown>) => ({
  ok: true,
  value: {
    ...REFRESHED,
    repositories: [{ ...REFRESHED.repositories[0], ...row }],
  },
});

it('commits and creates over the pr/action route, unchanged, without a connection or the commit revision', async () => {
  for (const webCore of [null, connection]) {
    routes.length = 0;
    calls.length = 0;
    await withPort(webCore, async (port) => {
      await refresh(port);
      await port.action(
        CHAT,
        LOCAL_ID,
        commitAction({ push: true, pullFirst: true, commitMessage: 'Fix' }),
      );
      await port.action(CHAT, LOCAL_ID, CREATE_AUTO);
    });
    expect(
      sentRoutes().filter(({ path }) => path.endsWith('/pr/action')),
    ).toEqual([
      {
        path: `/cloud/chats/${CHAT}/pr/action`,
        body: {
          action: 'commit',
          ...ROUTE_BODY,
          push: true,
          pullFirst: true,
          message: 'Fix',
        },
      },
      {
        path: `/cloud/chats/${CHAT}/pr/action`,
        body: {
          action: 'create_auto',
          idempotencyKey: expect.any(String),
          expectedBaseBranch: 'main',
          expectedHeadBranch: 'feature/login',
          expectedHeadSha: HEAD,
        },
      },
    ]);
    expect(
      calls.filter(({ method }) => method !== 'core.pullRequest.refresh'),
    ).toEqual([]);
  }
});

it('runs Pull, Commit & Push as worker.git.pull, commit and push, each at the head the step before it left', async () => {
  replies['worker.git.pull'] = [{ ok: true, value: { outcome: 'pulled' } }];
  replies['worker.git.commit'] = [
    handle('worker.git.commit', 'completed', COMMITTED_HEAD),
  ];
  replies['worker.git.push'] = [handle('worker.git.push', 'completed')];
  await withPort(ADVERTISED, async (port) => {
    await refresh(port);
    await port.action(
      CHAT,
      LOCAL_ID,
      commitAction({ push: true, pullFirst: true, commitMessage: 'Fix' }),
    );
  });
  expect(calls).toEqual([
    READ,
    PULLED,
    // The head the pull left.
    READ,
    {
      ...COMMITTED,
      params: { ...COMMITTED.params, message: 'Fix' },
    },
    pushedAt(COMMITTED_HEAD),
    READ,
  ]);
  expect(stateRef.current?.actionStates[LOCAL_ID]).toMatchObject({
    pendingPayload: null,
    error: null,
  });
  expect(routes).toEqual([]);
});

it('commits without a message, following a running commit through core.operation.get', async () => {
  replies['worker.git.commit'] = [handle('worker.git.commit', 'running')];
  replies['worker.git.push'] = [handle('worker.git.push', 'completed')];
  replies['core.operation.get'] = [
    {
      ok: true,
      value: {
        operation: {
          ...operation('completed').value.operation,
          kind: 'worker.git.commit',
          outcome: {
            operationId: 'op-1',
            kind: 'worker.git.commit',
            status: 'running',
            headSha: COMMITTED_HEAD,
          },
        },
      },
    },
  ];
  await withPort(ADVERTISED, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, commitAction({ push: true }));
  });
  expect(calls).toEqual([
    READ,
    COMMITTED,
    FOLLOWED,
    pushedAt(COMMITTED_HEAD),
    READ,
  ]);
  expect(routes).toEqual([]);
});

it('cancels a running commit over core.operation.cancel and starts no push', async () => {
  replies['worker.git.commit'] = [handle('worker.git.commit', 'running')];
  await withPort(
    ADVERTISED,
    async (port) => {
      await refresh(port);
      await port.action(CHAT, LOCAL_ID, commitAction({ push: true }));
    },
    () =>
      stateRef.current!.port!.action(CHAT, LOCAL_ID, {
        ...commitAction(),
        action: 'cancel',
      }),
  );
  expect(calls).toEqual([
    READ,
    COMMITTED,
    {
      method: 'core.operation.cancel',
      params: { operationId: 'op-1', reason: expect.any(String) },
    },
    READ,
  ]);
  expect(routes).toEqual([]);
});

it('creates a pull request for a clean, published worktree over core.pullRequest.create alone', async () => {
  await withPort(ADVERTISED, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, CREATE_AUTO);
  });
  // The shown read, the read the steps are decided from, the read the
  // create names its repository from, and the create's answer.
  expect(calls).toEqual([READ, READ, READ, created(HEAD), READ]);
  expect(routes).toEqual([]);
});

it('commits and pushes a dirty worktree before creating its pull request, never calling pr/action', async () => {
  replies['core.pullRequest.refresh'] = [
    { ok: true, value: REFRESHED },
    refreshed({ dirty: true }),
  ];
  replies['worker.git.commit'] = [
    handle('worker.git.commit', 'completed', COMMITTED_HEAD),
  ];
  replies['worker.git.push'] = [handle('worker.git.push', 'completed')];
  await withPort(ADVERTISED, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, CREATE_AUTO);
  });
  expect(calls).toEqual([
    READ,
    READ,
    COMMITTED,
    pushedAt(COMMITTED_HEAD),
    READ,
    created(COMMITTED_HEAD),
    READ,
  ]);
  expect(routes).toEqual([]);
});

// The Changed files lists and diff (CAN-6093 slice 5): without a connection,
// or on one that does not advertise worker.git.diff.get revision 2, they
// keep the git/changes and git/diff routes, unchanged; with one that does,
// they are worker.git.diff.get on the ids the pull request refresh listed.
// Align base (CAN-6093): without a connection the pr/action route,
// unchanged; with one worker.git.fetch, a fetch still running followed by
// core.operation.get, then core.pullRequest.alignBase on the repository the
// refresh listed, whose refreshed worktree is the answer.
const ALIGN: RemoteControlPrActionPayload = {
  workspaceLocalId: 'unused',
  worktreeLocalId: LOCAL_ID,
  action: 'update_base_branch',
  baseBranch: 'release',
};
const FETCHED = {
  method: 'worker.git.fetch',
  params: { scope: SCOPE, prune: false },
};
const ALIGNED = {
  method: 'core.pullRequest.alignBase',
  params: {
    repositoryId: REPOSITORY_ID,
    expectedPrNumber: 12,
    baseBranch: 'release',
    ...KEYED,
  },
};
const alignedTo = (baseBranch: string) => ({
  ok: true,
  value: {
    refresh: {
      ...REFRESHED,
      repositories: REFRESHED.repositories.map((row) => ({
        ...row,
        baseBranch,
      })),
    },
  },
});

it('aligns the base over the pr/action route, unchanged, without a connection', async () => {
  // The route's refresh shows the pull request the alignment names.
  refreshAnswers.push({
    ...VIEW,
    status: { worktreeLocalId: LOCAL_ID, number: 12, baseBranch: 'release' },
  });
  await withPort(null, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, ALIGN);
  });
  expect(sentRoutes()).toEqual([
    { path: `/cloud/chats/${CHAT}/pr/refresh`, body: {} },
    {
      path: `/cloud/chats/${CHAT}/pr/action`,
      body: {
        action: 'update_base_branch',
        idempotencyKey: expect.any(String),
        expectedPrNumber: 12,
        baseBranch: 'release',
      },
    },
  ]);
  expect(calls).toEqual([]);
});

it('aligns the base over worker.git.fetch, then core.pullRequest.alignBase on the repository the refresh listed', async () => {
  replies['core.pullRequest.alignBase'] = [alignedTo('release')];
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, ALIGN);
  });
  // The alignment answers the refreshed worktree: no read after it.
  expect(calls).toEqual([READ, FETCHED, ALIGNED]);
  expect(stateRef.current?.actionStates[LOCAL_ID]).toMatchObject({
    pendingPayload: null,
    operationId: null,
    error: null,
  });
  expect(routes).toEqual([]);
});

it('follows a fetch still running by the id its refusal names, then aligns', async () => {
  replies['worker.git.fetch'] = [
    {
      ok: false,
      error: {
        kind: 'unavailable',
        message: 'The Git action is still running.',
        details: { reason: 'still_running', operationId: 'op-1' },
        retry: { kind: 'after_refresh', resource: 'worker.git.fetch' },
      },
    },
  ];
  replies['core.operation.get'] = [operation('completed')];
  replies['core.pullRequest.alignBase'] = [alignedTo('release')];
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, ALIGN);
  });
  expect(calls).toEqual([READ, FETCHED, FOLLOWED, ALIGNED]);
  expect(routes).toEqual([]);
});

it("answers a pull request that moved by the fetch as the route's moved state", async () => {
  replies['core.pullRequest.alignBase'] = [
    {
      ok: false,
      error: {
        kind: 'conflict',
        code: 'core.pullRequest.alignBase.baseMismatch',
        message: 'The pull request is not open on the expected base.',
        details: { reason: 'cloud_refused', cloudCode: 'stale-state' },
        retry: { kind: 'after_refresh', resource: 'core.pullRequest.get' },
      },
    },
  ];
  await withPort(connection, async (port) => {
    await refresh(port);
    await port.action(CHAT, LOCAL_ID, ALIGN).catch(() => undefined);
  });
  expect(calls.slice(0, 3)).toEqual([READ, FETCHED, ALIGNED]);
  expect(stateRef.current?.actionStates[LOCAL_ID]?.error).toBe(
    new CloudPullRequestRequestError('stale-state', null).message,
  );
  expect(routes).toEqual([]);
});

describe('the Changed files lists and diff', () => {
  const gitShell = buildCloudShellState(
    [
      {
        ...workspace,
        chats: [
          {
            externalId: CHAT,
            title: 'Task',
            taskChatExternalId: null,
            worktreeId: WORKTREE,
            modelDefinitionId: null,
            thinkingLevel: null,
            coreAgentSessionId: 'session-chat',
            createdAtMs: 1,
          },
        ],
      },
    ],
    [],
    {},
  );
  const advertising: WebCoreConnection = {
    ...connection,
    schemaRevision: (method) =>
      method === 'worker.git.diff.get' ? WORKER_GIT_DIFF_SCHEMA_REVISION : 1,
  };
  const hooks: {
    current: {
      pr: CloudPullRequestsState;
      changes: CloudWorktreeChanges;
    } | null;
  } = { current: null };
  function GitHarness({
    webCore,
  }: {
    readonly webCore: WebCoreConnection | null;
  }): JSX.Element | null {
    const pr = useCloudPullRequests({
      enabled: true,
      webCore: { current: webCore },
      readShell: () => gitShell,
      sleep: async () => undefined,
    });
    const changes = useCloudWorktreeChanges({
      enabled: true,
      readShell: () => gitShell,
      webCoreGit: pr.webCoreGit,
    });
    useEffect(() => {
      hooks.current = { pr, changes };
    });
    return null;
  }

  /** Refreshes the lists, then reads a diff through the cloud client. */
  async function read(webCore: WebCoreConnection | null): Promise<void> {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => {
        root.render(<GitHarness webCore={webCore} />);
      });
      const mounted = hooks.current;
      if (mounted === null) throw new Error('not mounted');
      await act(() => mounted.changes.refreshWorktreeChanges(LOCAL_ID));
      const client = createCloudCanopyClient({
        shellState: gitShell,
        cloudChangedFilesEnabled: true,
        webCoreGit: mounted.pr.webCoreGit,
      });
      await act(() =>
        client
          .query('diff.read', {
            workspaceId: gitShell.worktrees[0]!.workspaceLocalId,
            worktreeId: LOCAL_ID,
            // The id the list showed for the file.
            repoId: 'mount-app',
            path: 'src/a.ts',
            source: 'uncommitted',
          })
          .then(
            () => undefined,
            () => undefined,
          ),
      );
    } finally {
      await act(async () => root.unmount());
    }
  }

  const ROUTES = [
    `/cloud/chats/${CHAT}/git/changes?scope=uncommitted&wake=false`,
    `/cloud/chats/${CHAT}/git/changes?scope=committed&wake=false`,
    `/cloud/chats/${CHAT}/git/diff?scope=uncommitted&wake=false&repoId=mount-app&path=src%2Fa.ts`,
    `/cloud/chats/${CHAT}/git/changes?scope=uncommitted&wake=false&repoId=mount-app`,
  ];

  it('reads over the git/changes and git/diff routes, unchanged, without a connection', async () => {
    await read(null);
    expect(routes.map(({ path }) => path)).toEqual(ROUTES);
    expect(calls).toEqual([]);
  });

  it('keeps the routes on a connection without worker.git.diff.get revision 2', async () => {
    await read(connection);
    expect(routes.map(({ path }) => path)).toEqual(ROUTES);
    expect(calls).toEqual([]);
  });

  it('reads over worker.git.diff.get on the ids the refresh listed, with no git route', async () => {
    await read(advertising);
    expect(routes).toEqual([]);
    const listed = { scope: SCOPE, repoId: 'repo-app' };
    expect(calls).toEqual([
      READ,
      {
        method: 'worker.git.diff.get',
        params: { ...listed, base: 'HEAD', head: 'WORKTREE' },
      },
      { method: 'worker.git.diff.get', params: { ...listed, head: 'HEAD' } },
      // The diff names the repository the list showed, and reads its roster.
      {
        method: 'worker.git.diff.get',
        params: {
          ...listed,
          repoId: 'mount-app',
          base: 'HEAD',
          head: 'WORKTREE',
          paths: ['src/a.ts'],
        },
      },
      {
        method: 'worker.git.diff.get',
        params: {
          ...listed,
          repoId: 'mount-app',
          base: 'HEAD',
          head: 'WORKTREE',
        },
      },
    ]);
    expect(hooks.current?.changes.changedFiles[LOCAL_ID]?.uncommitted).toEqual([
      expect.objectContaining({ filePath: 'src/a.ts', insertions: 3 }),
    ]);
  });
});
