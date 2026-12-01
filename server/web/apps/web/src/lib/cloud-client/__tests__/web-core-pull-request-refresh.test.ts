// The cloud pull request panel's refresh, Create PR and Merge over the web
// core (CAN-6093): with a web core connection (canopy-web-core-client on) the
// browser calls core.pullRequest.refresh, create and merge on the real
// browser connection against a test web core serving the real handlers, and
// maps the refresh's revision 2 result back to the JSON body POST
// /api/cloud/chats/[chatId]/pr/refresh answers (a create or merge answers the
// refresh that follows it, as pr/create and pr/action do), and refusals to
// the route's error, copy and rate-limit reset. Both run the panel's
// services over one set of GitHub, Core and store fakes. Without a
// connection the panel sends the route's request, byte for byte as before.

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The cloud surface gate every `/api/cloud` route passes first: open.
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({
    ok: true,
    user: { id: 7, isAnonymous: false },
  }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/cloud/cloud-git-enabled', () => ({
  isCloudGitEnabled: () => true,
}));
// The owner's target: the route finds it by chat, the operation by worktree.
const mockTarget: { current: unknown; failure: unknown } = {
  current: null,
  failure: null,
};
jest.mock('@/lib/cloud/cloud-pull-request-target', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-pull-request-target'),
  resolveCloudPullRequestTargets: async () => {
    if (mockTarget.failure !== null) throw mockTarget.failure;
    return [{ ...(mockTarget.current as object), chatId: 'chat-row' }];
  },
  resolveCloudPullRequestSweepTarget: async () => mockTarget.current,
  resolveCloudPullRequestTarget: async () => {
    if (mockTarget.failure !== null) throw mockTarget.failure;
    return { ...(mockTarget.current as object), chatId: 'chat-row' };
  },
  resolveCloudPullRequestWorktreeTarget: async (
    userId: number,
    worktreeId: string,
    selector: unknown,
  ) => {
    if (mockTarget.failure !== null) throw mockTarget.failure;
    expect([userId, worktreeId]).toEqual([
      7,
      '11111111-1111-4111-8111-111111111111',
    ]);
    // The refresh names the worktree; create and merge their repository;
    // a git write its checkout, and its recorded operation the row it ran on.
    expect([
      {
        workspaceId: '22222222-2222-4222-8222-222222222222',
        everyRepository: true,
      },
      '44444444-4444-4444-8444-444444444444',
      { workspaceId: '22222222-2222-4222-8222-222222222222' },
      {
        workspaceId: '22222222-2222-4222-8222-222222222222',
        repoId: '44444444-4444-4444-8444-444444444444',
      },
    ]).toContainEqual(selector);
    return mockTarget.current;
  },
}));
// The panel's services, run over this file's GitHub, Core and store fakes.
const mockPanel: { deps: unknown; failure: unknown } = {
  deps: null,
  failure: null,
};
jest.mock('@/lib/cloud/cloud-pull-requests', () => {
  const actual = jest.requireActual('@/lib/cloud/cloud-pull-requests');
  return {
    ...actual,
    refreshCloudPullRequest: async (target: unknown) => {
      if (mockPanel.failure !== null) throw mockPanel.failure;
      return actual.refreshCloudPullRequest(target, mockPanel.deps);
    },
    createCloudPullRequest: (target: unknown, expected: unknown) =>
      actual.createCloudPullRequest(target, expected, mockPanel.deps),
    readCloudPullRequestBranch: (target: unknown) =>
      actual.readCloudPullRequestBranch(target, mockPanel.deps),
  };
});
// The merge and the operations open this file's GitHub.
jest.mock('@/lib/github/user-client', () => ({
  ...jest.requireActual('@/lib/github/user-client'),
  openGitHubUserClient: async () => ({ client }),
}));
// Keys are the operations' own concern (their goldens): each call runs once,
// and what it stored is what core.operation.get and cancel find by its id.
const mockRecords: {
  operation: string;
  key: string;
  outcome: unknown;
  createdAt: Date;
  updatedAt: Date;
}[] = [];
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    operation: { name: string },
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => {
    const outcome = await run();
    const at = new Date('2026-11-12T10:00:00.000Z');
    mockRecords.push({
      operation: operation.name,
      key,
      outcome,
      createdAt: at,
      updatedAt: at,
    });
    return outcome;
  },
  readWebCoreOperationRecord: async (
    _principal: string,
    operationId: string,
    operations: readonly string[],
  ) =>
    mockRecords.find(
      (record) =>
        operations.includes(record.operation) &&
        Reflect.get(Object(record.outcome), 'operationId') === operationId,
    ) ?? null,
}));
// Core's git API, behind both the routes' and the operations' git actions,
// which poll it on this file's clock.
const mockGit: { core: unknown; clock: number } = { core: null, clock: 0 };
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => mockGit.core,
}));
jest.mock('@/lib/cloud/cloud-worktree-git-actions', () => {
  const actual = jest.requireActual('@/lib/cloud/cloud-worktree-git-actions');
  const deps = () => ({
    ...actual.defaultCloudGitActionDeps(),
    now: () => mockGit.clock,
    sleep: async (ms: number) => {
      mockGit.clock += ms;
    },
    // The message both commits write for an absent one (CAN-6115).
    generateCommitMessage: async () => 'Add search form',
  });
  return {
    ...actual,
    commitMessage: (target: unknown, input: unknown) =>
      actual.commitMessage(target, input, deps()),
    runCloudGitAction: (kind: unknown, target: unknown, input: unknown) =>
      actual.runCloudGitAction(kind, target, input, deps()),
    readCloudGitOperation: (target: unknown, operationId: unknown) =>
      actual.readCloudGitOperation(target, operationId, deps()),
  };
});

// The Changed files routes read through the chat's session, which the
// owner's worktree row backs; the operation through the worktree's own.
jest.mock('@/lib/cloud/cloud-session-sandbox-access', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-session-sandbox-access'),
  currentSessionChat: async () => ({
    ok: true,
    value: { worktree: { externalId: '11111111-1111-4111-8111-111111111111' } },
  }),
  ownedFileSession: () => ({
    accountId: 'account-1',
    coreAgentSessionId: 'chat-session',
    sandboxKey: 'cloud',
    worktreeExternalId: '11111111-1111-4111-8111-111111111111',
  }),
}));
jest.mock('@/lib/cloud/cloud-session-git', () => {
  const actual = jest.requireActual('@/lib/cloud/cloud-session-git');
  return {
    ...actual,
    readCloudSessionGitChanges: (args: object) =>
      actual.readCloudSessionGitChanges({
        ...args,
        readRepositories: async () => mockRows(),
      }),
    readCloudSessionGitDiff: (args: object) =>
      actual.readCloudSessionGitDiff({
        ...args,
        readRepositories: async () => mockRows(),
      }),
  };
});
/** The worktree row's repositories, from the pull request target's. */
function mockRows() {
  const target = mockTarget.current as {
    repository: Record<string, string>;
    repositories?: Record<string, string>[];
  };
  return (target.repositories ?? [target.repository]).map((repository) => ({
    externalId: repository.externalId,
    ...(repository.manifestId === undefined
      ? {}
      : { manifestId: repository.manifestId }),
    repoId: repository.coreRepoId,
    repository: `${repository.owner}/${repository.name}`,
    ...(repository.displayName === undefined
      ? {}
      : { displayName: repository.displayName }),
    baseBranch: repository.baseBranch,
  }));
}

let core: { fetch: (path: string, init?: RequestInit) => Promise<Response> };
let connectionDown = false;
const routes: { path: string; method: string; body?: string }[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://example.com/api${path}`,
  fetchBackendUrl: async (path: string, init: RequestInit = {}) => {
    if (path.startsWith('/cloud/core/connections')) {
      if (connectionDown) throw new TypeError('offline');
      return core.fetch(`/api${path}`, init);
    }
    routes.push({
      path,
      method: init.method ?? 'GET',
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
    });
    const route = path.split('?')[0]!.split('/').slice(4).join('/');
    // The Changed files reads (CAN-6093 slice 5) are GETs.
    if (route === 'git/changes' || route === 'git/diff') {
      const { GET } =
        route === 'git/changes'
          ? await import('@/app/api/cloud/chats/[chatId]/git/changes/route')
          : await import('@/app/api/cloud/chats/[chatId]/git/diff/route');
      return GET(new Request(`https://example.com/api${path}`, init), {
        params: Promise.resolve({ chatId: path.split('/')[3] ?? '' }),
      });
    }
    const { POST } =
      route === 'pr/create'
        ? await import('@/app/api/cloud/chats/[chatId]/pr/create/route')
        : route === 'pr/action'
          ? await import('@/app/api/cloud/chats/[chatId]/pr/action/route')
          : route === 'git/push'
            ? await import('@/app/api/cloud/chats/[chatId]/git/push/route')
            : route === 'git/pull'
              ? await import('@/app/api/cloud/chats/[chatId]/git/pull/route')
              : route === 'git/cancel'
                ? await import('@/app/api/cloud/chats/[chatId]/git/cancel/route')
                : await import('@/app/api/cloud/chats/[chatId]/pr/refresh/route');
    const chatId = path.split('/')[3] ?? '';
    return POST(new Request(`https://example.com/api${path}`, init), {
      params: Promise.resolve({ chatId }),
    });
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  CORE_QUERY_DEFINITIONS,
  WORKER_GIT_CHANGE_QUERY_DEFINITIONS,
  WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  WORKER_GIT_DIFF_SCHEMA_REVISION,
  WORKER_GIT_DIFF_READS_REVISION,
  WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  IDLE_PULL_REQUEST_ACTIVITY,
  planPullRequestActions,
  remoteControlPullRequestActionsFacts,
} from '@canopy/ui-app/pull-requests';
import type { RemoteControlChangedFiles } from '@canopy/protocol/remote-control/shell';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  getWebCoreGitDiff,
  type WebCoreGitCore,
  type WebCoreGitWorktree,
} from '@/lib/web-core/git';
import { createCloudWorktreeChangesLoader } from '../cloud-worktree-changes-loader';
import {
  fetchCloudGitChanges,
  readCloudWorktreeDiff,
  readCloudWorktreeDiffOverWebCore,
  type CloudGitWebCoreTarget,
} from '../cloud-worktree-git';
import { CloudPullRequestError } from '@/lib/cloud/cloud-pull-request-errors';
import type { CloudPullRequestTarget } from '@/lib/cloud/cloud-pull-request-target';
import type { CloudPullRequestDeps } from '@/lib/cloud/cloud-pull-requests';
import { GitHubApiError } from '@/lib/github/app-client';
import type { GitHubUserClient } from '@/lib/github/user-client';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import { WEB_CORE_KEYED_META, WebCoreError } from '@/lib/web-core/operations';
import {
  createWebCorePullRequest,
  mergeWebCorePullRequest,
  refreshWebCorePullRequests,
} from '@/lib/web-core/pull-requests';
import {
  DEFAULT_GIT_OPERATION_DEPS,
  commitWebCoreGit,
  pullWebCoreGit,
  pushWebCoreGit,
} from '@/lib/web-core/git-sync';
import {
  cancelWebCoreOperation,
  getWebCoreOperation,
  type WebCoreOperationCancelDeps,
  type WebCoreOperationReads,
} from '@/lib/web-core/operation-get';
import { readWebCoreOperationRecord } from '@/lib/web-core/idempotency';
import { CLOUD_PULL_REQUEST_ERROR_COPY } from '@/lib/cloud/cloud-pull-request-errors';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  CloudPullRequestRequestError,
  cancelCloudGitOverWebCore,
  chainCloudPullRequestOverWebCore,
  changeCloudPullRequestOverWebCore,
  gitActionOverWebCore,
  refreshCloudPullRequestOverWebCore,
  requestCloudGitCancel,
  requestCloudPullRequest,
  requestCloudPullRequestAction,
} from '../cloud-pull-request-requests';

const WORKTREE = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';
const SCOPE = { workspaceId: PROJECT, worktreeId: WORKTREE };
const HEAD = 'a'.repeat(40);
const PR_HEAD = 'c'.repeat(40);
const NOW = Date.parse('2026-11-12T10:00:00.000Z');
const METHOD = 'core.pullRequest.refresh';
const DEFINITION = CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS[METHOD];

const APP = {
  externalId: '44444444-4444-4444-8444-444444444444',
  coreRepoId: 'mount-app',
  owner: 'acme',
  name: 'app',
  githubRepositoryId: '1001',
  branchName: 'feature/login',
  baseBranch: 'main',
};
const WEB = {
  externalId: '55555555-5555-4555-8555-555555555555',
  coreRepoId: 'mount-web',
  owner: 'acme',
  name: 'web',
  githubRepositoryId: '1002',
  branchName: 'feature/login',
  baseBranch: 'develop',
};
const single = (): CloudPullRequestTarget => ({
  userId: 7,
  coreAccountId: 'account-1',
  coreSessionId: 'session-1',
  worktreeExternalId: WORKTREE,
  repository: APP,
});
const multi = (): CloudPullRequestTarget => {
  const root = { ...APP, manifestId: '__workspace_root__' };
  return {
    ...single(),
    repository: root,
    repositories: [root, { ...WEB, manifestId: 'web', displayName: 'Web' }],
  };
};

// ---------------------------------------------------------------------------
// GitHub, Core and the store, shared by the route and the operation.
// ---------------------------------------------------------------------------

interface Repo {
  pulls: Record<string, unknown>[];
  /** Null: the sandbox could not be sampled without waking. */
  git: Record<string, unknown> | null;
  mergeBaseSha: string | null;
  fail?: unknown;
}
let world: Record<string, Repo>;

function pull(overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    html_url: 'https://github.com/acme/app/pull/12',
    state: 'open',
    draft: false,
    merged_at: null,
    created_at: '2026-11-04T09:00:00Z',
    updated_at: '2026-11-04T10:00:00Z',
    title: 'Add login',
    body: null,
    comments: 2,
    review_comments: 3,
    labels: [
      { name: 'bug', color: 'd73a4a', description: 'Something is wrong' },
      { name: 'ui', color: null },
    ],
    head: { ref: 'feature/login', sha: PR_HEAD, repo: { id: 1001 } },
    base: { ref: 'release', sha: 'b'.repeat(40) },
    mergeable: true,
    mergeable_state: 'blocked',
    ...overrides,
  };
}

const gitSample = (overrides: Record<string, unknown> = {}) => ({
  branch: 'feature/login',
  headSha: HEAD,
  upstream: 'origin/feature/login',
  ahead: 1,
  behind: 0,
  dirty: true,
  ...overrides,
});

function repoOf(path: string): Repo {
  const name = /^\/repos\/acme\/([^/]+)/.exec(path)?.[1] ?? '';
  const repo = world[name];
  if (repo === undefined) throw new Error(`unexpected repository ${path}`);
  if (repo.fail !== undefined) throw repo.fail;
  return repo;
}

/** What GitHub was asked to write, in order. */
const writes: unknown[] = [];
/** The commit GitHub's copy of the checkout's branch is at. */
let branchHead = HEAD;
/** Each compare of the checkout's head with GitHub's branch, in order. */
const branchReads: string[] = [];
/** How many commits GitHub's branch has past the checkout when it moved. */
const AHEAD_BY = 3;
/** What GitHub's compare answers instead: another status, or no such commit. */
let compareAnswer: 'diverged' | 'not-found' | null = null;

const client: GitHubUserClient = {
  get: async (path, parse) => {
    // The commit author both commits name.
    if (path === '/user') return parse({ login: 'ana', id: 41 });
    const repo = repoOf(path);
    const number = Number(/\/pulls\/(\d+)/.exec(path)?.[1]);
    // The repository: its id, push access and merge methods.
    if (/^\/repos\/acme\/[^/]+$/.test(path))
      return parse({ id: 1001, permissions: { pull: true, push: true } });
    // Create PR's check that GitHub already has the head.
    if (path.includes('/branches/'))
      return parse({ commit: { sha: branchHead } });
    if (path.includes('/compare/')) {
      branchReads.push(path);
      if (compareAnswer === 'not-found')
        throw new GitHubApiError('Not Found', 404);
      const base = /\/compare\/([0-9a-f]+)\.\.\./.exec(path)?.[1];
      if (base === branchHead)
        return parse({ status: 'identical', ahead_by: 0, behind_by: 0 });
      return parse(
        compareAnswer === 'diverged'
          ? { status: 'diverged', ahead_by: 1, behind_by: 1 }
          : { status: 'ahead', ahead_by: AHEAD_BY, behind_by: 0 },
      );
    }

    if (path.includes('/pulls?')) {
      const open = path.includes('state=open');
      return parse(repo.pulls.filter((each) => !open || each.state === 'open'));
    }
    if (path.includes('/reviews?'))
      return parse([
        { user: { login: 'ana' }, state: 'APPROVED' },
        { user: { login: 'bo' }, state: 'CHANGES_REQUESTED' },
      ]);
    if (/\/pulls\/\d+$/.test(path))
      return parse(repo.pulls.find((each) => each.number === number));
    if (path.includes('/check-runs?'))
      return parse({
        total_count: 2,
        check_runs: [
          {
            name: 'build',
            head_sha: PR_HEAD,
            status: 'completed',
            conclusion: 'timed_out',
            details_url: 'https://ci/build',
            node_id: 'CR_build',
          },
          {
            name: 'lint',
            head_sha: PR_HEAD,
            status: 'waiting',
            conclusion: null,
            details_url: null,
            node_id: 'CR_lint',
          },
        ],
      });
    if (path.includes('/status?'))
      return parse({
        sha: PR_HEAD,
        state: 'success',
        total_count: 1,
        statuses: [
          {
            context: 'deploy',
            state: 'success',
            target_url: 'https://d',
            node_id: 'SC_deploy',
          },
        ],
      });
    throw new Error(`unexpected GitHub read ${path}`);
  },
  send: async (method, path, body, parse) => {
    if (path !== '/graphql') {
      const repo = repoOf(path);
      writes.push({ method, path, body });
      if (method === 'POST' && path.endsWith('/pulls')) {
        const { head, base, title } = Object(body);
        const opened = pull({
          title,
          body: Reflect.get(Object(body), 'body'),
          comments: 0,
          review_comments: 0,
          labels: [],
          head: { ref: head, sha: HEAD, repo: { id: 1001 } },
          base: { ref: base, sha: 'b'.repeat(40) },
        });
        repo.pulls.push(opened);
        return parse(opened);
      }
      const merging = repo.pulls.find(
        (each) => path === `/repos/acme/app/pulls/${String(each.number)}/merge`,
      );
      if (method !== 'PUT' || merging === undefined)
        throw new Error(`unexpected write ${path}`);
      Object.assign(merging, {
        state: 'closed',
        merged_at: '2026-11-04T11:00:00Z',
        updated_at: '2026-11-04T11:00:00Z',
      });
      return parse({ merged: true });
    }
    repoOf(
      `/repos/acme/${String(Reflect.get(Reflect.get(Object(body), 'variables'), 'repo'))}`,
    );
    return parse({
      data: {
        repository: {
          pullRequest: {
            reviewDecision: null,
            reviewThreads: {
              totalCount: 2,
              nodes: [{ isResolved: false }, { isResolved: true }],
            },
          },
        },
      },
    });
  },
};

const recorded: unknown[] = [];
function panelDeps(): CloudPullRequestDeps {
  const sample = (repoId: unknown): Repo => {
    const repo = Object.values(world).find(
      (_each, index) => [APP.coreRepoId, WEB.coreRepoId][index] === repoId,
    );
    if (repo === undefined)
      throw new Error(`unexpected mount ${String(repoId)}`);
    return repo;
  };
  return {
    openGitHub: async () => client,
    core: {
      getSessionGitStatus: async (_account, _session, query) => {
        const repo = sample(query.repoId);
        return {
          sandboxId: 'sandbox-1',
          generation: 'g1',
          sampledAt: new Date(NOW).toISOString(),
          repositories:
            repo.git === null
              ? []
              : [{ state: 'OK', repoId: query.repoId, ...repo.git }],
        } as never;
      },
      getSessionGitChangeSet: async (_account, _session, query) => {
        const repo = sample(query.repoId);
        return {
          mergeBaseSha: repo.mergeBaseSha,
          headSha: HEAD,
          files: [],
        } as never;
      },
      getSessionGitDiff: async () => {
        throw new Error('no diff is read');
      },
    },
    store: {
      recordLastPullRequest: async (...args) => {
        recorded.push(args);
      },
    },
    // Create's title and body, which neither caller sends (CAN-6115).
    generateContent: async () => ({ title: 'Add login', body: 'Generated' }),
    now: () => NOW,
  };
}

/** One Core git operation, as its receipt reads. */
interface GitOperation {
  id: string;
  type: 'PUSH' | 'PULL' | 'COMMIT';
  sandboxId: string;
  status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  result: { headSha: string } | null;
  error: { code: string; details: Record<string, unknown> } | null;
}
const operations = new Map<string, GitOperation>();
/** What Core was asked to post, and to cancel, in order. */
const posted: unknown[] = [];
const cancelled: string[] = [];
/** While held, a posted push or pull keeps running; else it ends as `ends`. */
const gitPlan: {
  hold: boolean;
  ends: Pick<GitOperation, 'status' | 'error'>;
  /** Git moves the app checkout as Core would: commits, pulls and pushes land. */
  moves: boolean;
  /** One kind of operation Core refuses with this error, while moving. */
  refuses: { type: GitOperation['type']; error: GitOperation['error'] } | null;
} = {
  hold: false,
  ends: { status: 'SUCCEEDED', error: null },
  moves: false,
  refuses: null,
};
/** What each operation posted, by its id, for `land`. */
const bodies = new Map<string, Record<string, unknown>>();
let landed = 0;

/** Ends `operation` as planned, moving the app checkout when Git moves it. */
function land(operation: GitOperation): void {
  Object.assign(operation, gitPlan.ends);
  const git = world.app!.git;
  if (!gitPlan.moves || operation.status !== 'SUCCEEDED' || git === null)
    return;
  const failed = (code: string): void => {
    Object.assign(operation, {
      status: 'FAILED',
      result: null,
      error: { code, details: {} },
    });
  };
  if (bodies.get(operation.id)?.expectedHeadSha !== git.headSha)
    return failed('GIT_HEAD_MISMATCH');
  // Core checks the branch it was given under its Git lease, as the head.
  const expectedBranch = bodies.get(operation.id)?.expectedBranch;
  if (expectedBranch !== undefined && expectedBranch !== git.branch)
    return failed('GIT_BRANCH_MISMATCH');
  if (gitPlan.refuses?.type === operation.type) {
    Object.assign(operation, {
      status: 'FAILED',
      result: null,
      error: gitPlan.refuses.error,
    });
    return;
  }
  if (operation.type === 'COMMIT' && git.dirty !== true)
    return failed('GIT_NOTHING_TO_COMMIT');
  landed += 1;
  const next = String(landed).repeat(40);
  if (operation.type === 'COMMIT')
    Object.assign(git, {
      headSha: next,
      dirty: false,
      ahead: Number(git.ahead ?? 0) + 1,
    });
  // A pull fetches, so it lands at GitHub's head of the branch.
  if (operation.type === 'PULL') {
    // Fast-forwarding to commits GitHub has keeps GitHub's head as it was.
    const remote = branchHead !== git.headSha ? branchHead : next;
    Object.assign(git, { headSha: remote, behind: 0 });
    branchHead = remote;
  }
  if (operation.type === 'PUSH') {
    Object.assign(git, { ahead: 0, upstream: `origin/${String(git.branch)}` });
    branchHead = String(git.headSha);
  }
  operation.result = { headSha: String(git.headSha) };
}

/** One mount's changed files per scope, as Core samples them. */
type ChangeScope = 'uncommitted' | 'committed' | 'combined';
interface ChangeSet {
  mergeBaseSha: string | null;
  files: Partial<Record<ChangeScope, Record<string, unknown>[]>>;
  truncated?: Partial<Record<ChangeScope, boolean>>;
  refuse?: Partial<Record<ChangeScope, unknown>>;
  /** The scope's next sample sees HEAD moved to this commit, once. */
  moveOnce?: Partial<Record<ChangeScope, string>>;
  patches?: Record<
    string,
    { patch: string; binary: boolean; truncated: boolean }
  >;
}
let changeSets: Record<string, ChangeSet>;
/** What Core was asked to sample, without the session or wake flag. */
const coreReads: Record<string, unknown>[] = [];
const asked = (query: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(query).filter(([name]) => name !== 'key' && name !== 'wake'),
  );

function settleHeld(): void {
  gitPlan.hold = false;
  for (const operation of operations.values())
    if (operation.status === 'RUNNING') land(operation);
}

function gitCore(): unknown {
  const post =
    (type: GitOperation['type']) =>
    async (
      _account: string,
      _session: string,
      key: string,
      body: Record<string, unknown>,
    ): Promise<GitOperation> => {
      posted.push({ type, key, body });
      const existing = operations.get(key);
      if (existing !== undefined) return existing;
      const operation: GitOperation = {
        id: `core-op-${String(operations.size + 1)}`,
        type,
        sandboxId: 'sandbox-1',
        status: 'RUNNING',
        result: { headSha: HEAD },
        error: null,
      };
      bodies.set(operation.id, body);
      if (!gitPlan.hold) land(operation);
      operations.set(key, operation);
      return operation;
    };
  const byId = (id: string): GitOperation => {
    const found = [...operations.values()].find((each) => each.id === id);
    if (found === undefined) throw new Error(`unknown operation ${id}`);
    return found;
  };
  return {
    getSessionGitStatus: async (
      _account: string,
      _session: string,
      query: { repoId: string },
    ) => ({
      repositories:
        world.app!.git === null
          ? []
          : [{ state: 'OK', repoId: query.repoId, ...world.app!.git }],
    }),
    getSessionGitChangeSet: async (
      _account: string,
      session: string,
      query: Record<string, unknown> & { repoId: string; scope: ChangeScope },
    ) => {
      coreReads.push(asked(query));
      const repo = changeSets[query.repoId];
      if (repo === undefined) throw new Error(`unexpected mount ${session}`);
      const refusal = repo.refuse?.[query.scope];
      if (refusal !== undefined) throw refusal;
      const moved = repo.moveOnce?.[query.scope];
      if (moved !== undefined) delete repo.moveOnce![query.scope];
      return {
        // A sample on a moved head was taken on another sandbox generation.
        generation: moved === undefined ? 'g1' : 'g2',
        repoId: query.repoId,
        scope: query.scope,
        base: query.base ?? null,
        headSha: moved ?? HEAD,
        mergeBaseSha: query.scope === 'uncommitted' ? null : repo.mergeBaseSha,
        truncated: repo.truncated?.[query.scope] === true,
        files: repo.files[query.scope] ?? [],
      };
    },
    getSessionGitDiff: async (
      _account: string,
      _session: string,
      query: Record<string, unknown> & {
        repoId: string;
        scope: ChangeScope;
        path: string;
      },
    ) => {
      coreReads.push(asked(query));
      const repo = changeSets[query.repoId]!;
      const refusal = repo.refuse?.[query.scope];
      if (refusal !== undefined) throw refusal;
      const patch = repo.patches?.[query.path] ?? {
        patch: `diff --git a/${query.path} b/${query.path}\n`,
        binary: false,
        truncated: false,
      };
      return {
        generation: 'g1',
        repoId: query.repoId,
        scope: query.scope,
        base: query.base ?? null,
        headSha: HEAD,
        mergeBaseSha: query.scope === 'uncommitted' ? null : repo.mergeBaseSha,
        path: query.path,
        ...patch,
      };
    },
    postSessionGitPush: post('PUSH'),
    postSessionGitPull: post('PULL'),
    postSessionGitCommit: post('COMMIT'),
    // The uncommitted change a commit without a message is written from.
    getSessionGitChanges: async () => ({
      files: [{ filePath: 'src/search.ts', status: 'modified' }],
    }),
    getSessionGitOperation: async (
      _account: string,
      _session: string,
      id: string,
    ) => byId(id),
    cancelSandboxCommand: async (
      _account: string,
      _sandbox: string,
      id: string,
    ) => {
      cancelled.push(id);
      byId(id).status = 'CANCELLED';
    },
  };
}

// ---------------------------------------------------------------------------
// The test web core: the real handler behind the real browser connection.
// ---------------------------------------------------------------------------

const calls: Record<string, unknown>[] = [];
const owners: WebCoreConnection[] = [];
/** Runs as a merge reaches the web core, after the browser's own read. */
let beforeMerge = (): void => undefined;

const CREATE =
  CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS['core.pullRequest.create'];
const PUSH = WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS['worker.git.push'];
const COMMIT =
  WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS['worker.git.commit'];
const PULL = WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS['worker.git.pull'];
const GET = CORE_QUERY_DEFINITIONS['core.operation.get'];
const CANCEL = CORE_INSTRUCTION_DEFINITIONS['core.operation.cancel'];
// The operation reads over this file's store; no combine or run is the caller's.
const operationReads = {
  readRecord: (principal: string, id: string) =>
    readWebCoreOperationRecord(principal, id, [
      'worker.git.push',
      'worker.git.pull',
      'worker.git.commit',
    ]),
  git: DEFAULT_GIT_OPERATION_DEPS,
};
const READS = {
  ...operationReads,
  readCombine: async () => null,
  readRun: async () => null,
} as unknown as WebCoreOperationReads;
const CANCEL_DEPS = {
  ...operationReads,
  combine: { findCombine: async () => null },
  cancelRun: async () => null,
} as unknown as WebCoreOperationCancelDeps;
const MERGE =
  CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS['core.pullRequest.merge'];
const DIFF = WORKER_GIT_CHANGE_QUERY_DEFINITIONS['worker.git.diff.get'];

/** The same worktree row, as the web core's Git reads see it. */
function mockWorktree(): WebCoreGitWorktree {
  return {
    workspaceId: PROJECT,
    readable: true,
    coreAccountId: 'account-1',
    gitCoreSessionId: 'session-1',
    repositories: mockRows().map((row) => ({
      externalId: row.externalId,
      manifestId: row.manifestId ?? null,
      coreRepoId: row.repoId,
      checkedOut: true,
      baseBranch: row.baseBranch,
    })),
  };
}

/** A real handler, its params and result parsed as the web core does. */
function served<Params>(
  params: { parse: (raw: unknown) => Params },
  result: { parse: (raw: unknown) => unknown },
  run: (
    session: ReturnType<typeof webCoreTestSession>,
    parsed: Params,
  ) => Promise<unknown>,
) {
  return async (raw: Record<string, unknown>): Promise<unknown> => {
    calls.push(raw);
    try {
      return result.parse(await run(webCoreTestSession(7), params.parse(raw)));
    } catch (error) {
      if (error instanceof WebCoreError)
        throw new CanonicalCoreError(error.payload);
      throw error;
    }
  };
}

function open(): WebCoreConnection {
  const fake = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    fake.serve(server, {
      handlers: {
        [METHOD]: served(
          DEFINITION.params,
          DEFINITION.result,
          refreshWebCorePullRequests,
        ),
        'core.pullRequest.create': served(
          CREATE.params.extend(WEB_CORE_KEYED_META),
          CREATE.result,
          createWebCorePullRequest,
        ),
        'core.pullRequest.merge': served(
          MERGE.params.extend(WEB_CORE_KEYED_META),
          MERGE.result,
          (session, p) => {
            beforeMerge();
            return mergeWebCorePullRequest(session, p);
          },
        ),
        'worker.git.push': served(
          PUSH.params.extend(WEB_CORE_KEYED_META),
          PUSH.result,
          pushWebCoreGit,
        ),
        'worker.git.pull': served(PULL.params, PULL.result, pullWebCoreGit),
        'worker.git.commit': served(
          COMMIT.params.extend(WEB_CORE_KEYED_META),
          COMMIT.result,
          commitWebCoreGit,
        ),
        'worker.git.diff.get': served(DIFF.params, DIFF.result, (session, p) =>
          getWebCoreGitDiff(session, p, {
            readWorktree: async () => mockWorktree(),
            core: async () => mockGit.core as WebCoreGitCore,
          }),
        ),
        'core.operation.get': served(GET.params, GET.result, (session, p) =>
          getWebCoreOperation(session, p, READS),
        ),
        'core.operation.cancel': served(
          CANCEL.params,
          CANCEL.result,
          (session, p) => cancelWebCoreOperation(session, p, CANCEL_DEPS),
        ),
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            METHOD,
            'core.pullRequest.create',
            'core.pullRequest.merge',
            'worker.git.push',
            'worker.git.pull',
            'worker.git.commit',
            'core.operation.get',
            'core.operation.cancel',
            'worker.git.diff.get',
          ],
          events: [],
          streams: [],
          schemaRevisions: {
            [METHOD]: CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
            'worker.git.commit': WORKER_GIT_COMMIT_SCHEMA_REVISION,
            'worker.git.diff.get': WORKER_GIT_DIFF_SCHEMA_REVISION,
          },
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  core = http;
  const owner = createWebCoreConnection();
  owners.push(owner);
  return owner;
}

function reach(owner: WebCoreConnection, state: string): Promise<void> {
  return new Promise((resolve) => {
    if (owner.getSnapshot().state === state) return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== state) return;
      stop();
      resolve();
    });
  });
}

async function online(): Promise<WebCoreConnection> {
  const owner = open();
  await reach(owner, 'online');
  return owner;
}

/** The route's JSON body, as the browser reads it, and what it recorded. */
async function viaRoute(): Promise<{ body: unknown; recorded: unknown[] }> {
  recorded.length = 0;
  const body = await requestCloudPullRequest(CHAT, 'refresh', {});
  return { body, recorded: [...recorded] };
}

async function viaWebCore(
  webCore: WebCoreConnection,
): Promise<{ body: unknown; recorded: unknown[] }> {
  recorded.length = 0;
  const { view } = await refreshCloudPullRequestOverWebCore(webCore, SCOPE);
  return { body: view, recorded: [...recorded] };
}

async function failure(answer: Promise<unknown>): Promise<unknown> {
  try {
    await answer;
  } catch (error) {
    if (!(error instanceof CloudPullRequestRequestError)) throw error;
    return {
      name: error.name,
      code: error.code,
      message: error.message,
      retryAt: error.retryAt?.toISOString() ?? null,
    };
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  calls.length = 0;
  routes.length = 0;
  recorded.length = 0;
  writes.length = 0;
  connectionDown = false;
  mockTarget.current = single();
  mockTarget.failure = null;
  mockPanel.deps = panelDeps();
  mockPanel.failure = null;
  mockRecords.length = 0;
  mockGit.core = gitCore();
  mockGit.clock = NOW;
  operations.clear();
  posted.length = 0;
  cancelled.length = 0;
  gitPlan.hold = false;
  gitPlan.ends = { status: 'SUCCEEDED', error: null };
  gitPlan.moves = false;
  gitPlan.refuses = null;
  bodies.clear();
  landed = 0;
  branchHead = HEAD;
  branchReads.length = 0;
  compareAnswer = null;
  beforeMerge = () => undefined;
  coreReads.length = 0;
  changeSets = {};
  world = {
    app: { pulls: [], git: gitSample(), mergeBaseSha: 'b'.repeat(40) },
    web: { pulls: [], git: gitSample(), mergeBaseSha: null },
  };
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe("the panel's refresh over core.pullRequest.refresh (CAN-6093)", () => {
  const cases: Record<string, () => void> = {
    'a branch with no pull request': () => {},
    'an open pull request with checks, labels, comments and threads': () => {
      world.app!.pulls = [pull()];
    },
    'a draft pull request while the sandbox sleeps': () => {
      world.app!.pulls = [pull({ draft: true })];
      world.app!.git = null;
    },
    'a merged pull request on a detached, unpublished checkout': () => {
      world.app!.pulls = [
        pull({ state: 'closed', merged_at: '2026-11-05T00:00:00Z' }),
      ];
      world.app!.git = gitSample({
        branch: null,
        upstream: null,
        ahead: null,
        behind: null,
        dirty: false,
      });
      world.app!.mergeBaseSha = null;
    },
    "a multi-repository worktree whose second repository's read is refused":
      () => {
        mockTarget.current = multi();
        world.app!.pulls = [pull()];
        world.web!.fail = new CloudPullRequestError('github-forbidden');
      },
    'a multi-repository worktree whose root has no pull request': () => {
      mockTarget.current = multi();
      world.web!.pulls = [
        pull({
          number: 7,
          html_url: 'https://github.com/acme/web/pull/7',
          head: { ref: 'feature/login', sha: PR_HEAD, repo: { id: 1002 } },
          labels: [],
        }),
      ];
    },
  };

  it.each(Object.keys(cases))('answers the route body for %s', async (name) => {
    cases[name]!();
    const webCore = await online();
    const route = await viaRoute();
    const mapped = await viaWebCore(webCore);
    expect(mapped).toEqual(route);
    expect(calls).toEqual([
      { scope: SCOPE, revision: CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION },
    ]);
    expect(routes).toHaveLength(1);
  });

  // CAN-6505: a merge on GitHub leaves the sandbox's base behind, so the
  // branch still looks ahead of it. At the merged pull request's own head,
  // nothing is new: Create PR is not offered until a commit lands.
  it.each([
    ['at the merged head, with nothing new', HEAD, 'main', false],
    ['with a commit since the merge', 'c'.repeat(40), 'main', true],
    // Merged into another branch: the tracked base may still lack it.
    ['into another base than the tracked one', HEAD, 'release', true],
  ] as const)(
    'answers a branch whose pull request merged %s on both paths',
    async (_name, mergedHead, mergedBase, offered) => {
      world.app!.pulls = [
        pull({
          state: 'closed',
          merged_at: '2026-11-05T00:00:00Z',
          head: { ref: 'feature/login', sha: mergedHead, repo: { id: 1001 } },
          base: { ref: mergedBase, sha: 'b'.repeat(40) },
        }),
      ];
      world.app!.git = gitSample({ ahead: 0, dirty: false });
      const webCore = await online();
      const route = await viaRoute();
      expect(await viaWebCore(webCore)).toEqual(route);
      expect(route).toMatchObject({
        body: {
          actions: {
            repos: [
              offered
                ? expect.objectContaining({
                    commitsAhead: true,
                    canCreate: true,
                  })
                : expect.objectContaining({
                    commitsAhead: false,
                    canCreate: false,
                    createBlockedReason: 'no_changes',
                  }),
            ],
          },
        },
      });
    },
  );

  // CAN-6508: the sandbox never fetches, so its sample reads 0 behind after
  // the branch gains commits on GitHub. The refresh compares the checkout's
  // head with GitHub's (the open pull request's, confirmed by one compare
  // while they differ), so the header offers Pull.
  const MOVED = 'e'.repeat(40);
  const clean = { ahead: 0, behind: 0, dirty: false };
  const remote: Record<
    string,
    { setup: () => void; behind: number | null; reads: number; pull: boolean }
  > = {
    'an open pull request whose head moved past the checkout': {
      setup: () => {
        world.app!.pulls = [pull()];
        world.app!.git = gitSample(clean);
        branchHead = PR_HEAD;
      },
      behind: AHEAD_BY,
      reads: 1,
      pull: true,
    },
    'an open pull request at the checkout head': {
      setup: () => {
        world.app!.pulls = [
          pull({
            head: { ref: 'feature/login', sha: HEAD, repo: { id: 1001 } },
          }),
        ];
        world.app!.git = gitSample(clean);
      },
      behind: 0,
      reads: 0,
      pull: false,
    },
    // The checkout just pushed; GitHub has not moved the pull request yet.
    'an open pull request GitHub has not moved to a pushed head yet': {
      setup: () => {
        world.app!.pulls = [pull()];
        world.app!.git = gitSample(clean);
      },
      behind: 0,
      reads: 1,
      pull: false,
    },
    'a published branch with no pull request that GitHub moved': {
      setup: () => {
        world.app!.git = gitSample(clean);
        branchHead = MOVED;
      },
      behind: AHEAD_BY,
      reads: 1,
      pull: true,
    },
    'a published branch with no pull request at GitHub head': {
      setup: () => {
        world.app!.git = gitSample(clean);
      },
      behind: 0,
      reads: 1,
      pull: false,
    },
    'an unpublished branch': {
      setup: () => {
        world.app!.git = gitSample({
          ...clean,
          upstream: null,
          ahead: null,
          behind: null,
        });
        branchHead = MOVED;
      },
      behind: null,
      reads: 0,
      pull: false,
    },
    // Rewritten by a force push: a fast-forward Pull could not land it.
    'a published branch GitHub rewrote (compare reads diverged)': {
      setup: () => {
        world.app!.git = gitSample(clean);
        branchHead = MOVED;
        compareAnswer = 'diverged';
      },
      behind: 0,
      reads: 1,
      pull: false,
    },
    // GitHub does not have the checkout's head, or the branch is gone.
    'a published branch GitHub cannot compare (404)': {
      setup: () => {
        world.app!.git = gitSample(clean);
        branchHead = MOVED;
        compareAnswer = 'not-found';
      },
      behind: 0,
      reads: 1,
      pull: false,
    },
    'a branch with commits of its own GitHub also moved (diverged)': {
      setup: () => {
        world.app!.git = gitSample({ ...clean, ahead: 1 });
        branchHead = MOVED;
      },
      behind: 0,
      reads: 0,
      pull: false,
    },
  };

  /** Whether the shared header offers Pull for a refresh body. */
  const offersPull = (body: unknown): boolean => {
    const { actions, status } = body as {
      actions: {
        repos: Parameters<typeof remoteControlPullRequestActionsFacts>[0][];
      };
      status: Parameters<typeof remoteControlPullRequestActionsFacts>[1];
    };
    return planPullRequestActions(
      remoteControlPullRequestActionsFacts(actions.repos[0]!, status),
      IDLE_PULL_REQUEST_ACTIVITY,
    ).branchSync.includes('pull');
  };

  it.each(Object.keys(remote))(
    'answers %s on both paths, comparing with GitHub at most once each',
    async (name) => {
      const { setup, behind, reads, pull: offered } = remote[name]!;
      setup();
      const webCore = await online();
      const route = await viaRoute();
      expect(branchReads).toHaveLength(reads);
      expect(await viaWebCore(webCore)).toEqual(route);
      expect(branchReads).toHaveLength(reads * 2);
      expect(route).toMatchObject({
        body: {
          git: { behind },
          actions: { repos: [expect.objectContaining({ behind })] },
        },
      });
      expect(offersPull(route.body)).toBe(offered);
    },
  );

  it.each(['route', 'web core'] as const)(
    'pulls the commits GitHub gained into the checkout over the %s',
    async (path) => {
      remote[
        'a published branch with no pull request that GitHub moved'
      ]!.setup();
      gitPlan.moves = true;
      const webCore = await online();
      const body = {
        idempotencyKey: '88888888-8888-4888-8888-888888888888',
        expectedBranch: 'feature/login',
        expectedHeadSha: HEAD,
      };
      const answer =
        path === 'route'
          ? await requestCloudPullRequestAction(CHAT, 'git/pull', body)
          : await gitActionOverWebCore(webCore, SCOPE, 'git/pull', body);
      // The commits GitHub gained, as setup seeded them.
      expect(answer).toMatchObject({
        pending: false,
        view: { git: { headSha: MOVED, behind: 0 } },
      });
      expect(offersPull(answer.view)).toBe(false);
    },
  );

  it('skips the compare in the usage-sync sweep, which shows no git state', async () => {
    remote[
      'a published branch with no pull request that GitHub moved'
    ]!.setup();
    const { refreshCloudPullRequestForSweep } = jest.requireActual<
      typeof import('@/lib/cloud/cloud-pull-requests')
    >('@/lib/cloud/cloud-pull-requests');
    await expect(
      refreshCloudPullRequestForSweep(
        1,
        { deadlineMs: Date.now() + 60_000 },
        mockPanel.deps as CloudPullRequestDeps,
      ),
    ).resolves.toEqual({ kind: 'refreshed' });
    expect(branchReads).toHaveLength(0);
  });

  const refusals: Record<string, () => void> = {
    'a GitHub rate limit, with its reset': () => {
      mockPanel.failure = new CloudPullRequestError('github-rate-limited', {
        retryAt: new Date('2026-11-12T10:30:00.000Z'),
      });
    },
    'a GitHub connection that needs reauthorizing': () => {
      mockPanel.failure = new CloudPullRequestError('github-needs-reauth');
    },
    'a disconnected GitHub': () => {
      mockPanel.failure = new CloudPullRequestError('github-disconnected');
    },
    'GitHub refusing the repository': () => {
      mockPanel.failure = new CloudPullRequestError('github-forbidden');
    },
    'GitHub being unavailable': () => {
      mockPanel.failure = new CloudPullRequestError('github-unavailable');
    },
    'a worktree that is not ready': () => {
      mockTarget.failure = new CloudPullRequestError('repository-not-ready');
    },
    'a worktree a combine owns': () => {
      mockTarget.failure = new CloudPullRequestError('worktree-busy');
    },
    "a worktree that is not the caller's": () => {
      mockTarget.failure = new CloudPullRequestError('not-found');
    },
  };

  it.each(Object.keys(refusals))(
    "answers the route's error for %s",
    async (name) => {
      refusals[name]!();
      const webCore = await online();
      const route = await failure(requestCloudPullRequest(CHAT, 'refresh', {}));
      expect(route).toMatchObject({ code: expect.any(String) });
      expect(
        await failure(refreshCloudPullRequestOverWebCore(webCore, SCOPE)),
      ).toEqual(route);
    },
  );

  it('fails offline as an unreadable answer, calling neither the core nor the route', async () => {
    connectionDown = true;
    const owner = open();
    await reach(owner, 'offline');
    expect(
      await failure(refreshCloudPullRequestOverWebCore(owner, SCOPE)),
    ).toEqual({
      name: 'CloudPullRequestRequestError',
      code: null,
      message: "Couldn't update the pull request. Try again.",
      retryAt: null,
    });
    expect(calls).toEqual([]);
    expect(routes).toEqual([]);
  });

  it('sends the route its request, byte for byte, without a connection', async () => {
    await requestCloudPullRequest(CHAT, 'refresh', {});
    expect(routes).toEqual([
      { path: `/cloud/chats/${CHAT}/pr/refresh`, method: 'POST', body: '{}' },
    ]);
    expect(calls).toEqual([]);
  });
});

describe("the panel's Create PR and Merge over core.pullRequest.create and merge (CAN-6093)", () => {
  // The bodies the panel sends pr/create and pr/action for what it showed.
  const BODIES = {
    create: {
      expectedBaseBranch: 'main',
      expectedHeadBranch: 'feature/login',
      expectedHeadSha: HEAD,
    },
    merge: {
      action: 'merge',
      expectedPrNumber: 12,
      expectedBaseBranch: 'release',
      expectedHeadBranch: 'feature/login',
      expectedHeadSha: PR_HEAD,
    },
  } as const;
  type Kind = keyof typeof BODIES;
  const READ = {
    scope: SCOPE,
    revision: CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  };
  const KEYED = {
    _meta: expect.objectContaining({ idempotencyKey: expect.any(String) }),
  };
  // The ids and revision the preceding refresh listed, never built here.
  const PARAMS = {
    create: {
      integrationId: 'github',
      repositoryId: `cloudrepo1.${WORKTREE}.${APP.externalId}`,
      baseBranch: 'main',
      headBranch: 'feature/login',
      expectedHeadSha: HEAD,
      draft: false,
    },
    merge: {
      pullRequestId: `cloudpr1.${WORKTREE}.${APP.externalId}.12`,
      expectedRevision: Date.parse('2026-11-04T10:00:00Z'),
      expectedHeadSha: PR_HEAD,
      expectedBaseBranch: 'release',
      expectedHeadBranch: 'feature/login',
    },
  };

  /** The world each path starts from: no pull request, or one to merge. */
  function start(kind: Kind): void {
    world = {
      app: {
        pulls: kind === 'merge' ? [pull({ mergeable_state: 'clean' })] : [],
        git: gitSample(),
        mergeBaseSha: 'b'.repeat(40),
      },
      web: { pulls: [], git: gitSample(), mergeBaseSha: null },
    };
    writes.length = 0;
  }

  /** The panel's read, then the route's answer, as the browser parses it. */
  async function viaRoute(
    kind: Kind,
    body: Record<string, unknown>,
    fault: () => void,
  ): Promise<unknown> {
    start(kind);
    await requestCloudPullRequest(CHAT, 'refresh', {});
    fault();
    if (kind === 'create') return requestCloudPullRequest(CHAT, 'create', body);
    const answer = await requestCloudPullRequestAction(CHAT, 'pr/action', body);
    expect(answer.pending).toBe(false);
    return answer.view;
  }

  /** The read over the web core, then the operation on the ids it listed. */
  async function viaWebCore(
    webCore: WebCoreConnection,
    kind: Kind,
    body: Record<string, unknown>,
    fault: () => void,
  ): Promise<unknown> {
    start(kind);
    const { rows } = await refreshCloudPullRequestOverWebCore(webCore, SCOPE);
    fault();
    const [root] = rows;
    if (root === undefined) throw new Error('no repository listed');
    return (await changeCloudPullRequestOverWebCore(webCore, SCOPE, root, body))
      ?.view;
  }

  it.each(['create', 'merge'] as const)(
    "answers the route's body for %s, writing GitHub as the route does",
    async (kind) => {
      const webCore = await online();
      const route = await viaRoute(kind, BODIES[kind], () => {});
      const routeWrites = [...writes];
      const mapped = await viaWebCore(webCore, kind, BODIES[kind], () => {});
      expect(mapped).toEqual(route);
      expect(writes).toEqual(routeWrites);
      expect(writes).toHaveLength(1);
      // A merge reads GitHub's current revision just before it.
      expect(calls).toEqual(
        kind === 'merge'
          ? [READ, READ, { ...PARAMS[kind], ...KEYED }, READ]
          : [READ, { ...PARAMS[kind], ...KEYED }, READ],
      );
      expect(routes.map((each) => each.path)).toEqual([
        `/cloud/chats/${CHAT}/pr/refresh`,
        `/cloud/chats/${CHAT}/pr/${kind === 'create' ? 'create' : 'action'}`,
      ]);
    },
  );

  // The route checks the head SHA and branches the user saw, not GitHub's
  // last update, which a comment moves; neither does the browser's merge.
  it('merges as the route does when a comment moved the pull request after the shown refresh', async () => {
    const webCore = await online();
    const comment = (): void => {
      world.app!.pulls[0] = {
        ...world.app!.pulls[0],
        updated_at: '2026-11-04T10:05:00Z',
      };
    };
    const route = await viaRoute('merge', BODIES.merge, comment);
    const mapped = await viaWebCore(webCore, 'merge', BODIES.merge, comment);
    expect(mapped).toEqual(route);
    expect(writes).toHaveLength(1);
    expect(calls).toContainEqual({
      ...PARAMS.merge,
      expectedRevision: Date.parse('2026-11-04T10:05:00Z'),
      ...KEYED,
    });
  });

  const rateLimit = (): void => {
    world.app!.fail = new CloudPullRequestError('github-rate-limited', {
      retryAt: new Date('2026-11-12T10:30:00.000Z'),
    });
  };
  const refusals: Record<
    string,
    { kind: Kind; body?: Record<string, unknown>; fault?: () => void }
  > = {
    'a create whose base pin moved': {
      kind: 'create',
      body: { ...BODIES.create, expectedBaseBranch: 'develop' },
    },
    'a create whose head branch moved': {
      kind: 'create',
      body: { ...BODIES.create, expectedHeadBranch: 'feature/other' },
    },
    'a create at a stale head SHA': {
      kind: 'create',
      body: { ...BODIES.create, expectedHeadSha: 'd'.repeat(40) },
    },
    'a create GitHub rate limits, with its reset': {
      kind: 'create',
      fault: rateLimit,
    },
    'a merge whose base pin moved': {
      kind: 'merge',
      body: { ...BODIES.merge, expectedBaseBranch: 'main' },
    },
    'a merge whose head pin moved': {
      kind: 'merge',
      body: { ...BODIES.merge, expectedHeadBranch: 'feature/other' },
    },
    'a merge at a stale head SHA': {
      kind: 'merge',
      body: { ...BODIES.merge, expectedHeadSha: 'd'.repeat(40) },
    },
    'a merge GitHub rate limits, with its reset': {
      kind: 'merge',
      fault: rateLimit,
    },
  };

  it.each(Object.keys(refusals))(
    "refuses %s with the route's error, writing nothing",
    async (name) => {
      const { kind, body = BODIES[kind], fault = () => {} } = refusals[name]!;
      const webCore = await online();
      const route = await failure(viaRoute(kind, body, fault));
      expect(route).toMatchObject({ code: expect.any(String) });
      expect(writes).toEqual([]);
      expect(await failure(viaWebCore(webCore, kind, body, fault))).toEqual(
        route,
      );
      expect(writes).toEqual([]);
    },
  );

  // The route answers a pull request that is no longer the worktree's as
  // moved state; the merge's own notFound carries no cloud code.
  it("refuses a merge whose pull request left the checkout's branch with the route's stale-state copy, writing nothing", async () => {
    const webCore = await online();
    start('merge');
    const { rows } = await refreshCloudPullRequestOverWebCore(webCore, SCOPE);
    beforeMerge = () => {
      world.app!.git = gitSample({ branch: 'feature/other' });
    };
    expect(
      await failure(
        changeCloudPullRequestOverWebCore(
          webCore,
          SCOPE,
          rows[0]!,
          BODIES.merge,
        ),
      ),
    ).toEqual({
      name: 'CloudPullRequestRequestError',
      code: 'stale-state',
      message: CLOUD_PULL_REQUEST_ERROR_COPY['stale-state'],
      retryAt: null,
    });
    expect(writes).toEqual([]);
  });

  it('fails offline as an unreadable answer, calling neither the core nor the route', async () => {
    connectionDown = true;
    const owner = open();
    await reach(owner, 'offline');
    const row = {
      repoId: 'app',
      repoName: 'app',
      repositoryId: PARAMS.create.repositoryId,
      pullRequest: null,
    };
    expect(
      await failure(
        changeCloudPullRequestOverWebCore(owner, SCOPE, row, BODIES.create),
      ),
    ).toEqual({
      name: 'CloudPullRequestRequestError',
      code: null,
      message: "Couldn't update the pull request. Try again.",
      retryAt: null,
    });
    expect(calls).toEqual([]);
    expect(routes).toEqual([]);
  });

  it('sends the routes their requests, byte for byte, without a connection', async () => {
    start('merge');
    await requestCloudPullRequest(CHAT, 'create', BODIES.create);
    expect(
      await requestCloudPullRequestAction(CHAT, 'pr/action', BODIES.merge),
    ).toMatchObject({ pending: false });
    expect(routes).toEqual([
      {
        path: `/cloud/chats/${CHAT}/pr/create`,
        method: 'POST',
        body: JSON.stringify({
          expectedBaseBranch: 'main',
          expectedHeadBranch: 'feature/login',
          expectedHeadSha: HEAD,
        }),
      },
      {
        path: `/cloud/chats/${CHAT}/pr/action`,
        method: 'POST',
        body: JSON.stringify({
          action: 'merge',
          expectedPrNumber: 12,
          expectedBaseBranch: 'release',
          expectedHeadBranch: 'feature/login',
          expectedHeadSha: PR_HEAD,
        }),
      },
    ]);
    expect(calls).toEqual([]);
  });
});

describe("the panel's Push and Pull over worker.git.push and pull (CAN-6093)", () => {
  type GitRoute = 'git/push' | 'git/pull';
  // The body the panel sends git/push and git/pull for what it showed.
  const BODY = {
    idempotencyKey: '66666666-6666-4666-8666-666666666666',
    expectedBranch: 'feature/login',
    expectedHeadSha: HEAD,
  };
  const READ = {
    scope: SCOPE,
    revision: CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  };
  const PARAMS: Record<GitRoute, unknown> = {
    'git/push': {
      scope: SCOPE,
      remote: 'origin',
      branch: 'feature/login',
      expectedLocalHeadSha: HEAD,
      setUpstream: true,
      // The click's key: a resend after a lost answer is the same call.
      _meta: expect.objectContaining({ idempotencyKey: BODY.idempotencyKey }),
    },
    'git/pull': {
      scope: SCOPE,
      branch: 'feature/login',
      strategy: 'fast-forward',
      expected: { branch: 'feature/login' },
      expectedHeadSha: HEAD,
    },
  };
  const ROUTES: readonly GitRoute[] = ['git/push', 'git/pull'];

  const viaRoute = (route: GitRoute, body: Record<string, unknown> = BODY) =>
    requestCloudPullRequestAction(CHAT, route, body);
  const viaWebCore = (
    webCore: WebCoreConnection,
    route: GitRoute,
    body: Record<string, unknown> = BODY,
  ) => gitActionOverWebCore(webCore, SCOPE, route, body);

  it.each(ROUTES)(
    "answers the route's body for a settled %s, running Git once each",
    async (route) => {
      const webCore = await online();
      const answer = await viaRoute(route);
      expect(answer).toMatchObject({
        pending: false,
        view: { git: { branch: 'feature/login', headSha: HEAD } },
      });
      expect(await viaWebCore(webCore, route)).toEqual(answer);
      expect(posted).toHaveLength(2);
      expect(calls).toEqual([PARAMS[route], READ]);
    },
  );

  it.each(ROUTES)(
    'follows a running %s through core.operation.get to the view the route settles with',
    async (route) => {
      const webCore = await online();
      gitPlan.hold = true;
      const routeFirst = await viaRoute(route);
      expect(routeFirst).toEqual({
        pending: true,
        operationId: expect.any(String),
        view: null,
      });
      settleHeld();
      const routeLast = await viaRoute(route, {
        ...BODY,
        operationId: routeFirst.operationId,
      });
      gitPlan.hold = true;
      const first = await viaWebCore(webCore, route);
      expect(first).toEqual({ ...routeFirst, operationId: expect.any(String) });
      // Still running: one read, as a resend the route answers pending.
      const operationId = first.operationId!;
      expect(
        await viaWebCore(webCore, route, { ...BODY, operationId }),
      ).toEqual(first);
      settleHeld();
      const last = await viaWebCore(webCore, route, { ...BODY, operationId });
      expect(last).toEqual(routeLast);
      expect(routeLast).toMatchObject({ pending: false, view: { git: {} } });
      expect(calls).toEqual([
        PARAMS[route],
        { operationId },
        { operationId },
        READ,
      ]);
      // Each path posted Git once; following never posts.
      expect(posted).toHaveLength(2);
    },
  );

  it.each(ROUTES)(
    'cancels a running %s over core.operation.cancel as git/cancel does',
    async (route) => {
      const webCore = await online();
      gitPlan.hold = true;
      const routeFirst = await viaRoute(route);
      await requestCloudGitCancel(CHAT, routeFirst.operationId!);
      const routeError = await failure(
        viaRoute(route, { ...BODY, operationId: routeFirst.operationId }),
      );
      expect(routeError).toMatchObject({ code: 'cancelled' });
      const first = await viaWebCore(webCore, route);
      const operationId = first.operationId!;
      await cancelCloudGitOverWebCore(webCore, operationId);
      expect(
        await failure(viaWebCore(webCore, route, { ...BODY, operationId })),
      ).toEqual(routeError);
      expect(cancelled).toEqual([routeFirst.operationId, operationId]);
      expect(calls).toEqual([
        PARAMS[route],
        { operationId, reason: expect.any(String) },
        { operationId },
      ]);
    },
  );

  const refusals: Record<
    string,
    { route: GitRoute; body?: Record<string, unknown>; fault?: () => void }
  > = {
    'a pull at a head that moved': {
      route: 'git/pull',
      body: { ...BODY, expectedHeadSha: 'd'.repeat(40) },
    },
    'a pull on a checkout that switched branches': {
      route: 'git/pull',
      fault: () => {
        world.app!.git = gitSample({ branch: 'feature/other' });
      },
    },
    'a push on a checkout that switched branches': {
      route: 'git/push',
      fault: () => {
        world.app!.git = gitSample({ branch: 'feature/other' });
      },
    },
    'a pull Core cannot fast-forward (a conflict)': {
      route: 'git/pull',
      fault: () => {
        gitPlan.ends = {
          status: 'FAILED',
          error: { code: 'GIT_PULL_NOT_FAST_FORWARD', details: {} },
        };
      },
    },
    'a push GitHub refuses because the branch diverged': {
      route: 'git/push',
      fault: () => {
        gitPlan.ends = {
          status: 'FAILED',
          error: {
            code: 'GIT_PUSH_REJECTED',
            details: { reason: 'non_fast_forward' },
          },
        };
      },
    },
    'a push the remote refuses on a protected branch': {
      route: 'git/push',
      fault: () => {
        gitPlan.ends = {
          status: 'FAILED',
          error: {
            code: 'GIT_PUSH_REJECTED',
            details: { reason: 'protected_branch' },
          },
        };
      },
    },
  };

  it.each(Object.keys(refusals))(
    "refuses %s with the route's error",
    async (name) => {
      const { route, body = BODY, fault = () => {} } = refusals[name]!;
      const webCore = await online();
      fault();
      const routeError = await failure(viaRoute(route, body));
      expect(routeError).toMatchObject({ code: expect.any(String) });
      const routePosted = posted.length;
      expect(await failure(viaWebCore(webCore, route, body))).toEqual(
        routeError,
      );
      expect(posted).toHaveLength(routePosted * 2);
    },
  );

  it('sends the routes their requests, byte for byte, without a connection', async () => {
    gitPlan.hold = true;
    const { operationId } = await requestCloudPullRequestAction(
      CHAT,
      'git/push',
      BODY,
    );
    await requestCloudPullRequestAction(CHAT, 'git/pull', BODY);
    await requestCloudGitCancel(CHAT, operationId!);
    expect(routes).toEqual([
      {
        path: `/cloud/chats/${CHAT}/git/push`,
        method: 'POST',
        body: JSON.stringify(BODY),
      },
      {
        path: `/cloud/chats/${CHAT}/git/pull`,
        method: 'POST',
        body: JSON.stringify(BODY),
      },
      {
        path: `/cloud/chats/${CHAT}/git/cancel`,
        method: 'POST',
        body: JSON.stringify({ operationId }),
      },
    ]);
    expect(calls).toEqual([]);
  });
});

describe("the panel's Commit and Create PR chains over worker.git.* (CAN-6093)", () => {
  type Answer = Awaited<ReturnType<typeof requestCloudPullRequestAction>>;
  type Send = (body: Record<string, unknown>) => Promise<Answer>;
  const KEY = '77777777-7777-4777-8777-777777777777';
  // The bodies the panel sends pr/action for what it showed.
  const commitBody = (overrides: Record<string, unknown> = {}) => ({
    action: 'commit',
    idempotencyKey: KEY,
    expectedBranch: 'feature/login',
    expectedHeadSha: HEAD,
    push: false,
    pullFirst: false,
    ...overrides,
  });
  const createBody = (overrides: Record<string, unknown> = {}) => ({
    action: 'create_auto',
    idempotencyKey: KEY,
    expectedBaseBranch: 'main',
    expectedHeadBranch: 'feature/login',
    expectedHeadSha: HEAD,
    ...overrides,
  });

  /**
   * One request followed to its end, as the panel hook follows one: a
   * pending answer is resent with its operation, the step it names and the
   * head it starts from; `between` runs before each resend.
   */
  async function drive(
    send: Send,
    body: Record<string, unknown>,
    between: (answer: Answer) => Promise<void> | void = () => {},
  ): Promise<Answer> {
    let answer = await send(body);
    for (let resends = 0; answer.pending; resends += 1) {
      if (resends > 10) throw new Error('the chain did not settle');
      await between(answer);
      answer = await send({
        ...body,
        ...(answer.operationId ? { operationId: answer.operationId } : {}),
        ...(answer.step === undefined ? {} : { operationStep: answer.step }),
        ...(answer.headSha === undefined
          ? {}
          : { expectedHeadSha: answer.headSha }),
      });
    }
    return answer;
  }

  const viaRoute: Send = (body) =>
    requestCloudPullRequestAction(CHAT, 'pr/action', body);
  const viaWebCore =
    (webCore: WebCoreConnection): Send =>
    (body) =>
      chainCloudPullRequestOverWebCore(webCore, SCOPE, body);

  /** The world each path starts from, Git moving the checkout as Core would. */
  function start(sample: Record<string, unknown> = {}): void {
    // `remoteMoved`: GitHub's branch gained commits the checkout never fetched.
    const { remoteMoved, ...git } = sample;
    world = {
      app: { pulls: [], git: gitSample(git), mergeBaseSha: 'b'.repeat(40) },
      web: { pulls: [], git: gitSample(), mergeBaseSha: null },
    };
    operations.clear();
    bodies.clear();
    posted.length = 0;
    writes.length = 0;
    landed = 0;
    // GitHub has the head exactly when the checkout is not ahead of it.
    branchHead =
      remoteMoved === true
        ? 'e'.repeat(40)
        : git.ahead === 0
          ? HEAD
          : '9'.repeat(40);
    gitPlan.moves = true;
  }

  /** What Core and GitHub were asked to do, without either path's own keys. */
  const effects = () => ({
    git: posted.map((each) => {
      const { type, body } = Object(each);
      return { type, body };
    }),
    github: [...writes],
  });

  /** Each path from the same world: its answer and its effects. */
  async function both(
    webCore: WebCoreConnection,
    body: Record<string, unknown>,
    git: Record<string, unknown> = {},
  ) {
    start(git);
    const route = await drive(viaRoute, body);
    const routeEffects = effects();
    start(git);
    const mapped = await drive(viaWebCore(webCore), body);
    return { route, routeEffects, mapped, mappedEffects: effects() };
  }

  const commits: Record<string, Record<string, unknown>> = {
    Commit: {},
    'Commit with a message': { message: 'Fix the search form' },
    'Commit & Push': { push: true },
    'Pull, Commit & Push': { push: true, pullFirst: true },
  };

  it.each(Object.keys(commits))(
    'answers the view the route answers for %s, running the same Git at the same heads',
    async (name) => {
      const webCore = await online();
      const body = commitBody(commits[name]);
      const { route, routeEffects, mapped, mappedEffects } = await both(
        webCore,
        body,
        { behind: body.pullFirst === true ? 1 : 0 },
      );
      expect(route).toMatchObject({ pending: false, view: { git: {} } });
      expect(mapped).toEqual(route);
      expect(mappedEffects).toEqual(routeEffects);
      expect(routeEffects.git.map(({ type }) => type)).toEqual([
        ...(body.pullFirst === true ? ['PULL'] : []),
        'COMMIT',
        ...(body.push === true ? ['PUSH'] : []),
      ]);
      // The commit asks for its new head, which the next step is pinned to.
      expect(calls).toContainEqual(
        expect.objectContaining({
          expectedHeadSha: expect.any(String),
          revision: WORKER_GIT_COMMIT_SCHEMA_REVISION,
        }),
      );
    },
  );

  const creates: Record<string, Record<string, unknown>> = {
    'a clean, published worktree': { dirty: false, ahead: 0 },
    'a clean worktree ahead of GitHub': { dirty: false },
    'a clean, unpublished worktree': {
      dirty: false,
      ahead: null,
      behind: null,
      upstream: null,
    },
    'a dirty worktree': {},
    'a clean worktree behind its upstream': { dirty: false, behind: 2 },
    'a dirty worktree behind its upstream': { behind: 2 },
    // CAN-6508: the sample reads 0 behind; GitHub's compare finds the lag.
    'a clean, published worktree GitHub moved': {
      dirty: false,
      ahead: 0,
      remoteMoved: true,
    },
  };

  it.each(Object.keys(creates))(
    'creates the pull request the route creates for %s, after the same Git',
    async (name) => {
      const webCore = await online();
      const { route, routeEffects, mapped, mappedEffects } = await both(
        webCore,
        createBody(),
        creates[name],
      );
      expect(route).toMatchObject({
        pending: false,
        view: { status: { number: 12 } },
      });
      expect(mapped).toEqual(route);
      expect(mappedEffects).toEqual(routeEffects);
      expect(routeEffects.github).toHaveLength(1);
      // Behind, by Core's count or GitHub's, pulls first.
      const behind =
        Number(creates[name]!.behind ?? 0) > 0 ||
        creates[name]!.remoteMoved === true;
      expect(routeEffects.git[0]?.type === 'PULL').toBe(behind);
    },
  );

  const refusals: Record<
    string,
    {
      body: Record<string, unknown>;
      git?: Record<string, unknown>;
      /** The route samples first; the web core lets Core's head check refuse it. */
      postedThenRefused?: true;
      /** Core refuses the push: what both paths posted, in order. */
      pushRefused?: readonly string[];
    }
  > = {
    'a create whose base moved': {
      body: createBody({ expectedBaseBranch: 'develop' }),
    },
    'a create from the base branch itself': {
      body: createBody({ expectedHeadBranch: 'main' }),
    },
    'a create on a detached checkout': {
      body: createBody(),
      git: { branch: null },
    },
    'a create on a checkout of the base branch': {
      body: createBody(),
      git: { branch: 'main' },
    },
    'a create on a checkout that switched branches': {
      body: createBody(),
      git: { branch: 'feature/other' },
    },
    'a commit at a head that moved': {
      body: commitBody({ push: true, expectedHeadSha: 'd'.repeat(40) }),
      postedThenRefused: true,
    },
    // The head is the same; only the branch the user saw moved (review).
    'a commit on a checkout that switched branches at the same head': {
      body: commitBody({ push: true }),
      git: { branch: 'feature/other' },
      postedThenRefused: true,
    },
    // GitHub's branch diverged: the route's moved-state copy (staging).
    'a Commit & Push whose push GitHub refuses because the branch diverged': {
      body: commitBody({ push: true }),
      pushRefused: ['COMMIT', 'PUSH'],
    },
    'a Create PR whose push GitHub refuses because the branch diverged': {
      body: createBody(),
      pushRefused: ['COMMIT', 'PUSH'],
    },
  };

  it.each(Object.keys(refusals))(
    "refuses %s with the route's error, running the same Git",
    async (name) => {
      const {
        body,
        git = {},
        postedThenRefused,
        pushRefused = [],
      } = refusals[name]!;
      const diverged = (): void => {
        if (pushRefused.length > 0)
          gitPlan.refuses = {
            type: 'PUSH',
            error: {
              code: 'GIT_PUSH_REJECTED',
              details: { reason: 'non_fast_forward' },
            },
          };
      };
      const webCore = await online();
      start(git);
      diverged();
      const routeError = await failure(drive(viaRoute, body));
      expect(routeError).toMatchObject({ code: expect.any(String) });
      if (pushRefused.length > 0)
        expect(routeError).toMatchObject({
          code: 'stale-state',
          message: CLOUD_PULL_REQUEST_ERROR_COPY['stale-state'],
        });
      const routeEffects = effects();
      start(git);
      diverged();
      expect(await failure(drive(viaWebCore(webCore), body))).toEqual(
        routeError,
      );
      expect(routeEffects.git.map(({ type }) => type)).toEqual(pushRefused);
      // Nothing runs after the refused step.
      expect(effects().git.map(({ type }) => type)).toEqual(
        postedThenRefused ? ['COMMIT'] : pushRefused,
      );
      // A commit Core refused left the checkout where it was.
      if (postedThenRefused) expect(world.app!.git!.headSha).toBe(HEAD);
      expect(routeEffects.github).toEqual([]);
      expect(effects().github).toEqual([]);
    },
  );

  it.each(['commit', 'create_auto'] as const)(
    'stops a %s chain cancelled while its commit runs, starting nothing after it',
    async (action) => {
      const webCore = await online();
      const body =
        action === 'commit' ? commitBody({ push: true }) : createBody();
      const cancelling =
        (cancel: (operationId: string) => Promise<void>) =>
        async (answer: Answer) => {
          if (answer.operationId) await cancel(answer.operationId);
        };
      start();
      gitPlan.hold = true;
      const routeError = await failure(
        drive(
          viaRoute,
          body,
          cancelling((id) => requestCloudGitCancel(CHAT, id)),
        ),
      );
      expect(routeError).toMatchObject({ code: 'cancelled' });
      const routeEffects = effects();
      start();
      gitPlan.hold = true;
      expect(
        await failure(
          drive(
            viaWebCore(webCore),
            body,
            cancelling((id) => cancelCloudGitOverWebCore(webCore, id)),
          ),
        ),
      ).toEqual(routeError);
      expect(effects()).toEqual(routeEffects);
      expect(routeEffects.git.map(({ type }) => type)).toEqual(['COMMIT']);
    },
  );

  it('follows a running step to the head it left, as the route does', async () => {
    const webCore = await online();
    const body = commitBody({ push: true, pullFirst: true });
    const settling = () => settleHeld();
    start({ behind: 1 });
    gitPlan.hold = true;
    const route = await drive(viaRoute, body, () => {
      settling();
      gitPlan.hold = true;
    });
    const routeEffects = effects();
    start({ behind: 1 });
    gitPlan.hold = true;
    const mapped = await drive(viaWebCore(webCore), body, () => {
      settling();
      gitPlan.hold = true;
    });
    expect(mapped).toEqual(route);
    expect(effects()).toEqual(routeEffects);
    expect(routeEffects.git.map(({ type }) => type)).toEqual([
      'PULL',
      'COMMIT',
      'PUSH',
    ]);
  });
});

describe("the panel's Changed files and diff over worker.git.diff.get revision 2 (CAN-6093)", () => {
  const MOVED = 'd'.repeat(40);
  const file = (
    filePath: string,
    status: string,
    counts: [number, number] | null,
    extra: Record<string, unknown> = {},
  ) => ({
    filePath,
    status,
    previousPath: null,
    staged: null,
    insertions: counts?.[0] ?? null,
    deletions: counts?.[1] ?? null,
    binary: false,
    ...extra,
  });
  const APP_CHANGES = (): ChangeSet => ({
    mergeBaseSha: 'b'.repeat(40),
    files: {
      uncommitted: [
        file('src/a.ts', 'modified', [3, 1], { staged: true }),
        file('logo.png', 'added', null, { staged: false, binary: true }),
        file('new name.ts', 'renamed', [0, 0], { previousPath: 'old.ts' }),
        file('notes.txt', 'untracked', [2, 0], { staged: false }),
      ],
      committed: [
        file('src/b.ts', 'added', [10, 0]),
        file('gone.ts', 'deleted', [0, 7]),
        file('mode.sh', 'type_changed', [0, 0]),
      ],
    },
    truncated: { committed: true },
    patches: {
      'logo.png': { patch: '', binary: true, truncated: false },
      'src/b.ts': {
        patch: 'diff --git a/src/b.ts b/src/b.ts\n+'.padEnd(80, 'x'),
        binary: false,
        truncated: true,
      },
    },
  });
  const WEB_CHANGES = (): ChangeSet => ({
    mergeBaseSha: null,
    files: {
      uncommitted: [file('web.ts', 'modified', [1, 1], { staged: false })],
      committed: [file('web.ts', 'modified', [4, 0])],
    },
  });
  const REFUSED_BASE = new CoreApiError(
    409,
    'No merge base',
    'GIT_MERGE_BASE_NOT_FOUND',
  );

  /** The panel's web core target: the ids the preceding refresh listed. */
  const target = (webCore: WebCoreConnection): CloudGitWebCoreTarget => ({
    connection: webCore,
    scope: SCOPE,
    repositories: async () =>
      (await refreshCloudPullRequestOverWebCore(webCore, SCOPE)).rows,
  });

  /** One refresh of the panel's lists through the loader, either way. */
  async function lists(
    webCore: WebCoreConnection | null,
    previous?: RemoteControlChangedFiles,
  ): Promise<RemoteControlChangedFiles | undefined> {
    let published: RemoteControlChangedFiles | undefined;
    const loader = createCloudWorktreeChangesLoader({
      fetchChanges: fetchCloudGitChanges,
      webCore: () => (webCore === null ? null : target(webCore)),
      publish: (_id, value) => {
        published = value;
      },
      read: () => previous,
    });
    await loader.refresh({
      workspaceLocalId: 'ws-local',
      worktreeLocalId: 'wt-local',
      chatId: CHAT,
    });
    return published;
  }

  /** Each distinct Core sample, key order aside. */
  const sorted = (reads: readonly Record<string, unknown>[]): string[] =>
    [
      ...new Set(
        reads.map((read) => JSON.stringify(read, Object.keys(read).sort())),
      ),
    ].sort();

  /** The route's answer and Core's reads, then the web core's, from one setup. */
  async function both<T>(
    setup: () => void,
    read: (webCore: WebCoreConnection | null) => Promise<T>,
    sameReads = true,
  ): Promise<{ route: T; core: T; diffCalls: unknown[] }> {
    const webCore = await online();
    setup();
    coreReads.length = 0;
    const route = await read(null);
    const routeReads = sorted(coreReads);
    expect(calls).toEqual([]);
    setup();
    coreReads.length = 0;
    routes.length = 0;
    const core = await read(webCore);
    // The same Core samples, base included: it comes from the worktree row.
    if (sameReads) expect(sorted(coreReads)).toEqual(routeReads);
    expect(routes).toEqual([]);
    return {
      route,
      core,
      diffCalls: calls.filter((call) => 'head' in call),
    };
  }

  const cases: Record<string, () => void> = {
    'a single repository with staged, binary, renamed and untracked changes and a truncated committed listing':
      () => {
        changeSets = { 'mount-app': APP_CHANGES() };
      },
    'a multi-repository worktree whose member has no merge base': () => {
      mockTarget.current = multi();
      changeSets = {
        'mount-app': APP_CHANGES(),
        'mount-web': { ...WEB_CHANGES(), refuse: { committed: REFUSED_BASE } },
      };
    },
    'a head that moved between the two scopes, read again': () => {
      changeSets = {
        'mount-app': { ...APP_CHANGES(), moveOnce: { committed: MOVED } },
      };
    },
    'a sleeping sandbox, keeping the lists shown before': () => {
      changeSets = {
        'mount-app': {
          ...APP_CHANGES(),
          refuse: {
            uncommitted: new CoreApiError(409, 'asleep', 'SANDBOX_NOT_READY'),
          },
        },
      };
    },
  };

  it.each(Object.keys(cases))(
    'lists the route’s changed files for %s',
    async (name) => {
      const previous: RemoteControlChangedFiles = {
        workspaceLocalId: 'ws-local',
        worktreeLocalId: 'wt-local',
        uncommitted: [{ filePath: 'shown.ts', status: 'modified' }],
        committed: [],
      };
      const { route, core, diffCalls } = await both(cases[name]!, (webCore) =>
        lists(webCore, previous),
      );
      expect(core).toEqual(route);
      expect(route?.uncommitted.length).toBeGreaterThan(0);
      // Each scope of each repository the refresh listed, at revision 2,
      // the committed one from the base the worktree row records.
      const repoIds =
        Reflect.get(Object(mockTarget.current), 'repositories') === undefined
          ? [APP.externalId]
          : ['__workspace_root__', 'web'];
      expect(diffCalls).toEqual(
        expect.arrayContaining(
          repoIds.flatMap((repoId) => [
            {
              scope: SCOPE,
              repoId,
              base: 'HEAD',
              head: 'WORKTREE',
              revision: WORKER_GIT_DIFF_SCHEMA_REVISION,
            },
            {
              scope: SCOPE,
              repoId,
              head: 'HEAD',
              revision: WORKER_GIT_DIFF_SCHEMA_REVISION,
            },
          ]),
        ),
      );
      if (name.startsWith('a head that moved'))
        expect(diffCalls).toHaveLength(4);
    },
  );

  const diffs: Record<string, { setup: () => void; request: object }> = {
    "an uncommitted file's patch": {
      setup: cases[Object.keys(cases)[0]!]!,
      request: { repoId: 'mount-app', path: 'src/a.ts', source: 'uncommitted' },
    },
    'a committed file whose patch was cut, with its range': {
      setup: cases[Object.keys(cases)[0]!]!,
      request: { repoId: 'mount-app', path: 'src/b.ts', source: 'committed' },
    },
    'a binary file': {
      setup: cases[Object.keys(cases)[0]!]!,
      request: { repoId: 'mount-app', path: 'logo.png', source: 'uncommitted' },
    },
    "a multi-repository member's file": {
      setup: () => {
        mockTarget.current = multi();
        changeSets = { 'mount-app': APP_CHANGES(), 'mount-web': WEB_CHANGES() };
      },
      request: { repoId: 'web', path: 'web.ts', source: 'committed' },
    },
  };

  it.each(Object.keys(diffs))('reads the route’s diff for %s', async (name) => {
    const { setup, request } = diffs[name]!;
    const payload = {
      workspaceId: 'ws-local',
      worktreeId: 'wt-local',
      ...request,
    };
    const { route, core, diffCalls } = await both(setup, (webCore) =>
      webCore === null
        ? readCloudWorktreeDiff(payload, CHAT)
        : readCloudWorktreeDiffOverWebCore(payload, target(webCore)),
    );
    expect(core).toEqual(route);
    expect(route.patch).toBeDefined();
    // The patch and the roster beside it.
    expect(diffCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          paths: [Reflect.get(request, 'path')],
          revision: WORKER_GIT_DIFF_SCHEMA_REVISION,
        }),
        expect.not.objectContaining({ paths: expect.anything() }),
      ]),
    );
    expect(diffCalls).toHaveLength(2);
  });

  it("refuses a diff Core cannot compare with the route's copy and code", async () => {
    const payload = {
      workspaceId: 'ws-local',
      worktreeId: 'wt-local',
      repoId: 'mount-app',
      path: 'src/b.ts',
      source: 'committed' as const,
    };
    const caught = (answer: Promise<unknown>) =>
      answer.then(
        () => {
          throw new Error('expected a refusal');
        },
        (error: Error & { code?: string }) => ({
          message: error.message,
          code: error.code,
        }),
      );
    const { route, core } = await both(
      () => {
        changeSets = {
          'mount-app': {
            ...APP_CHANGES(),
            refuse: {
              committed: new CoreApiError(409, 'gone', 'GIT_BASE_NOT_FOUND'),
            },
          },
        };
      },
      (webCore) =>
        caught(
          webCore === null
            ? readCloudWorktreeDiff(payload, CHAT)
            : readCloudWorktreeDiffOverWebCore(payload, target(webCore)),
        ),
      // The route reads the patch beside the refused listing; the query stops.
      false,
    );
    expect(core).toEqual(route);
    expect(route.code).toBe('GIT_BASE_NOT_FOUND');
  });

  it.each(['../secrets.txt', 'src/../../etc/passwd', '/etc/passwd', 'C:\\x'])(
    'refuses the path %s as invalid_argument before reading anything',
    async (path) => {
      changeSets = { 'mount-app': APP_CHANGES() };
      const webCore = await online();
      const reply = await webCore.invoker.request('worker.git.diff.get', {
        scope: SCOPE,
        repoId: 'mount-app',
        base: 'HEAD',
        head: 'WORKTREE',
        paths: ['src/a.ts', path],
      });
      expect(reply).toMatchObject({
        ok: false,
        error: { kind: 'invalid_argument' },
      });
      expect(coreReads).toEqual([]);
    },
  );

  it('sends the routes their requests, byte for byte, without a connection', async () => {
    changeSets = { 'mount-app': APP_CHANGES() };
    await lists(null);
    await readCloudWorktreeDiff(
      {
        workspaceId: 'ws-local',
        worktreeId: 'wt-local',
        repoId: 'mount-app',
        path: 'src/a.ts',
        source: 'uncommitted',
      },
      CHAT,
    );
    expect(routes).toEqual([
      {
        path: `/cloud/chats/${CHAT}/git/changes?scope=uncommitted&wake=false`,
        method: 'GET',
      },
      {
        path: `/cloud/chats/${CHAT}/git/changes?scope=committed&wake=false`,
        method: 'GET',
      },
      {
        path: `/cloud/chats/${CHAT}/git/diff?scope=uncommitted&wake=false&repoId=mount-app&path=src%2Fa.ts`,
        method: 'GET',
      },
      {
        path: `/cloud/chats/${CHAT}/git/changes?scope=uncommitted&wake=false&repoId=mount-app`,
        method: 'GET',
      },
    ]);
    expect(calls).toEqual([]);
  });
  it('refuses revision 3, which only a desktop worker serves, before reading anything (CAN-4729)', async () => {
    const readWorktree = jest.fn();
    const core = jest.fn();
    const refused = await getWebCoreGitDiff(
      webCoreTestSession(7),
      {
        scope: SCOPE,
        repoId: '__workspace_root__',
        base: 'HEAD',
        head: 'WORKTREE',
        revision: WORKER_GIT_DIFF_READS_REVISION,
      },
      { readWorktree, core },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(WebCoreError);
    expect(refused).toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    expect(readWorktree).not.toHaveBeenCalled();
    expect(core).not.toHaveBeenCalled();
  });
});
