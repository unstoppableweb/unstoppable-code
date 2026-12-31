// CAN-4109: the daemon's GitHub broker sends only GraphQL queries, and only
// inside a pull request dispatch, handing each HTTP request to the host's
// transport with an audience naming the dispatch's operation and key.
import type { GitHubCredentialAudience } from '../../git/github-credential-lease';
import type { GitHubBrokerResult } from '../broker/broker';
import { GitHubBrokerError } from '../broker/errors';
import {
  createDaemonGitHubBroker,
  isGitHubQueryDocument,
  type DaemonGitHubBroker,
  type DaemonGitHubReadBroker,
  type GitHubReadDocuments,
  type GitHubReadOperation,
  type GitHubSendRequest,
} from '../daemon-github-broker';
import {
  buildPullRequestSweepDocuments,
  isGraphQlRateLimited,
  isPullRequestSweepDocument,
  OPEN_PR_GRAPHQL_STATE_QUERY,
  PULL_REQUEST_SWEEP_CHUNK_SIZE,
  PullRequestSweepBatchError,
  validatePullRequestSweepEnvelope,
} from '../pr-sweep';
import { registerPrSweepDecodeSuite } from './pr-sweep-decode-suite';
import { registerPrPollerSweepSuite } from './pr-poller-sweep-suite';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import { isRecord } from '../../type-guards';
import {
  buildFallbackPrStatus,
  buildMergeConflictSnapshot,
  buildPersistedPrSnapshot,
  buildPrStatus,
  getPrState,
  hasMergeConflicts,
  mapActor,
  mapCommentBase,
  mapPrLabels,
  toPullRequestListItem,
} from '../pr-tracking-snapshot';
import {
  dedupeCheckRuns,
  deriveOverallCheckStatus,
  deriveOverallReviewStatus,
  isInternalCheck,
  mapCheckRunExecutionState,
  mapCheckRunStatus,
  mapCheckRunToDetail,
  mapCheckRunToSnapshot,
  mapReviewState,
  PR_BODY_MAX_LENGTH,
  reduceReviewers,
  toCheckRunRecord,
  type GitHubCheckRunRecord,
  type GitHubPullRequestListItem,
} from '../pr-tracking-model';
import {
  COMMENTS_FETCH_RATE_LIMIT_FLOOR,
  createPrTrackingReader,
} from '../pr-tracking-reader';
import type {
  PrTrackingDispatchScope,
  PrTrackingReader,
  TrackedPullRequestRead,
} from '../pr-tracking-snapshot';
import {
  applyOpenPrGraphQlPage,
  finishOpenPrGraphQlState,
  hasOnlyQueueEventsErrors,
  initialOpenPrGraphQlProgress,
  OPEN_PR_GRAPHQL_MAX_PAGES,
  parseQueueTimelinePage,
  QUEUE_EVENTS_PAGE_SIZE,
  readMergeQueueEstimatedSeconds,
  readOpenPrPullRequest,
  readPrMergeQueueMembership,
  reusablePrGraphQlState,
  salvageQueueEventsErrorData,
  toMergeQueueSnapshot,
  toMergeQueueStatus,
  type OpenPrGraphQlProgress,
  type OpenPrGraphQlState,
} from '../pr-tracking-graphql';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename as fsRename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { APP_SCOPE_PROJECT_IDS } from '@canopy/protocol/chat-targets';
import { w5RecordPathFor } from '../../w5/record-port/contract';
import {
  createDaemonPullRequestHost,
  createRecordedGitHubRepositories,
  githubRepositoryOfRemote,
} from '../daemon-pull-request-host';
import type * as StoreModule from '../pr-state-store';
import type { GitHubRequestHandle } from '../request-handle';
import { createDaemonWorkspaceContextStore } from '../../workspace/daemon-workspace-context';
import { registerPrPollerRefreshSuite } from './pr-poller-refresh-suite';
import { registerPrPollerAdvanceSuite } from './pr-poller-advance-suite';
import {
  RepoRulesStateStore,
  repoRulesStoreErrorCode,
} from '../../workspace/repo-rules-store';

const QUERY =
  'query Status($owner: String!) { repository(owner: $owner) { id } }';
const LIST_QUERY =
  'query List($owner: String!) { repository(owner: $owner) { pullRequests(first: 1) { totalCount } } }';
const VIEWER_QUERY = '{ viewer { login } }';

let sent: {
  audience: GitHubCredentialAudience;
  githubCliScope?: string;
  credentialScope?: string;
  method?: string;
  path?: string;
  body?: string;
  ifNoneMatch?: string;
}[];
let respond: () => Response;
let held: Promise<void>;
let broker: DaemonGitHubBroker;

beforeEach(() => {
  sent = [];
  held = Promise.resolve();
  respond = (): Response =>
    new Response(JSON.stringify({ data: { repository: { id: 'R1' } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  broker = createDaemonGitHubBroker({
    documents: {
      'core.pullRequest.get': [QUERY],
      'core.pullRequest.list': [QUERY, LIST_QUERY],
      'core.pullRequest.mergeQueue.get': [QUERY],
      'core.pullRequest.referencePreview.read': [QUERY],
      'core.pullRequest.poller.poll': [OPEN_PR_GRAPHQL_STATE_QUERY],
      'core.pullRequest.create': [],
      'core.pullRequest.update': [],
      'core.pullRequest.merge': [QUERY],
      'core.pullRequest.close': [],
      'core.pullRequest.reopen': [],
      'core.pullRequest.labels.replace': [],
      'core.pullRequest.reviewers.request': [],
    },
    log: () => undefined,
    transport: async ({
      audience,
      githubCliScope,
      credentialScope,
      method,
      path,
      body,
      ifNoneMatch,
    }) => {
      sent.push({
        audience,
        ...(githubCliScope === undefined ? {} : { githubCliScope }),
        ...(credentialScope === undefined ? {} : { credentialScope }),
        ...(method === undefined ? {} : { method }),
        ...(path === undefined ? {} : { path }),
        ...(body === undefined ? {} : { body }),
        ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
      });
      await held;
      return respond();
    },
  });
});

afterEach(() => {
  broker.shutdown();
});

function read(
  operation: GitHubReadOperation,
  query = QUERY,
  route = 'POST /graphql',
): Promise<unknown> {
  return broker.dispatch(operation, async () => {
    const result = await broker.current().execute(
      async (client) => {
        const response = await client.request(route, {
          query,
          variables: { owner: 'acme' },
        });
        return {
          status: response.status,
          headers: response.headers,
          data: response.data,
        };
      },
      {
        priority: 'interactive',
        operation: 'read',
        idempotency: 'safe',
        timeoutMs: 5_000,
        resource: 'graphql',
      },
    );
    return result.kind === 'read' ? result.data : result;
  });
}

describe('the daemon GitHub broker (CAN-4109)', () => {
  it("sends a query with the dispatch's operation as its audience", async () => {
    await expect(read('core.pullRequest.get')).resolves.toEqual({
      data: { repository: { id: 'R1' } },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.audience.operation).toBe('core.pullRequest.get');
    expect(sent[0]?.audience.key).toMatch(/\S/);
    expect(sent[0]?.body).toBe(
      JSON.stringify({ query: QUERY, variables: { owner: 'acme' } }),
    );
  });

  it('gives every dispatch its own key', async () => {
    await read('core.pullRequest.list');
    await read('core.pullRequest.list');
    await read('core.pullRequest.mergeQueue.get');
    expect(sent.map(({ audience }) => audience.operation)).toEqual([
      'core.pullRequest.list',
      'core.pullRequest.list',
      'core.pullRequest.mergeQueue.get',
    ]);
    expect(new Set(sent.map(({ audience }) => audience.key)).size).toBe(3);
  });

  it.each([
    [
      'a mutation',
      'mutation { addStar(input: {}) { clientMutationId } }',
      'POST /graphql',
    ],
    ['a subscription', 'subscription { ping }', 'POST /graphql'],
    ['a query beside a mutation', `${QUERY} mutation M { x }`, 'POST /graphql'],
    ['a REST route', QUERY, 'GET /repos/{owner}/{repo}'],
    ['a REST write', QUERY, 'PUT /repos/{owner}/{repo}/pulls/1/merge'],
  ])('refuses %s before the transport', async (_, query, route) => {
    await expect(
      read('core.pullRequest.get', query, route),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);
  });

  it.each([
    ['a query on no list', 'core.pullRequest.list', VIEWER_QUERY],
    ["another read's query", 'core.pullRequest.get', LIST_QUERY],
    [
      'a list query for the merge queue',
      'core.pullRequest.mergeQueue.get',
      LIST_QUERY,
    ],
  ] as const)(
    'refuses %s before the transport',
    async (_, operation, query) => {
      await expect(read(operation, query)).rejects.toMatchObject({
        code: 'permission_denied',
      });
      expect(sent).toEqual([]);
    },
  );

  it("sends a query on the operation's list", async () => {
    await read('core.pullRequest.list', LIST_QUERY);
    expect(
      sent.map(({ body }) => JSON.parse(body ?? 'null') as unknown),
    ).toEqual([{ query: LIST_QUERY, variables: { owner: 'acme' } }]);
  });

  it('keeps a shared read authorized after the dispatch that started it ends', async () => {
    let open: () => void = () => undefined;
    held = new Promise((settle) => {
      open = settle;
    });
    let shared: Promise<unknown> = Promise.resolve();
    await broker.dispatch('core.pullRequest.get', () => {
      shared = broker.current().execute(
        async (client) => {
          const response = await client.request('POST /graphql', {
            query: QUERY,
          });
          return {
            status: response.status,
            headers: response.headers,
            data: response.data,
          };
        },
        {
          priority: 'interactive',
          operation: 'read',
          idempotency: 'safe',
          timeoutMs: 5_000,
          resource: 'graphql',
        },
      );
      return Promise.resolve();
    });
    const joined = broker.dispatch('core.pullRequest.get', () => shared);
    open();
    await expect(joined).resolves.toMatchObject({
      kind: 'read',
      data: { data: { repository: { id: 'R1' } } },
    });
    expect(sent).toHaveLength(1);
  });

  it('refuses a broker kept past its dispatch before the transport', async () => {
    let kept: ReturnType<DaemonGitHubBroker['current']> | undefined;
    await broker.dispatch('core.pullRequest.get', () => {
      kept = broker.current();
      return Promise.resolve();
    });
    if (!kept) throw new Error('no broker was captured');
    await expect(
      kept.execute(
        async (client) => {
          const response = await client.request('POST /graphql', {
            query: QUERY,
          });
          return {
            status: response.status,
            headers: response.headers,
            data: response.data,
          };
        },
        {
          priority: 'interactive',
          operation: 'read',
          idempotency: 'safe',
          timeoutMs: 5_000,
          resource: 'graphql',
        },
      ),
    ).rejects.toMatchObject({ code: 'not_authenticated' });
    expect(sent).toEqual([]);
  });

  it('serves no broker outside a dispatch, or after one ends', async () => {
    expect(() => broker.current()).toThrow(
      'The daemon reads GitHub only inside a pull request dispatch.',
    );
    let later: Promise<unknown> = Promise.resolve();
    await broker.dispatch('core.pullRequest.get', () => {
      later = new Promise((settle) => setTimeout(settle, 0)).then((): unknown =>
        broker.current(),
      );
      return Promise.resolve();
    });
    await expect(later).rejects.toMatchObject({ code: 'not_authenticated' });
    expect(sent).toEqual([]);
  });

  it('reports a rejected credential as not authenticated', async () => {
    respond = (): Response =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    await expect(read('core.pullRequest.get')).rejects.toMatchObject({
      code: 'not_authenticated',
      status: 401,
    });
  });
});

function send(
  operation: GitHubReadOperation,
  request: GitHubSendRequest,
): Promise<unknown> {
  return broker.dispatch(operation, async () => {
    const result = await broker.current().execute(
      async (client) => {
        const response = await client.send(request);
        return {
          status: response.status,
          headers: response.headers,
          data: response.data,
        };
      },
      {
        priority: 'interactive',
        operation: 'read',
        idempotency: 'safe',
        timeoutMs: 5_000,
      },
    );
    return result.data;
  });
}

describe("the daemon GitHub broker's write calls (CAN-9259)", () => {
  it("hands a write's own call to the transport with its method, path and body", async () => {
    await send('core.pullRequest.merge', {
      method: 'PUT',
      path: '/repos/acme/widgets/pulls/7/merge',
      body: { merge_method: 'merge', sha: 'a'.repeat(40) },
    });
    const anyKey: unknown = expect.any(String);
    expect(sent).toEqual([
      {
        audience: {
          operation: 'core.pullRequest.merge',
          key: anyKey,
        },
        method: 'PUT',
        path: '/repos/acme/widgets/pulls/7/merge',
        body: JSON.stringify({ merge_method: 'merge', sha: 'a'.repeat(40) }),
      },
    ]);
  });

  it.each([
    ['a read', 'core.pullRequest.get', 'GET', '/repos/acme/widgets/pulls/7'],
    [
      'a merge in an update',
      'core.pullRequest.update',
      'PUT',
      '/repos/acme/widgets/pulls/7/merge',
    ],
    [
      'a create in a merge',
      'core.pullRequest.merge',
      'POST',
      '/repos/acme/widgets/pulls',
    ],
    ['another path', 'core.pullRequest.merge', 'GET', '/user'],
    [
      'a dot-dot path',
      'core.pullRequest.create',
      'GET',
      '/repos/acme/widgets/branches/..',
    ],
    [
      'an owner with an encoded slash',
      'core.pullRequest.merge',
      'GET',
      '/repos/acme%2Fx/widgets',
    ],
    [
      'a pull request list with other parameters',
      'core.pullRequest.create',
      'GET',
      '/repos/acme/widgets/pulls?state=all',
    ],
  ] as const)(
    'refuses %s before the transport',
    async (_name, operation, method, path) => {
      await expect(send(operation, { method, path })).rejects.toMatchObject({
        code: 'permission_denied',
      });
      expect(sent).toEqual([]);
    },
  );

  it('sends a write for a repository named my..repo', async () => {
    await send('core.pullRequest.update', {
      method: 'PATCH',
      path: '/repos/acme/my..repo/pulls/7',
      body: { title: 'T' },
    });
    expect(sent.map(({ path }) => path)).toEqual([
      '/repos/acme/my..repo/pulls/7',
    ]);
  });

  it('sends a branch read for a branch with an encoded slash', async () => {
    await send('core.pullRequest.create', {
      method: 'GET',
      path: '/repos/acme/widgets/branches/feature%2Fx',
    });
    expect(sent.map(({ path }) => path)).toEqual([
      '/repos/acme/widgets/branches/feature%2Fx',
    ]);
  });

  it.each([
    [
      'an encoded dot-dot segment',
      'core.pullRequest.create',
      'GET',
      '/repos/acme/widgets/branches/%2e%2e',
    ],
    [
      'an encoded dot segment',
      'core.pullRequest.create',
      'GET',
      '/repos/acme/widgets/branches/%2E',
    ],
    [
      'a dot-dot repository',
      'core.pullRequest.update',
      'PATCH',
      '/repos/acme/../pulls/7',
    ],
    [
      'a branch that decodes to a traversal',
      'core.pullRequest.create',
      'GET',
      '/repos/acme/widgets/branches/..%2F..%2Fpulls',
    ],
    [
      'an encoded branch traversal',
      'core.pullRequest.create',
      'GET',
      '/repos/acme/widgets/branches/%2e%2e%2Fpulls',
    ],
    [
      'invalid percent-encoding',
      'core.pullRequest.create',
      'GET',
      '/repos/acme/widgets/branches/%zz',
    ],
  ] as const)(
    'refuses %s before the transport',
    async (_name, operation, method, path) => {
      await expect(
        send(operation, { method, path, body: { title: 'T' } }),
      ).rejects.toMatchObject({ code: 'permission_denied' });
      expect(sent).toEqual([]);
    },
  );

  it('refuses any GraphQL document other than the merge queue state query', async () => {
    for (const query of [
      QUERY,
      'mutation { enqueuePullRequest(input: {}) { clientMutationId } }',
    ])
      await expect(
        send('core.pullRequest.merge', {
          method: 'POST',
          path: '/graphql',
          body: { query, variables: {} },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);
  });

  it('sends no write call outside a dispatch', async () => {
    let kept: DaemonGitHubReadBroker | undefined;
    await broker.dispatch('core.pullRequest.merge', () => {
      kept = broker.current();
      return Promise.resolve();
    });
    await expect(
      kept?.execute(
        async (client) => {
          await client.send({ method: 'GET', path: '/repos/acme/widgets' });
          return { status: 200, data: null };
        },
        {
          priority: 'interactive',
          operation: 'read',
          idempotency: 'safe',
          timeoutMs: 5_000,
        },
      ),
    ).rejects.toBeDefined();
    expect(sent).toEqual([]);
  });
});

describe('isGitHubQueryDocument (CAN-4109)', () => {
  it.each([
    QUERY,
    '{ viewer { login } }',
    'query A { a } fragment F on Repository { id }',
    '# mutation in a comment\nquery { a }',
    'query { search(query: "mutation subscription") { a } }',
    'query ($mutation: Int) { a }',
  ])('accepts %j', (document) => {
    expect(isGitHubQueryDocument(document)).toBe(true);
  });

  it.each([
    '',
    'query',
    'mutation { a }',
    'subscription { a }',
    'query { a } mutation { b }',
    'query { a }}',
    '{ a',
  ])('refuses %j', (document) => {
    expect(isGitHubQueryDocument(document)).toBe(false);
  });
});

// CAN-4109 E1: the daemon's pull request host resolves write access as it
// does a read, except in the shared container viewer, which it still reads
// but resolves nothing for a write before any origin read.
describe('daemon pull request host writes (CAN-9259)', () => {
  const WORKSPACE = '3f2a5c1e-8b7d-4e21-9a0f-6c5d4b3a2e1f';
  const github = {} as GitHubRequestHandle;

  function dataRootWith(
    document: Record<string, unknown>,
    workspaceId: string = WORKSPACE,
  ): string {
    const dataRoot = mkdtempSync(join(tmpdir(), 'daemon-pr-host-'));
    const file = w5RecordPathFor(join(dataRoot, 'workspaces'), {
      kind: 'manifest',
      workspaceId,
    });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, ...document }));
    return dataRoot;
  }

  it('resolves a writable workspace for write access as it does for read (E1)', async () => {
    const host = createDaemonPullRequestHost({
      github,
      dataRoot: dataRootWith({
        type: 'single-repo',
        repoPath: '/repos/widgets',
      }),
      readOriginUrl: () => Promise.resolve('git@github.com:acme/widgets.git'),
    });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE }, 'write'),
    ).resolves.toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('refuses write access in the shared container viewer, which it still reads (E1)', async () => {
    const reads: string[] = [];
    const host = createDaemonPullRequestHost({
      github,
      dataRoot: dataRootWith(
        { type: 'single-repo', repoPath: '/repos/widgets' },
        APP_SCOPE_PROJECT_IDS.sharedContainerViewer,
      ),
      readOriginUrl: (repoPath) => {
        reads.push(repoPath);
        return Promise.resolve('git@github.com:acme/widgets.git');
      },
    });
    const viewer = {
      workspaceId: APP_SCOPE_PROJECT_IDS.sharedContainerViewer,
    };
    await expect(host.resolveRepository(viewer, 'write')).resolves.toBeNull();
    expect(reads).toEqual([]);
    await expect(host.resolveRepository(viewer, 'read')).resolves.toEqual({
      owner: 'acme',
      repo: 'widgets',
    });
  });
});

// CAN-9488: restored from ba690578057^1 (daemon-pull-request-host.test.ts).
describe('Daemon pull request host fail-closed reads (CAN-9396 E1)', () => {
  const WORKSPACE = '3f2a5c1e-8b7d-4e21-9a0f-6c5d4b3a2e1f';
  const github = {} as GitHubRequestHandle;

  function dataRootWith(document: Record<string, unknown>): string {
    const dataRoot = mkdtempSync(join(tmpdir(), 'daemon-pr-host-'));
    const file = w5RecordPathFor(join(dataRoot, 'workspaces'), {
      kind: 'manifest',
      workspaceId: WORKSPACE,
    });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, ...document }));
    return dataRoot;
  }

  it.each([
    ['https://github.com/acme/widgets.git', { owner: 'acme', repo: 'widgets' }],
    // Electron main's parseGitHubRemote reads http origins too.
    ['http://github.com/acme/widgets.git', { owner: 'acme', repo: 'widgets' }],
    [
      'http://token@github.com/acme/widgets',
      { owner: 'acme', repo: 'widgets' },
    ],
    [
      'https://token@github.com/acme/widgets',
      { owner: 'acme', repo: 'widgets' },
    ],
    ['git@github.com:acme/widgets.git', { owner: 'acme', repo: 'widgets' }],
    [
      'ssh://git@github.com/acme/widgets.git',
      { owner: 'acme', repo: 'widgets' },
    ],
    ['https://gitlab.com/acme/widgets.git', null],
    ['git@github.com:acme/widgets/extra.git', null],
  ])('reads %s as %j', (url, expected) => {
    expect(githubRepositoryOfRemote(url)).toEqual(expected);
  });

  it("resolves a single-repo workspace's own repository from origin", async () => {
    const reads: string[] = [];
    const host = createDaemonPullRequestHost({
      github,
      dataRoot: dataRootWith({
        type: 'single-repo',
        repoPath: '/repos/widgets',
      }),
      readOriginUrl: (repoPath) => {
        reads.push(repoPath);
        return Promise.resolve('git@github.com:acme/widgets.git');
      },
    });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE }, 'read'),
    ).resolves.toEqual({ owner: 'acme', repo: 'widgets' });
    expect(reads).toEqual(['/repos/widgets']);
  });

  it('resolves a multi-repo member by id, and nothing for an unknown id', async () => {
    const host = createDaemonPullRequestHost({
      github,
      dataRoot: dataRootWith({
        type: 'multi-repo',
        sourceRepoPath: '/repos/source',
        repos: [{ id: 'api', repoPath: '/repos/api' }],
      }),
      readOriginUrl: (repoPath) =>
        Promise.resolve(
          repoPath === '/repos/api'
            ? 'https://github.com/acme/api'
            : 'https://github.com/acme/source',
        ),
    });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE, repoId: 'api' }, 'read'),
    ).resolves.toEqual({ owner: 'acme', repo: 'api' });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE, repoId: 'web' }, 'read'),
    ).resolves.toBeNull();
  });

  it('resolves nothing for write access, a missing manifest or a failed origin read', async () => {
    const dataRoot = dataRootWith({
      type: 'single-repo',
      repoPath: '/repos/widgets',
    });
    const host = createDaemonPullRequestHost({
      github,
      dataRoot,
      readOriginUrl: () => Promise.reject(new Error('no origin')),
    });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE }, 'write'),
    ).resolves.toBeNull();
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE }, 'read'),
    ).resolves.toBeNull();
    await expect(
      host.resolveRepository(
        { workspaceId: '0b9e8d7c-6a5f-4e3d-8c2b-1a0f9e8d7c6b' },
        'read',
      ),
    ).resolves.toBeNull();
  });

  it('names a repository a recorded checkout origin names, a member included, case and .git aside', async () => {
    const dataRoot = dataRootWith({
      type: 'multi-repo',
      sourceRepoPath: '/repos/source',
      repos: [{ id: 'api', repoPath: '/repos/api' }],
    });
    const index = w5RecordPathFor(join(dataRoot, 'workspaces'), {
      kind: 'index',
    });
    writeFileSync(
      index,
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: WORKSPACE, name: 'w', type: 'multi-repo', color: '#fff' },
        ],
      }),
    );
    const recorded = createRecordedGitHubRepositories({
      dataRoot,
      readOriginUrl: (repoPath) =>
        Promise.resolve(
          repoPath === '/repos/api'
            ? 'https://github.com/Acme/API.git'
            : 'git@github.com:acme/source.git',
        ),
    });
    await expect(recorded({ owner: 'acme', repo: 'api' })).resolves.toBe(true);
    await expect(recorded({ owner: 'ACME', repo: 'Source.git' })).resolves.toBe(
      true,
    );
    await expect(recorded({ owner: 'acme', repo: 'other' })).resolves.toBe(
      false,
    );
  });

  it('reads a manifest without a type as Electron main does: single-repo when it records repoPath', async () => {
    const dataRoot = dataRootWith({ repoPath: '/repos/widgets' });
    const readOriginUrl = (): Promise<string> =>
      Promise.resolve('git@github.com:acme/widgets.git');
    await expect(
      createDaemonPullRequestHost({
        github,
        dataRoot,
        readOriginUrl,
      }).resolveRepository({ workspaceId: WORKSPACE }, 'read'),
    ).resolves.toEqual({ owner: 'acme', repo: 'widgets' });

    writeFileSync(
      w5RecordPathFor(join(dataRoot, 'workspaces'), { kind: 'index' }),
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: WORKSPACE, name: 'w', type: 'single-repo', color: '#fff' },
        ],
      }),
    );
    await expect(
      createRecordedGitHubRepositories({ dataRoot, readOriginUrl })({
        owner: 'acme',
        repo: 'widgets',
      }),
    ).resolves.toBe(true);
  });

  it('reads a manifest without a type or repoPath as multi-repo', async () => {
    await expect(
      createDaemonPullRequestHost({
        github,
        dataRoot: dataRootWith({
          sourceRepoPath: '/repos/source',
          repos: [{ id: 'api', repoPath: '/repos/api' }],
        }),
        readOriginUrl: (repoPath) =>
          Promise.resolve(
            repoPath === '/repos/api'
              ? 'git@github.com:acme/api.git'
              : 'git@github.com:acme/source.git',
          ),
      }).resolveRepository({ workspaceId: WORKSPACE, repoId: 'api' }, 'read'),
    ).resolves.toEqual({ owner: 'acme', repo: 'api' });
  });

  it('names nothing without a readable workspace index', async () => {
    const recorded = createRecordedGitHubRepositories({
      dataRoot: dataRootWith({ type: 'single-repo', repoPath: '/repos/x' }),
      readOriginUrl: () => Promise.resolve('git@github.com:acme/x.git'),
    });
    await expect(recorded({ owner: 'acme', repo: 'x' })).resolves.toBe(false);
  });
});

// CAN-9488: restored from ba690578057^1 (pr-state-store.test.ts).
describe('PR state store path containment (CAN-4176)', () => {
  type Store = typeof StoreModule;

  async function store(): Promise<Store> {
    return import('../pr-state-store');
  }

  function root(): {
    data: string;
    stateDir: string;
    isStateDir: (dir: string) => boolean;
  } {
    const data = realpathSync(mkdtempSync(join(tmpdir(), 'pr-state-store-')));
    const stateDir = join(
      data,
      'workspaces',
      'w1',
      'worktree-data',
      'wt1',
      'github-pr',
      'repo',
    );
    return { data, stateDir, isStateDir: (dir) => dir === stateDir };
  }

  async function refused(promise: Promise<unknown>): Promise<void> {
    const { GitHubPrStateWriteRefusedError } = await store();
    await expect(promise).rejects.toBeInstanceOf(
      GitHubPrStateWriteRefusedError,
    );
  }

  it('writes, renames and removes files inside a state directory', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { stateDir, isStateDir } = root();
    const writes: string[] = [];
    const writer = createGitHubPrStateWriter({
      isStateDir,
      onWrite: (write) => writes.push(`${write.op} ${write.path}`),
    });
    await writer.mkdir(stateDir, { recursive: true });
    await writer.writeFile(join(stateDir, 'current.json.staged'), '{}', 'utf8');
    await writer.rename(
      join(stateDir, 'current.json.staged'),
      join(stateDir, 'current.json'),
    );
    expect(readFileSync(join(stateDir, 'current.json'), 'utf8')).toBe('{}');
    await writer.rm(join(stateDir, 'current.json'), { force: true });
    expect(writes).toEqual([
      `mkdir ${stateDir}`,
      `writeFile ${join(stateDir, 'current.json.staged')}`,
      `rename ${join(stateDir, 'current.json')}`,
      `rm ${join(stateDir, 'current.json')}`,
    ]);
  });

  it('refuses a guarded write once the poller guard falls during path validation, and lets settlement writes through (CAN-9912)', async () => {
    const {
      createGitHubPrStateWriter,
      GitHubPrStateStaleWriteError,
      withoutPrStateWriteGuard,
      withPrStateWriteGuard,
    } = await store();
    const { stateDir, isStateDir } = root();
    let validating = false;
    let fallen = false;
    const writer = createGitHubPrStateWriter({
      // Runs while the gateway validates the path, before its awaited checks.
      isStateDir: (dir) => {
        if (validating) fallen = true;
        return isStateDir(dir);
      },
    });
    await writer.mkdir(stateDir, { recursive: true });
    const target = join(stateDir, 'current.json');
    validating = true;
    await expect(
      withPrStateWriteGuard(
        () => !fallen,
        () => writer.writeFile(target, '{}', 'utf8'),
      ),
    ).rejects.toBeInstanceOf(GitHubPrStateStaleWriteError);
    expect(existsSync(target)).toBe(false);
    // A committed advance settles whatever the guard says.
    await withPrStateWriteGuard(
      () => false,
      () =>
        withoutPrStateWriteGuard(() => writer.writeFile(target, '{}', 'utf8')),
    );
    expect(readFileSync(target, 'utf8')).toBe('{}');
    // Outside any guard, writes are unaffected.
    await writer.rm(target, { force: true });
    expect(existsSync(target)).toBe(false);
  });

  it('refuses an absolute path outside every state directory', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    for (const outside of [
      join(data, 'github-refresh-ledger.json'),
      join(`${stateDir}-x`, 'current.json'),
      join(data, 'workspaces', 'w1', 'worktree-data', 'wt1', 'current.json'),
    ]) {
      await refused(writer.writeFile(outside, '{}', 'utf8'));
      await refused(writer.rm(outside, { force: true }));
    }
    await refused(writer.mkdir(data, { recursive: true }));
  });

  it("refuses a path with a '..' segment, even one that resolves inside the state directory", async () => {
    const { createGitHubPrStateWriter } = await store();
    const { stateDir, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    await writer.mkdir(stateDir, { recursive: true });
    await refused(
      writer.writeFile(`${stateDir}/../repo/current.json`, '{}', 'utf8'),
    );
    await refused(
      writer.writeFile(`${stateDir}/../other-repo/current.json`, '{}', 'utf8'),
    );
  });

  it('refuses a relative path', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile('github-pr/repo/current.json', '{}', 'utf8'),
    );
  });

  it('refuses a write through a symlinked parent, judged by the parent realpath', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const elsewhere = join(data, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    symlinkSync(elsewhere, join(stateDir, 'linked'));
    writeFileSync(join(elsewhere, 'keep.json'), 'kept');
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile(join(stateDir, 'linked', 'keep.json'), '{}', 'utf8'),
    );
    expect(readFileSync(join(elsewhere, 'keep.json'), 'utf8')).toBe('kept');
  });

  it('refuses a state directory that is itself a symlink', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const elsewhere = join(data, 'elsewhere-dir');
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(join(stateDir, '..'), { recursive: true });
    symlinkSync(elsewhere, stateDir);
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile(join(stateDir, 'current.json'), '{}', 'utf8'),
    );
  });

  it('refuses to write onto, rename onto or remove a symlinked file', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(data, 'victim.json'), 'kept');
    symlinkSync(join(data, 'victim.json'), join(stateDir, 'current.json'));
    writeFileSync(join(stateDir, 'staged.json'), '{}');
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile(join(stateDir, 'current.json'), '{}', 'utf8'),
    );
    await refused(
      writer.rename(
        join(stateDir, 'staged.json'),
        join(stateDir, 'current.json'),
      ),
    );
    await refused(writer.rm(join(stateDir, 'current.json'), { force: true }));
    expect(readFileSync(join(data, 'victim.json'), 'utf8')).toBe('kept');
  });

  it('refuses a rename whose source or target leaves the state directory', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    await writer.mkdir(stateDir, { recursive: true });
    await writer.writeFile(join(stateDir, 'current.json'), '{}', 'utf8');
    await refused(
      writer.rename(join(stateDir, 'current.json'), join(data, 'stolen.json')),
    );
    await refused(
      writer.rename(join(data, 'planted.json'), join(stateDir, 'current.json')),
    );
  });

  it('names no path content in the refusal message', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    const refusal = await writer
      .writeFile(join(data, 'secret-name.json'), '{}', 'utf8')
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).not.toContain('secret-name');
  });
});

describe('Windows rename retry across PR state, repo-rules and workspace-context stores (CAN-9912)', () => {
  const EXPECTED_WIN32_DELAYS = [50, 100, 150, 200, 250, 300, 350, 400, 450];

  function errnoError(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: simulated rename failure`), {
      code,
    });
  }

  function makeTempRoot(prefix: string): string {
    return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  }

  describe('createGitHubPrStateWriter (pr-state-store.ts)', () => {
    it('retries transient EPERM/EBUSY/EACCES on win32 with bounded backoff then succeeds', async () => {
      const { createGitHubPrStateWriter } = await import('../pr-state-store');
      const data = makeTempRoot('pr-state-win32-retry-');
      try {
        const stateDir = join(
          data,
          'workspaces',
          'w1',
          'worktree-data',
          'wt1',
          'github-pr',
          'repo',
        );
        const failures = ['EPERM', 'EBUSY', 'EACCES'];
        const delays: number[] = [];
        const writes: string[] = [];
        let calls = 0;
        const writer = createGitHubPrStateWriter({
          isStateDir: (dir) => dir === stateDir,
          onWrite: (write) => writes.push(`${write.op} ${write.path}`),
          platform: 'win32',
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
          rename: async (from, to) => {
            calls += 1;
            const code = failures[calls - 1];
            if (code) throw errnoError(code);
            await fsRename(from, to);
          },
        });
        await writer.mkdir(stateDir, { recursive: true });
        await writer.writeFile(
          join(stateDir, 'current.next.json'),
          '{"ok":true}',
          'utf8',
        );
        await writer.rename(
          join(stateDir, 'current.next.json'),
          join(stateDir, 'current.json'),
        );
        expect(calls).toBe(4);
        expect(delays).toEqual([50, 100, 150]);
        expect(readFileSync(join(stateDir, 'current.json'), 'utf8')).toBe(
          '{"ok":true}',
        );
        expect(writes).toEqual([
          `mkdir ${stateDir}`,
          `writeFile ${join(stateDir, 'current.next.json')}`,
          `rename ${join(stateDir, 'current.json')}`,
        ]);
      } finally {
        rmSync(data, { recursive: true, force: true });
      }
    });

    it('surfaces the final error after 10 attempts when win32 rename always fails', async () => {
      const { createGitHubPrStateWriter } = await import('../pr-state-store');
      const data = makeTempRoot('pr-state-win32-fail-');
      try {
        const stateDir = join(
          data,
          'workspaces',
          'w1',
          'worktree-data',
          'wt1',
          'github-pr',
          'repo',
        );
        const delays: number[] = [];
        const writes: string[] = [];
        let calls = 0;
        const writer = createGitHubPrStateWriter({
          isStateDir: (dir) => dir === stateDir,
          onWrite: (write) => writes.push(write.op),
          platform: 'win32',
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
          rename: () => {
            calls += 1;
            return Promise.reject(errnoError('EBUSY'));
          },
        });
        await writer.mkdir(stateDir, { recursive: true });
        await writer.writeFile(
          join(stateDir, 'current.next.json'),
          '{}',
          'utf8',
        );
        await expect(
          writer.rename(
            join(stateDir, 'current.next.json'),
            join(stateDir, 'current.json'),
          ),
        ).rejects.toMatchObject({ code: 'EBUSY' });
        expect(calls).toBe(10);
        expect(delays).toEqual(EXPECTED_WIN32_DELAYS);
        expect(writes).toEqual(['mkdir', 'writeFile']);
      } finally {
        rmSync(data, { recursive: true, force: true });
      }
    });

    it('does not retry non-transient errors on win32 or transient errors on POSIX', async () => {
      const { createGitHubPrStateWriter } = await import('../pr-state-store');
      const data = makeTempRoot('pr-state-no-retry-');
      try {
        const stateDir = join(
          data,
          'workspaces',
          'w1',
          'worktree-data',
          'wt1',
          'github-pr',
          'repo',
        );
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, 'current.next.json'), '{}');

        for (const [platform, code] of [
          ['win32', 'ENOENT'],
          ['linux', 'EPERM'],
          ['darwin', 'EBUSY'],
        ] as const) {
          const delays: number[] = [];
          let calls = 0;
          const writer = createGitHubPrStateWriter({
            isStateDir: (dir) => dir === stateDir,
            platform,
            sleep: (ms) => {
              delays.push(ms);
              return Promise.resolve();
            },
            rename: () => {
              calls += 1;
              return Promise.reject(errnoError(code));
            },
          });
          await expect(
            writer.rename(
              join(stateDir, 'current.next.json'),
              join(stateDir, 'current.json'),
            ),
          ).rejects.toMatchObject({ code });
          expect(calls).toBe(1);
          expect(delays).toEqual([]);
        }
      } finally {
        rmSync(data, { recursive: true, force: true });
      }
    });
  });

  describe('RepoRulesStateStore (repo-rules-store.ts)', () => {
    it('retries transient EPERM/EBUSY on win32 then succeeds and flushes durably', async () => {
      const data = makeTempRoot('repo-rules-win32-retry-');
      try {
        const delays: number[] = [];
        const flushed: string[] = [];
        const failures = ['EPERM', 'EBUSY'];
        let calls = 0;
        const store = new RepoRulesStateStore({
          pathFor: (workspaceId): string =>
            join(data, 'workspaces', workspaceId, 'repo-rules.json'),
          writer: 'daemon',
          dataRoot: (): string => data,
          flush: (dir): Promise<void> => {
            flushed.push(dir);
            return Promise.resolve();
          },
          platform: 'win32',
          sleep: (ms): Promise<void> => {
            delays.push(ms);
            return Promise.resolve();
          },
          rename: async (from, to): Promise<void> => {
            calls += 1;
            const code = failures[calls - 1];
            if (code) throw errnoError(code);
            await fsRename(from, to);
          },
        });
        const saved = await store.update('ws-1', (current) =>
          Promise.resolve({
            version: 1,
            enabled: true,
            revision: current.revision + 1,
            disabledRuleIds: [],
            reviewed: {},
            nestedDirectories: {},
          }),
        );
        expect(saved.enabled).toBe(true);
        expect(saved.revision).toBe(1);
        expect(calls).toBe(3);
        expect(delays).toEqual([50, 100]);
        expect(flushed).toContain(join(data, 'workspaces', 'ws-1'));
        expect(await store.read('ws-1')).toMatchObject({
          enabled: true,
          revision: 1,
        });
        expect(
          readdirSync(join(data, 'workspaces', 'ws-1')).filter((name) =>
            name.endsWith('.tmp'),
          ),
        ).toEqual([]);
      } finally {
        rmSync(data, { recursive: true, force: true });
      }
    });

    it('cleans up the temp file and raises saveFailed after 10 failed win32 attempts', async () => {
      const data = makeTempRoot('repo-rules-win32-fail-');
      try {
        const delays: number[] = [];
        let calls = 0;
        const store = new RepoRulesStateStore({
          pathFor: (workspaceId): string =>
            join(data, 'workspaces', workspaceId, 'repo-rules.json'),
          writer: 'daemon',
          dataRoot: (): string => data,
          flush: (): Promise<void> => Promise.resolve(),
          platform: 'win32',
          sleep: (ms): Promise<void> => {
            delays.push(ms);
            return Promise.resolve();
          },
          rename: (): Promise<void> => {
            calls += 1;
            return Promise.reject(errnoError('EPERM'));
          },
        });
        let caught: unknown;
        try {
          await store.update('ws-1', (current) =>
            Promise.resolve({
              version: 1,
              enabled: true,
              revision: current.revision + 1,
              disabledRuleIds: [],
              reviewed: {},
              nestedDirectories: {},
            }),
          );
        } catch (error) {
          caught = error;
        }
        expect(repoRulesStoreErrorCode(caught)).toBe(
          'core.workspace.repoRules.saveFailed',
        );
        expect(calls).toBe(10);
        expect(delays).toEqual(EXPECTED_WIN32_DELAYS);
        expect(
          readdirSync(join(data, 'workspaces', 'ws-1')).filter((name) =>
            name.endsWith('.tmp'),
          ),
        ).toEqual([]);
      } finally {
        rmSync(data, { recursive: true, force: true });
      }
    });

    it('does not retry non-transient errors on win32 or transient errors on POSIX', async () => {
      const data = makeTempRoot('repo-rules-no-retry-');
      try {
        for (const [workspaceId, platform, code] of [
          ['ws-exdev', 'win32', 'EXDEV'],
          ['ws-linux', 'linux', 'EBUSY'],
        ] as const) {
          const delays: number[] = [];
          let calls = 0;
          const store = new RepoRulesStateStore({
            pathFor: (id): string =>
              join(data, 'workspaces', id, 'repo-rules.json'),
            writer: 'daemon',
            dataRoot: (): string => data,
            flush: (): Promise<void> => Promise.resolve(),
            platform,
            sleep: (ms): Promise<void> => {
              delays.push(ms);
              return Promise.resolve();
            },
            rename: (): Promise<void> => {
              calls += 1;
              return Promise.reject(errnoError(code));
            },
          });
          let caught: unknown;
          try {
            await store.update(workspaceId, (current) =>
              Promise.resolve({
                version: 1,
                enabled: true,
                revision: current.revision + 1,
                disabledRuleIds: [],
                reviewed: {},
                nestedDirectories: {},
              }),
            );
          } catch (error) {
            caught = error;
          }
          expect(repoRulesStoreErrorCode(caught)).toBe(
            'core.workspace.repoRules.saveFailed',
          );
          expect(calls).toBe(1);
          expect(delays).toEqual([]);
          expect(
            readdirSync(join(data, 'workspaces', workspaceId)).filter((name) =>
              name.endsWith('.tmp'),
            ),
          ).toEqual([]);
        }
      } finally {
        rmSync(data, { recursive: true, force: true });
      }
    });
  });

  describe('createDaemonWorkspaceContextStore (daemon-workspace-context.ts)', () => {
    it('keeps identical win32 retry and non-win32 single-attempt behavior via shared helper', async () => {
      const winRoot = makeTempRoot('workspace-ctx-win32-');
      const posixRoot = makeTempRoot('workspace-ctx-posix-');
      try {
        const winDelays: number[] = [];
        const winFailures = ['EPERM', 'EBUSY'];
        let winCalls = 0;
        const winStore = createDaemonWorkspaceContextStore({
          dataRoot: winRoot,
          os: 'win32',
          sleep: (ms) => {
            winDelays.push(ms);
            return Promise.resolve();
          },
          rename: async (from, to) => {
            winCalls += 1;
            const code = winFailures[winCalls - 1];
            if (code) throw errnoError(code);
            await fsRename(from, to);
          },
        });
        await winStore.syncAccount({
          accountId: 'acct-1',
          organizations: [{ id: 'org-1', name: 'Acme', role: 'OWNER' }],
          organizationProjectsAvailable: true,
        });
        await winStore.set({ kind: 'organization', organizationId: 'org-1' });
        expect(winCalls).toBe(3);
        expect(winDelays).toEqual([50, 100]);
        expect(
          JSON.parse(
            readFileSync(join(winRoot, 'workspace-context.json'), 'utf8'),
          ),
        ).toMatchObject({ version: 1 });
        expect(
          readdirSync(winRoot).filter((name) => name.endsWith('.tmp')),
        ).toEqual([]);

        const failDelays: number[] = [];
        let failCalls = 0;
        const failStore = createDaemonWorkspaceContextStore({
          dataRoot: posixRoot,
          os: 'win32',
          sleep: (ms) => {
            failDelays.push(ms);
            return Promise.resolve();
          },
          rename: () => {
            failCalls += 1;
            return Promise.reject(errnoError('EACCES'));
          },
        });
        await failStore.syncAccount({
          accountId: 'acct-2',
          organizations: [{ id: 'org-2', name: 'Beta', role: 'OWNER' }],
          organizationProjectsAvailable: true,
        });
        await failStore.set({ kind: 'organization', organizationId: 'org-2' });
        expect(failCalls).toBe(10);
        expect(failDelays).toEqual(EXPECTED_WIN32_DELAYS);
        expect(
          readdirSync(posixRoot).filter((name) => name.endsWith('.tmp')),
        ).toEqual([]);

        const posixDelays: number[] = [];
        let posixCalls = 0;
        const posixStore = createDaemonWorkspaceContextStore({
          dataRoot: posixRoot,
          os: 'linux',
          sleep: (ms) => {
            posixDelays.push(ms);
            return Promise.resolve();
          },
          rename: () => {
            posixCalls += 1;
            return Promise.reject(errnoError('EPERM'));
          },
        });
        await posixStore.syncAccount({
          accountId: 'acct-3',
          organizations: [{ id: 'org-3', name: 'Gamma', role: 'OWNER' }],
          organizationProjectsAvailable: true,
        });
        await posixStore.set({ kind: 'organization', organizationId: 'org-3' });
        expect(posixCalls).toBe(1);
        expect(posixDelays).toEqual([]);
      } finally {
        rmSync(winRoot, { recursive: true, force: true });
        rmSync(posixRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('the daemon PR poller transport, conditional cache & sweep allowlist (CAN-9912 S1)', () => {
  const POLLER = 'core.pullRequest.poller.poll' as const;
  const SHA = 'a'.repeat(40);
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  function pollerGet(
    path: string,
    opts: {
      priority?: 'background' | 'watcher' | 'interactive';
      resourceKey?: string;
      conditional?: boolean;
      credentialScope?: string;
      githubCliScope?: string;
      ifNoneMatch?: string;
    } = {},
  ): Promise<GitHubBrokerResult<Record<string, unknown>>> {
    return broker.dispatch(
      POLLER,
      () =>
        broker.current().execute<Record<string, unknown>>(
          async (client, conditionalHeaders) => {
            const ifNoneMatch =
              opts.ifNoneMatch ?? conditionalHeaders['if-none-match'];
            const response = await client.send({
              method: 'GET',
              path,
              ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
            });
            return {
              status: response.status,
              headers: response.headers,
              data: response.data as Record<string, unknown>,
            };
          },
          {
            priority: opts.priority ?? 'background',
            operation: 'read',
            idempotency: 'safe',
            timeoutMs: 5_000,
            ...(opts.resourceKey ? { resourceKey: opts.resourceKey } : {}),
            ...(opts.conditional
              ? { conditional: true, isCachedData: isObject }
              : {}),
          },
        ),
      {
        ...(opts.credentialScope
          ? { credentialScope: opts.credentialScope }
          : {}),
        ...(opts.githubCliScope ? { githubCliScope: opts.githubCliScope } : {}),
      },
    );
  }

  it.each([
    '/repos/acme/widgets/pulls?head=acme%3Afeat%2F1&state=open&per_page=1',
    '/repos/acme/widgets/pulls?head=acme%3Amain&state=all&per_page=1',
    '/repos/acme/widgets/pulls/42',
    `/repos/acme/widgets/commits/${SHA}/check-runs?per_page=100`,
    '/repos/acme/widgets/pulls/42/reviews?per_page=100&page=1',
    '/repos/acme/widgets/issues/42/comments?per_page=100&page=2',
    '/repos/acme/widgets/pulls/42/comments?per_page=100&page=1',
  ])(
    'allows read-only poller GET %s and forwards githubCliScope',
    async (path) => {
      respond = (): Response =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const result = await pollerGet(path, { githubCliScope: 'cli-scope-1' });
      expect(result).toMatchObject({
        kind: 'read',
        status: 200,
        data: { ok: true },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        audience: {
          operation: POLLER,
          githubCliFallback: true,
        },
        githubCliScope: 'cli-scope-1',
        method: 'GET',
        path,
      });
      expect(typeof sent[0]?.audience.key).toBe('string');
    },
  );

  it.each([
    ['POST on pulls', { method: 'POST', path: '/repos/acme/widgets/pulls' }],
    [
      'PATCH on pull',
      { method: 'PATCH', path: '/repos/acme/widgets/pulls/42' },
    ],
    [
      'PUT on merge',
      { method: 'PUT', path: '/repos/acme/widgets/pulls/42/merge' },
    ],
    [
      'GET with body',
      { method: 'GET', path: '/repos/acme/widgets/pulls/42', body: { a: 1 } },
    ],
    ['path traversal ..', { method: 'GET', path: '/repos/acme/../pulls/42' }],
    ['encoded dot-dot', { method: 'GET', path: '/repos/acme/%2e%2e/pulls/42' }],
    [
      'invalid percent encoding',
      {
        method: 'GET',
        path: '/repos/acme/widgets/pulls?head=%zz&state=open&per_page=1',
      },
    ],
    ['unlisted path /user', { method: 'GET', path: '/user' }],
    [
      'short SHA in check-runs',
      {
        method: 'GET',
        path: '/repos/acme/widgets/commits/abc123/check-runs?per_page=100',
      },
    ],
    [
      'GraphQL over send',
      {
        method: 'POST',
        path: '/graphql',
        body: { query: OPEN_PR_GRAPHQL_STATE_QUERY },
      },
    ],
    [
      'CRLF in If-None-Match',
      {
        method: 'GET',
        path: '/repos/acme/widgets/pulls/42',
        ifNoneMatch: '"v1"\r\nX-Injected: 1',
      },
    ],
    [
      'empty If-None-Match',
      {
        method: 'GET',
        path: '/repos/acme/widgets/pulls/42',
        ifNoneMatch: '   ',
      },
    ],
    [
      'wildcard If-None-Match',
      {
        method: 'GET',
        path: '/repos/acme/widgets/pulls/42',
        ifNoneMatch: '*',
      },
    ],
  ] as const)('refuses %s before transport', async (_name, req) => {
    await expect(send(POLLER, req)).rejects.toMatchObject({
      code: 'permission_denied',
    });
    expect(sent).toEqual([]);
  });

  it('refuses If-None-Match on write operations', async () => {
    await expect(
      send('core.pullRequest.merge', {
        method: 'GET',
        path: '/repos/acme/widgets/pulls/42',
        ifNoneMatch: '"v1"',
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);
  });

  it('replays cached data on 304 and invalidates on resetCredentials and ETag change', async () => {
    let call = 0;
    respond = (): Response => {
      call += 1;
      if (call === 1)
        return new Response(JSON.stringify({ number: 42, title: 'v1' }), {
          status: 200,
          headers: { etag: '"etag-1"', 'content-type': 'application/json' },
        });
      if (call === 2) return new Response(null, { status: 304 });
      if (call === 3)
        return new Response(JSON.stringify({ number: 42, title: 'v2' }), {
          status: 200,
          headers: { etag: '"etag-2"', 'content-type': 'application/json' },
        });
      if (call === 4) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ number: 42, title: 'v3' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const path = '/repos/acme/widgets/pulls/42';
    const opts = {
      resourceKey: 'pulls.get:acme/widgets#42',
      conditional: true,
      credentialScope: 'pat-A',
    };

    const r1 = await pollerGet(path, opts);
    expect(r1).toMatchObject({
      kind: 'read',
      status: 200,
      changed: true,
      data: { number: 42, title: 'v1' },
    });
    expect(sent[0]?.ifNoneMatch).toBeUndefined();

    const r2 = await pollerGet(path, opts);
    expect(r2).toMatchObject({
      kind: 'read',
      status: 304,
      changed: false,
      data: { number: 42, title: 'v1' },
    });
    expect(sent[1]?.ifNoneMatch).toBe('"etag-1"');

    const r3 = await pollerGet(path, opts);
    expect(r3).toMatchObject({
      kind: 'read',
      status: 200,
      changed: true,
      data: { number: 42, title: 'v2' },
    });
    expect(sent[2]?.ifNoneMatch).toBe('"etag-1"');

    const r4 = await pollerGet(path, opts);
    expect(r4).toMatchObject({
      kind: 'read',
      status: 304,
      changed: false,
      data: { number: 42, title: 'v2' },
    });
    expect(sent[3]?.ifNoneMatch).toBe('"etag-2"');

    // Explicit credential reset invalidates conditional cache immediately.
    broker.resetCredentials();
    const r5 = await pollerGet(path, opts);
    expect(r5).toMatchObject({
      kind: 'read',
      status: 200,
      changed: true,
      data: { number: 42, title: 'v3' },
    });
    expect(sent[4]?.ifNoneMatch).toBeUndefined();
  });

  it('isolates conditional cache entries across PAT and gh-CLI credential scopes', async () => {
    const path = '/repos/acme/widgets/pulls/42';
    let seq = 0;
    respond = (): Response => {
      seq += 1;
      return new Response(JSON.stringify({ seq }), {
        status: 200,
        headers: { etag: `"e${seq}"`, 'content-type': 'application/json' },
      });
    };
    await pollerGet(path, {
      resourceKey: 'k',
      conditional: true,
      credentialScope: 'pat-A',
    });
    await pollerGet(path, {
      resourceKey: 'k',
      conditional: true,
      credentialScope: 'pat-B',
    });
    await pollerGet(path, {
      resourceKey: 'k',
      conditional: true,
      githubCliScope: 'cli-A',
    });
    await pollerGet(path, {
      resourceKey: 'k',
      conditional: true,
      githubCliScope: 'cli-B',
    });
    expect(sent.map((entry) => entry.ifNoneMatch)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('refuses malformed JSON, unexpected redirects/statuses, and uncached 304 responses', async () => {
    const path = '/repos/acme/widgets/pulls/42';
    for (const bad of ['{broken', '', 'null', '42']) {
      respond = (): Response =>
        new Response(bad, { status: 200, headers: { etag: '"bad"' } });
      await expect(
        pollerGet(path, {
          resourceKey: 'bad-key',
          conditional: true,
          credentialScope: 'pat-A',
        }),
      ).rejects.toMatchObject({ code: 'invalid_response' });
    }
    // 301 redirect is refused without retry.
    sent = [];
    respond = (): Response =>
      new Response('{"message":"Moved"}', {
        status: 301,
        headers: { location: 'https://evil.example/steal' },
      });
    await expect(pollerGet(path)).rejects.toMatchObject({
      code: 'invalid_response',
      status: 301,
    });
    expect(sent).toHaveLength(1);

    // Response ETag '*' is stripped so it is never cached or sent as If-None-Match.
    respond = (): Response =>
      new Response(JSON.stringify({ number: 42 }), {
        status: 200,
        headers: { etag: '*', 'content-type': 'application/json' },
      });
    await pollerGet(path, {
      resourceKey: 'wildcard-etag',
      conditional: true,
      credentialScope: 'pat-A',
    });
    await pollerGet(path, {
      resourceKey: 'wildcard-etag',
      conditional: true,
      credentialScope: 'pat-A',
    });
    expect(sent.at(-1)?.ifNoneMatch).toBeUndefined();
    // 304 without cached entry retries once without If-None-Match, then refuses.
    sent = [];
    respond = (): Response => new Response(null, { status: 304 });
    await expect(
      pollerGet(path, {
        resourceKey: 'empty-304',
        conditional: true,
        credentialScope: 'pat-A',
      }),
    ).rejects.toMatchObject({ code: 'invalid_response', status: 304 });
    expect(sent).toHaveLength(2);

    // Malformed GraphQL 200 payload is refused for poller.
    respond = (): Response => new Response('[1,2,3]', { status: 200 });
    await expect(
      read(POLLER, OPEN_PR_GRAPHQL_STATE_QUERY),
    ).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('refuses conditional poller reads without a verified credential scope', async () => {
    await expect(
      pollerGet('/repos/acme/widgets/pulls/42', {
        resourceKey: 'unscoped',
        conditional: true,
      }),
    ).rejects.toMatchObject({ code: 'not_authenticated' });
    expect(sent).toEqual([]);
  });

  it('refuses caller If-None-Match overrides and revalidates credentials while a 304 is pending', async () => {
    const path = '/repos/acme/widgets/pulls/42';
    respond = (): Response =>
      new Response(JSON.stringify({ version: 1 }), {
        status: 200,
        headers: { etag: '"v1"', 'content-type': 'application/json' },
      });
    await pollerGet(path, {
      resourceKey: 'override-check',
      conditional: true,
      credentialScope: 'pat-A',
    });
    sent = [];
    await expect(
      pollerGet(path, {
        resourceKey: 'override-check',
        conditional: true,
        credentialScope: 'pat-A',
        ifNoneMatch: '"v2"',
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);

    // Credential switch while a 304 is pending refuses to return the cached body.
    let activeScope = 'pat-A';
    let release304: () => void = () => undefined;
    const held304 = new Promise<void>((resolve) => {
      release304 = resolve;
    });
    let entered304: () => void = () => undefined;
    const at304 = new Promise<void>((resolve) => {
      entered304 = resolve;
    });
    let calls = 0;
    const verifiedBroker = createDaemonGitHubBroker({
      documents: {
        'core.pullRequest.get': [QUERY],
        'core.pullRequest.list': [QUERY],
        'core.pullRequest.mergeQueue.get': [QUERY],
        'core.pullRequest.referencePreview.read': [QUERY],
        'core.pullRequest.poller.poll': [OPEN_PR_GRAPHQL_STATE_QUERY],
        'core.pullRequest.create': [],
        'core.pullRequest.update': [],
        'core.pullRequest.merge': [QUERY],
        'core.pullRequest.close': [],
        'core.pullRequest.reopen': [],
        'core.pullRequest.labels.replace': [],
        'core.pullRequest.reviewers.request': [],
      },
      log: () => undefined,
      verifyCredential: ({ credentialScope }) =>
        credentialScope === activeScope
          ? Promise.resolve()
          : Promise.reject(new Error('GitHub credential changed.')),
      transport: async () => {
        calls += 1;
        if (calls === 1)
          return new Response(JSON.stringify({ version: 1 }), {
            status: 200,
            headers: { etag: '"v1"' },
          });
        entered304();
        await held304;
        return new Response(null, { status: 304 });
      },
    });
    const runVerified = (): Promise<
      GitHubBrokerResult<Record<string, unknown>>
    > =>
      verifiedBroker.dispatch(
        POLLER,
        () =>
          verifiedBroker.current().execute<Record<string, unknown>>(
            async (client, conditionalHeaders) => {
              const response = await client.send({
                method: 'GET',
                path,
                ...(conditionalHeaders['if-none-match']
                  ? { ifNoneMatch: conditionalHeaders['if-none-match'] }
                  : {}),
              });
              return {
                status: response.status,
                headers: response.headers,
                data: response.data as Record<string, unknown>,
              };
            },
            {
              priority: 'background',
              operation: 'read',
              idempotency: 'safe',
              resourceKey: 'pending-304-switch',
              conditional: true,
              isCachedData: isObject,
              timeoutMs: 5_000,
            },
          ),
        { credentialScope: 'pat-A' },
      );
    try {
      await expect(runVerified()).resolves.toMatchObject({
        status: 200,
        data: { version: 1 },
      });
      const pending304 = runVerified();
      await at304;
      activeScope = 'pat-B';
      release304();
      await expect(pending304).rejects.toThrow('GitHub credential changed.');
    } finally {
      verifiedBroker.shutdown();
    }
  });

  it.each([false, true])(
    'does not replay a mismatched ETag on 304 across two priorities (throwOn304=%s)',
    async (throwOn304) => {
      const path = '/repos/acme/widgets/pulls/42';
      const blockerPath = '/repos/acme/widgets/pulls/43';
      let blockerEntered: () => void = () => undefined;
      const blockerAtTransport = new Promise<void>((resolve) => {
        blockerEntered = resolve;
      });
      let releaseBlocker: () => void = () => undefined;
      const blockerHeld = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });
      let targetCall = 0;
      const raceBroker = createDaemonGitHubBroker({
        documents: {
          'core.pullRequest.get': [QUERY],
          'core.pullRequest.list': [QUERY],
          'core.pullRequest.mergeQueue.get': [QUERY],
          'core.pullRequest.referencePreview.read': [QUERY],
          'core.pullRequest.poller.poll': [OPEN_PR_GRAPHQL_STATE_QUERY],
          'core.pullRequest.create': [],
          'core.pullRequest.update': [],
          'core.pullRequest.merge': [QUERY],
          'core.pullRequest.close': [],
          'core.pullRequest.reopen': [],
          'core.pullRequest.labels.replace': [],
          'core.pullRequest.reviewers.request': [],
        },
        log: () => undefined,
        transport: async ({ path: reqPath, ifNoneMatch }) => {
          if (reqPath === blockerPath) {
            blockerEntered();
            await blockerHeld;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          targetCall += 1;
          if (targetCall === 1) {
            return new Response(JSON.stringify({ version: 1 }), {
              status: 200,
              headers: { etag: '"v1"' },
            });
          }
          if (targetCall === 2) {
            // Interactive runs ahead of queued background and advances cache to "v2".
            expect(ifNoneMatch).toBe('"v1"');
            return new Response(JSON.stringify({ version: 2 }), {
              status: 200,
              headers: { etag: '"v2"' },
            });
          }
          if (targetCall === 3) {
            // Background still holds snapshotted "v1" and gets a 304 for "v1".
            expect(ifNoneMatch).toBe('"v1"');
            return new Response(null, { status: 304 });
          }
          // Mismatched ETag triggers an unconditional retry.
          expect(ifNoneMatch).toBeUndefined();
          return new Response(JSON.stringify({ version: 3 }), {
            status: 200,
            headers: { etag: '"v3"' },
          });
        },
      });
      const runRace = (
        priority: 'background' | 'interactive',
        reqPath = path,
        conditional = true,
      ): Promise<GitHubBrokerResult<Record<string, unknown>>> =>
        raceBroker.dispatch(
          POLLER,
          () =>
            raceBroker.current().execute<Record<string, unknown>>(
              async (client, conditionalHeaders) => {
                const response = await client.send({
                  method: 'GET',
                  path: reqPath,
                  ...(conditionalHeaders['if-none-match']
                    ? { ifNoneMatch: conditionalHeaders['if-none-match'] }
                    : {}),
                });
                if (throwOn304 && response.status === 304) {
                  throw Object.assign(new Error('Not Modified'), {
                    status: 304,
                    response: { headers: response.headers },
                  });
                }
                return {
                  status: response.status,
                  headers: response.headers,
                  data: response.data as Record<string, unknown>,
                };
              },
              {
                priority,
                operation: 'read',
                idempotency: 'safe',
                ...(conditional
                  ? {
                      resourceKey: 'etag-race',
                      conditional: true,
                      isCachedData: isObject,
                    }
                  : {}),
                timeoutMs: 5_000,
              },
            ),
          { credentialScope: 'pat-A' },
        );
      try {
        await runRace('background');
        const blocker = runRace('interactive', blockerPath, false);
        await blockerAtTransport;
        const bgPromise = runRace('background');
        await new Promise((resolve) => setTimeout(resolve, 10));
        const interactivePromise = runRace('interactive');
        await new Promise((resolve) => setTimeout(resolve, 10));
        releaseBlocker();
        await blocker;
        await expect(interactivePromise).resolves.toMatchObject({
          status: 200,
          changed: true,
          data: { version: 2 },
        });
        await expect(bgPromise).resolves.toMatchObject({
          status: 200,
          changed: true,
          data: { version: 3 },
        });
      } finally {
        raceBroker.shutdown();
      }
    },
  );

  it('refuses malformed sweep envelopes and classifies GraphQL RATE_LIMITED through the broker', async () => {
    const [doc] = buildPullRequestSweepDocuments(
      { owner: 'acme', repo: 'widgets' },
      ['feat/1'],
    );
    if (!doc) throw new Error('Expected one sweep document');
    respond = (): Response =>
      new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    await expect(read(POLLER, doc.query)).rejects.toMatchObject({
      code: 'invalid_response',
      status: 200,
    });

    respond = (): Response =>
      new Response(
        JSON.stringify({ data: null, errors: [{ type: 'RATE_LIMITED' }] }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-resource': 'graphql',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '1',
          },
        },
      );
    await expect(read(POLLER, doc.query)).rejects.toMatchObject({
      code: 'rate_limited',
      resource: 'graphql',
    });
  });

  it('enforces bounded PullRequestSweep (1..25 branches) and refuses tampered or >25 queries', async () => {
    const branches = Array.from({ length: 26 }, (_, i) => `feat/b-${i}`);
    const docs = buildPullRequestSweepDocuments(
      { owner: 'acme', repo: 'widgets' },
      [...branches, 'feat/b-0'],
    );
    expect(docs.map((d) => d.branches.length)).toEqual([
      PULL_REQUEST_SWEEP_CHUNK_SIZE,
      1,
    ]);
    expect(
      buildPullRequestSweepDocuments({ owner: 'acme', repo: 'widgets' }, []),
    ).toEqual([]);

    for (const doc of docs) {
      expect(isPullRequestSweepDocument(doc.query)).toBe(true);
      expect(isGitHubQueryDocument(doc.query)).toBe(true);
      await expect(read(POLLER, doc.query)).resolves.toEqual({
        data: { repository: { id: 'R1' } },
      });
    }
    await expect(read(POLLER, OPEN_PR_GRAPHQL_STATE_QUERY)).resolves.toEqual({
      data: { repository: { id: 'R1' } },
    });

    const [firstDoc, secondDoc] = docs;
    if (!firstDoc || !secondDoc) throw new Error('Expected two sweep docs');
    const over25 = firstDoc.query.replace(
      '$b24_head: String!)',
      '$b24_head: String!, $b25_head: String!)',
    );
    const badAlias = secondDoc.query.replace('b0:', 'x0:');
    const zeroBranch =
      'query PullRequestSweep($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }';
    for (const rejected of [
      over25,
      badAlias,
      zeroBranch,
      VIEWER_QUERY,
      'mutation { addStar(input: {}) { clientMutationId } }',
    ]) {
      expect(isPullRequestSweepDocument(rejected)).toBe(false);
      await expect(read(POLLER, rejected)).rejects.toMatchObject({
        code: 'permission_denied',
      });
    }
  });

  it('validates PullRequestSweep envelopes and refuses malformed responses', () => {
    expect(
      validatePullRequestSweepEnvelope(
        {
          data: { repository: { b0: { nodes: [] }, b0_latest: { nodes: [] } } },
          errors: [{ path: ['repository', 'b0'], message: 'partial' }],
        },
        1,
      ),
    ).toEqual({
      repository: { b0: { nodes: [] }, b0_latest: { nodes: [] } },
      failedAliases: new Set(['b0']),
    });
    expect(isGraphQlRateLimited({ errors: [{ type: 'RATE_LIMITED' }] })).toBe(
      true,
    );
    for (const [body, count] of [
      [null, 1],
      [{ data: {} }, 1],
      [{ data: { repository: {} }, errors: 'bad' }, 1],
      [{ data: { repository: {} }, errors: [{ type: 'RATE_LIMITED' }] }, 1],
      [{ data: { repository: {} } }, 0],
      [{ data: { repository: {} } }, 26],
    ] as const) {
      expect(() => validatePullRequestSweepEnvelope(body, count)).toThrow(
        PullRequestSweepBatchError,
      );
    }
  });
});

describe('PR tracking model types, check-run and reviewer reducers (CAN-9912 S2a-1)', () => {
  const makeCheck = (
    overrides: Partial<GitHubCheckRunRecord> & { id: number; name: string },
  ): GitHubCheckRunRecord => ({
    status: 'completed',
    conclusion: 'success',
    details_url: null,
    html_url: null,
    started_at: null,
    completed_at: null,
    app: null,
    ...overrides,
  });

  it('filters all 14 internal check patterns case-insensitively without hiding user checks', () => {
    expect(PR_BODY_MAX_LENGTH).toBe(240);
    for (const internal of [
      'Code Scanning',
      'code-scanning',
      'code_scanning',
      'codescanning',
      'CodeQL / javascript',
      'Copilot Review',
      'dependabot',
      'Dependabot',
      'dependency-review',
      'Dependency Review',
      'secret_scanning',
      'LGTM analysis',
      'GitHub Advanced Security',
      'Analyze (typescript)',
      'automerge-check',
      'cleanup-artifact',
      'cleanup_artifacts',
      'Upload Results',
      'upload-result',
      'agent',
      'PREPARE',
    ]) {
      expect(isInternalCheck(internal)).toBe(true);
    }
    for (const visible of [
      'build',
      'CI / test',
      'dependabot-helper',
      'agent-ci',
      'prepare-build',
      'lint',
    ]) {
      expect(isInternalCheck(visible)).toBe(false);
    }
  });

  it('parses raw check-run objects strictly and rejects malformed entries', () => {
    expect(
      toCheckRunRecord({
        id: 101,
        name: 'unit',
        status: 'completed',
        conclusion: 'success',
        details_url: 'https://ci.example/101',
        html_url: 'https://github.com/o/r/runs/101',
        started_at: '2026-12-17T00:00:00Z',
        completed_at: '2026-12-17T00:01:00Z',
        app: { slug: 'github-actions', name: 'GitHub Actions' },
      }),
    ).toEqual({
      id: 101,
      name: 'unit',
      status: 'completed',
      conclusion: 'success',
      details_url: 'https://ci.example/101',
      html_url: 'https://github.com/o/r/runs/101',
      started_at: '2026-12-17T00:00:00Z',
      completed_at: '2026-12-17T00:01:00Z',
      app: { slug: 'github-actions', name: 'GitHub Actions' },
    });
    expect(
      toCheckRunRecord({
        id: 102,
        name: 'empty-app',
        status: 'queued',
        conclusion: 123,
        app: {},
      }),
    ).toEqual({
      id: 102,
      name: 'empty-app',
      status: 'queued',
      conclusion: null,
      details_url: null,
      html_url: null,
      started_at: null,
      completed_at: null,
      app: {},
    });
    for (const invalid of [
      { id: '1', name: 'x', status: 'completed' },
      { id: Number.NaN, name: 'x', status: 'completed' },
      { id: Number.POSITIVE_INFINITY, name: 'x', status: 'completed' },
      { id: 1, status: 'completed' },
      { id: 1, name: 'x' },
    ]) {
      expect(toCheckRunRecord(invalid)).toBeNull();
    }
  });

  it('maps check-run statuses and execution states verbatim and ignores prototype keys', () => {
    expect(mapCheckRunStatus('queued', 'success')).toBe('pending');
    expect(mapCheckRunStatus('in_progress', 'failure')).toBe('pending');
    expect(mapCheckRunStatus('completed', 'success')).toBe('passing');
    for (const failing of [
      'failure',
      'timed_out',
      'cancelled',
      'startup_failure',
    ]) {
      expect(mapCheckRunStatus('completed', failing)).toBe('failing');
    }
    for (const neutral of ['neutral', 'skipped', 'action_required', 'stale']) {
      expect(mapCheckRunStatus('completed', neutral)).toBe('neutral');
    }
    expect(mapCheckRunStatus('completed', null)).toBe('pending');
    expect(mapCheckRunStatus('completed', 'unknown')).toBe('pending');
    expect(mapCheckRunStatus('completed', 'constructor')).toBe('pending');

    for (const queued of ['queued', 'requested', 'waiting', 'pending']) {
      expect(mapCheckRunExecutionState(queued, 'failure')).toBe('queued');
    }
    expect(mapCheckRunExecutionState('in_progress', 'success')).toBe('running');
    expect(mapCheckRunExecutionState('completed', 'success')).toBe('success');
    expect(mapCheckRunExecutionState('completed', 'failure')).toBe('failure');
    expect(mapCheckRunExecutionState('completed', 'startup_failure')).toBe(
      'failure',
    );
    expect(mapCheckRunExecutionState('completed', 'cancelled')).toBe(
      'cancelled',
    );
    expect(mapCheckRunExecutionState('completed', 'timed_out')).toBe(
      'timed_out',
    );
    expect(mapCheckRunExecutionState('completed', 'skipped')).toBe('skipped');
    expect(mapCheckRunExecutionState('completed', 'action_required')).toBe(
      'action_required',
    );
    expect(mapCheckRunExecutionState('completed', 'neutral')).toBe('neutral');
    expect(mapCheckRunExecutionState('completed', 'stale')).toBe('neutral');
    expect(mapCheckRunExecutionState('completed', null)).toBeUndefined();
    expect(mapCheckRunExecutionState('completed', 'toString')).toBeUndefined();
    expect(mapCheckRunExecutionState('constructor', null)).toBeUndefined();
    expect(mapCheckRunExecutionState('__proto__', null)).toBeUndefined();
  });

  it('dedupes check runs by app identity and name keeping highest id, and maps detail/snapshot', () => {
    const input: GitHubCheckRunRecord[] = [
      makeCheck({
        id: 10,
        name: 'test',
        conclusion: 'failure',
        app: { slug: 'gha', name: 'GitHub Actions' },
      }),
      makeCheck({
        id: 25,
        name: 'test',
        conclusion: 'success',
        details_url: 'https://ci.example/25',
        html_url: 'https://github.com/o/r/runs/25',
        app: { slug: 'gha', name: 'GitHub Actions' },
      }),
      makeCheck({
        id: 15,
        name: 'test',
        status: 'in_progress',
        conclusion: null,
        html_url: 'https://github.com/o/r/runs/15',
        app: { name: 'Buildkite' },
      }),
      makeCheck({
        id: 5,
        name: 'build',
        status: 'completed',
        conclusion: 'weird',
        app: null,
      }),
    ];
    const snapshotInput = [...input];
    const deduped = dedupeCheckRuns(input);
    expect(input).toEqual(snapshotInput);
    expect(
      deduped.map((r) => [r.id, r.name, r.app?.slug ?? r.app?.name ?? '']),
    ).toEqual([
      [5, 'build', ''],
      [15, 'test', 'Buildkite'],
      [25, 'test', 'gha'],
    ]);

    const details = deduped.map(mapCheckRunToDetail);
    expect(details).toEqual([
      { name: 'build', status: 'pending', detailsUrl: null },
      {
        name: 'test',
        status: 'pending',
        executionState: 'running',
        detailsUrl: 'https://github.com/o/r/runs/15',
      },
      {
        name: 'test',
        status: 'passing',
        executionState: 'success',
        detailsUrl: 'https://ci.example/25',
      },
    ]);
    const third = deduped[2];
    if (!third) throw new Error('Expected third deduped check run');
    expect(mapCheckRunToSnapshot(third)).toEqual({
      id: 25,
      name: 'test',
      appSlug: 'gha',
      appName: 'GitHub Actions',
      status: 'passing',
      rawStatus: 'completed',
      conclusion: 'success',
      detailsUrl: 'https://ci.example/25',
      startedAt: null,
      completedAt: null,
    });
  });

  it('derives overall check status with failing > pending > neutral-only > passing > none', () => {
    const d = (
      status: 'passing' | 'failing' | 'pending' | 'neutral',
    ): { name: string; status: typeof status; detailsUrl: null } => ({
      name: status,
      status,
      detailsUrl: null,
    });
    expect(deriveOverallCheckStatus([])).toBe('none');
    expect(deriveOverallCheckStatus([d('passing'), d('neutral')])).toBe(
      'passing',
    );
    expect(deriveOverallCheckStatus([d('neutral'), d('neutral')])).toBe(
      'neutral',
    );
    expect(deriveOverallCheckStatus([d('passing'), d('pending')])).toBe(
      'pending',
    );
    expect(
      deriveOverallCheckStatus([d('passing'), d('pending'), d('failing')]),
    ).toBe('failing');
  });

  it('reduces reviewer states across approvals, comments, dismissals, and derives overall status', () => {
    expect(mapReviewState('APPROVED')).toBe('approved');
    expect(mapReviewState('CHANGES_REQUESTED')).toBe('changes_requested');
    expect(mapReviewState('PENDING')).toBe('pending');
    expect(mapReviewState('COMMENTED')).toBeNull();
    expect(mapReviewState('DISMISSED')).toBeNull();
    expect(mapReviewState('toString')).toBeNull();
    expect(mapReviewState('constructor')).toBeNull();

    const reviewers = reduceReviewers([
      { user: { login: 'zoe' }, state: 'CHANGES_REQUESTED' },
      { user: { login: 'zoe' }, state: 'COMMENTED' },
      { user: { login: 'alice' }, state: 'APPROVED' },
      { user: { login: 'bob' }, state: 'CHANGES_REQUESTED' },
      { user: { login: 'bob' }, state: 'DISMISSED' },
      { user: { login: 'carol' }, state: 'PENDING' },
      { user: { login: 'alice' }, state: 'COMMENTED' },
      { user: null, state: 'APPROVED' },
      { user: { login: '' }, state: 'APPROVED' },
      { user: { login: 'dave' }, state: 'COMMENTED' },
    ]);
    expect(reviewers).toEqual([
      { login: 'alice', state: 'approved' },
      { login: 'carol', state: 'pending' },
      { login: 'zoe', state: 'changes_requested' },
    ]);

    expect(deriveOverallReviewStatus([])).toBe('none');
    expect(
      deriveOverallReviewStatus([{ login: 'alice', state: 'approved' }]),
    ).toBe('approved');
    expect(
      deriveOverallReviewStatus([
        { login: 'alice', state: 'approved' },
        { login: 'carol', state: 'pending' },
      ]),
    ).toBe('pending');
    expect(deriveOverallReviewStatus(reviewers)).toBe('changes_requested');
  });
});

describe('PR tracking merge-queue parsers and open-PR GraphQL state (CAN-9912 S2b)', () => {
  const observedAt = '2026-12-17T10:00:00.000Z';
  const hostile: unknown[] = [
    undefined,
    null,
    0,
    'x',
    true,
    [],
    [1, 2],
    { repository: 'x' },
    { repository: { pullRequest: [] } },
    Object.create(null),
  ];
  const added = (id: string, createdAt: string): Record<string, unknown> => ({
    __typename: 'AddedToMergeQueueEvent',
    id,
    createdAt,
  });
  const removed = (
    id: string,
    createdAt: string,
    reason: unknown,
  ): Record<string, unknown> => ({
    __typename: 'RemovedFromMergeQueueEvent',
    id,
    createdAt,
    reason,
  });
  const timeline = (
    filteredCount: number,
    nodes: unknown[],
    startCursor: unknown = 'c0',
  ): Record<string, unknown> => ({
    filteredCount,
    pageInfo: { hasPreviousPage: filteredCount > nodes.length, startCursor },
    nodes,
  });
  const openPr = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    isMergeQueueEnabled: true,
    isInMergeQueue: true,
    mergeQueueEntry: {
      id: 'MQE_1',
      enqueuedAt: '2026-12-17T09:00:00Z',
      position: 2,
      state: 'AWAITING_CHECKS',
      estimatedTimeToMerge: 600,
    },
    queueEvents: timeline(1, [added('E1', '2026-12-17T09:00:00Z')]),
    reviewThreads: {
      nodes: [
        { isResolved: false },
        { isResolved: true },
        { isResolved: false },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
    ...overrides,
  });
  const wrap = (pullRequest: unknown): Record<string, unknown> => ({
    repository: { pullRequest },
  });

  it('maps every GitHub merge-queue entry state to its phase, unknown otherwise', () => {
    const phases: Array<[unknown, string]> = [
      ['QUEUED', 'queued'],
      ['AWAITING_CHECKS', 'awaiting_checks'],
      ['MERGEABLE', 'mergeable'],
      ['LOCKED', 'locked'],
      ['UNMERGEABLE', 'unmergeable'],
      ['mergeable', 'mergeable'],
      ['SOMETHING_NEW', 'unknown'],
      [undefined, 'unknown'],
      [42, 'unknown'],
    ];
    for (const [state, phase] of phases) {
      const entry = { id: 'e', position: 0, state };
      expect(
        toMergeQueueStatus(
          { isMergeQueueEnabled: true, mergeQueueEntry: entry },
          observedAt,
        )?.phase,
      ).toBe(phase);
      expect(readPrMergeQueueMembership({ mergeQueueEntry: entry }).phase).toBe(
        phase,
      );
    }
  });

  it('builds queue status with desktop parity for queued, unqueued, entry-less and missing fields', () => {
    expect(toMergeQueueStatus(openPr(), observedAt)).toEqual({
      required: true,
      inQueue: true,
      position: 2,
      phase: 'awaiting_checks',
      estimatedSecondsToMerge: 600,
      observedAt,
    });
    // Membership without an entry: queued, phase unknown so omitted.
    expect(
      toMergeQueueStatus(
        {
          isMergeQueueEnabled: false,
          isInMergeQueue: true,
          mergeQueueEntry: null,
        },
        observedAt,
      ),
    ).toEqual({ required: false, inQueue: true, position: null, observedAt });
    // An entry wins over isInMergeQueue=false; bad estimate and position drop.
    expect(
      toMergeQueueStatus(
        {
          isInMergeQueue: false,
          mergeQueueEntry: {
            state: 'LOCKED',
            position: '3',
            estimatedTimeToMerge: 8 * 24 * 3600,
          },
        },
        observedAt,
      ),
    ).toEqual({ inQueue: true, position: null, phase: 'locked', observedAt });
    expect(
      toMergeQueueStatus(
        {
          isMergeQueueEnabled: true,
          isInMergeQueue: false,
          mergeQueueEntry: null,
        },
        observedAt,
      ),
    ).toEqual({ required: true, inQueue: false });
    expect(toMergeQueueStatus({}, observedAt)).toBeUndefined();
    expect(
      toMergeQueueStatus(
        { isMergeQueueEnabled: 'yes', isInMergeQueue: 1 },
        observedAt,
      ),
    ).toBeUndefined();
  });

  it('bounds estimates and membership fields', () => {
    expect(readMergeQueueEstimatedSeconds(0)).toBe(0);
    expect(readMergeQueueEstimatedSeconds(7 * 24 * 3600)).toBe(7 * 24 * 3600);
    for (const bad of [
      -1,
      1.5,
      7 * 24 * 3600 + 1,
      Number.NaN,
      Infinity,
      '60',
      null,
    ]) {
      expect(readMergeQueueEstimatedSeconds(bad)).toBeNull();
    }
    expect(
      readPrMergeQueueMembership({
        isInMergeQueue: false,
        mergeQueueEntry: null,
      }),
    ).toEqual({
      inQueue: false,
      entryId: null,
      enqueuedAt: null,
      position: null,
    });
    expect(
      readPrMergeQueueMembership({
        mergeQueueEntry: {
          id: 'x'.repeat(500),
          enqueuedAt: 'not a date',
          position: -1,
          state: 'QUEUED',
        },
      }),
    ).toEqual({
      inQueue: true,
      entryId: 'x'.repeat(128),
      phase: 'queued',
      enqueuedAt: null,
      position: null,
    });
    expect(
      readPrMergeQueueMembership({
        isInMergeQueue: true,
        mergeQueueEntry: { enqueuedAt: '2026-12-17T09:00:00+01:00' },
      }),
    ).toEqual({
      inQueue: true,
      entryId: null,
      phase: 'unknown',
      enqueuedAt: '2026-12-17T08:00:00.000Z',
      position: null,
    });
  });

  it('parses queue timeline pages and rejects partial, unordered or hostile pages', () => {
    expect(QUEUE_EVENTS_PAGE_SIZE).toBe(10);
    const page = parseQueueTimelinePage(
      timeline(12, [
        added('A', '2026-12-17T08:00:00Z'),
        removed('R', '2026-12-17T08:30:00Z', 'merged'),
        removed('R2', '2026-12-17T08:31:00Z', 'Bad Reason!'),
        ...Array.from({ length: 7 }, (_, i) =>
          added(`A${i}`, '2026-12-17T09:00:00Z'),
        ),
      ]),
      10,
    );
    expect(page?.filteredCount).toBe(12);
    expect(page?.startCursor).toBe('c0');
    expect(page?.events).toHaveLength(10);
    expect(page?.events.slice(0, 3)).toEqual([
      { type: 'added', id: 'A', createdAt: '2026-12-17T08:00:00.000Z' },
      {
        type: 'removed',
        id: 'R',
        createdAt: '2026-12-17T08:30:00.000Z',
        reason: 'merged',
      },
      {
        type: 'removed',
        id: 'R2',
        createdAt: '2026-12-17T08:31:00.000Z',
        reason: null,
      },
    ]);
    expect(parseQueueTimelinePage(timeline(0, [], null), 10)).toEqual({
      filteredCount: 0,
      startCursor: null,
      events: [],
    });
    const rejects: unknown[] = [
      ...hostile,
      timeline(2, [added('A', '2026-12-17T08:00:00Z')]), // short page
      timeline(2, [
        added('B', '2026-12-17T09:00:00Z'),
        added('A', '2026-12-17T08:00:00Z'),
      ]), // unordered
      timeline(1, [
        { __typename: 'Other', id: 'x', createdAt: '2026-12-17T08:00:00Z' },
      ]),
      timeline(1, [added('', '2026-12-17T08:00:00Z')]),
      timeline(1, [added('A', '2026-12-17T08:00:00Z')], 'c'.repeat(513)),
      timeline(1, [added('A', '2026-12-17T08:00:00Z')], 7),
      { filteredCount: 1.5, pageInfo: {}, nodes: [] },
      {
        filteredCount: 20000,
        pageInfo: { hasPreviousPage: true, startCursor: null },
        nodes: new Array(20000).fill(null),
      },
    ];
    for (const page of rejects) {
      expect(() => parseQueueTimelinePage(page, 10)).not.toThrow();
      expect(parseQueueTimelinePage(page, 10)).toBeNull();
    }
    expect(
      parseQueueTimelinePage(
        timeline(1, [added('A', '2026-12-17T08:00:00Z')]),
        10,
        2,
      ),
    ).toBeNull();
  });

  it('builds the hook snapshot only from fully read membership', () => {
    expect(toMergeQueueSnapshot(openPr(), false)).toEqual({
      required: true,
      membership: {
        inQueue: true,
        entryId: 'MQE_1',
        phase: 'awaiting_checks',
        enqueuedAt: '2026-12-17T09:00:00.000Z',
        position: 2,
      },
      history: {
        status: 'complete',
        filteredCount: 1,
        firstIndex: 0,
        events: [
          { type: 'added', id: 'E1', createdAt: '2026-12-17T09:00:00.000Z' },
        ],
      },
    });
    expect(toMergeQueueSnapshot(openPr(), true)?.history).toEqual({
      status: 'unavailable',
    });
    expect(
      toMergeQueueSnapshot(openPr({ queueEvents: 'junk' }), false)?.history,
    ).toEqual({ status: 'unavailable' });
    for (const partial of [
      { isMergeQueueEnabled: undefined },
      { isInMergeQueue: 'true' },
      { mergeQueueEntry: undefined },
      { mergeQueueEntry: [] },
    ]) {
      expect(toMergeQueueSnapshot(openPr(partial), false)).toBeUndefined();
    }
  });

  it('salvages first-page data only when every GraphQL error is on queueEvents', () => {
    const data = wrap(openPr());
    const queueError = {
      path: ['repository', 'pullRequest', 'queueEvents', 0],
    };
    expect(salvageQueueEventsErrorData({ errors: [queueError], data })).toBe(
      data,
    );
    expect(hasOnlyQueueEventsErrors({ errors: [queueError, queueError] })).toBe(
      true,
    );
    for (const error of [
      { errors: [], data },
      {
        errors: [
          queueError,
          { path: ['repository', 'pullRequest', 'reviewThreads'] },
        ],
        data,
      },
      { errors: [{ message: 'no path' }], data },
      { errors: [queueError], data: null },
      { errors: 'x', data },
      ...hostile,
    ]) {
      expect(salvageQueueEventsErrorData(error)).toBeNull();
    }
    expect(readOpenPrPullRequest(data)).toEqual(openPr());
    for (const value of hostile)
      expect(readOpenPrPullRequest(value)).toBeNull();
  });

  const fold = (
    pages: Array<{ data: unknown; failed?: boolean }>,
  ): { state: OpenPrGraphQlState; cursors: Array<string | null> } => {
    let progress: OpenPrGraphQlProgress = initialOpenPrGraphQlProgress();
    const cursors: Array<string | null> = [];
    for (
      let page = 0;
      page < Math.min(pages.length, OPEN_PR_GRAPHQL_MAX_PAGES);
      page += 1
    ) {
      const result = applyOpenPrGraphQlPage(
        progress,
        page,
        pages[page]?.data,
        pages[page]?.failed ?? false,
        observedAt,
      );
      if (result.done) return { state: result.state, cursors };
      progress = result.progress;
      cursors.push(result.cursor);
    }
    return { state: finishOpenPrGraphQlState(progress, true), cursors };
  };
  const threadsPage = (
    nodes: unknown[],
    hasNextPage: boolean,
    endCursor: unknown = null,
  ): Record<string, unknown> =>
    wrap({ reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } } });

  it('folds review-thread pages like desktop fetchOpenPrGraphQlState', () => {
    const { state } = fold([{ data: wrap(openPr()) }]);
    expect(state).toEqual({
      unresolvedReviewThreadCount: 2,
      mergeQueue: toMergeQueueStatus(openPr(), observedAt),
      mergeQueueSnapshot: toMergeQueueSnapshot(openPr(), false),
    });
    const paged = fold([
      {
        data: wrap(
          openPr({
            reviewThreads: {
              nodes: [{ isResolved: false }],
              pageInfo: { hasNextPage: true, endCursor: 'p1' },
            },
          }),
        ),
      },
      // Later pages never re-read the queue.
      {
        data: threadsPage(
          [{ isResolved: false }, { isResolved: false }],
          true,
          'Y3Vyc29yOnYyOpHO==',
        ),
      },
      { data: threadsPage([{ isResolved: true }], false) },
    ]);
    expect(paged.cursors).toEqual(['p1', 'Y3Vyc29yOnYyOpHO==']);
    // S2c (reviewer-l6 M2): more pages without a usable cursor stop as
    // unknown, keeping the queue, instead of re-reading from the start.
    for (const endCursor of [null, 42, '', 'bad cursor', 'x'.repeat(513)]) {
      const reviewThreads = {
        nodes: [{ isResolved: false }],
        pageInfo: { hasNextPage: true, endCursor },
      };
      const stopped = fold([
        { data: wrap(openPr({ reviewThreads })) },
        { data: threadsPage([], false) },
      ]);
      expect(stopped.cursors).toEqual([]);
      expect(stopped.state).toMatchObject({
        unresolvedReviewThreadCount: undefined,
        mergeQueue: toMergeQueueStatus(openPr(), observedAt),
        incomplete: true,
      });
    }
    expect(paged.state.unresolvedReviewThreadCount).toBe(3);
    expect(paged.state.mergeQueue?.phase).toBe('awaiting_checks');
    // Salvaged first page: count kept, history unavailable, read incomplete.
    const salvaged = fold([{ data: wrap(openPr()), failed: true }]).state;
    expect(salvaged).toMatchObject({
      unresolvedReviewThreadCount: 2,
      incomplete: true,
    });
    expect(salvaged.mergeQueueSnapshot?.history).toEqual({
      status: 'unavailable',
    });
    // Page cap reached with pages left: count unknown, queue kept, not incomplete.
    const capped = fold(
      Array.from({ length: 12 }, () => ({
        data: threadsPage([{ isResolved: false }], true, 'n'),
      })),
    );
    expect(capped.cursors).toHaveLength(OPEN_PR_GRAPHQL_MAX_PAGES);
    expect(capped.state).toEqual({
      unresolvedReviewThreadCount: undefined,
      mergeQueue: undefined,
      mergeQueueSnapshot: undefined,
    });
  });

  it('ends as unknown-but-queue-kept on malformed thread pages and never throws on hostile input', () => {
    const queue = toMergeQueueStatus(openPr(), observedAt);
    for (const threads of [
      undefined,
      [],
      { nodes: 'x', pageInfo: { hasNextPage: false } },
      { nodes: [], pageInfo: { hasNextPage: 'no' } },
      { nodes: [{ isResolved: 'false' }], pageInfo: { hasNextPage: false } },
      { nodes: [null], pageInfo: { hasNextPage: false } },
      { nodes: [], pageInfo: null },
    ]) {
      expect(
        fold([{ data: wrap(openPr({ reviewThreads: threads })) }]).state,
      ).toEqual({
        unresolvedReviewThreadCount: undefined,
        mergeQueue: queue,
        mergeQueueSnapshot: toMergeQueueSnapshot(openPr(), false),
        incomplete: true,
      });
    }
    // A malformed second page keeps the first page's queue.
    expect(
      fold([
        {
          data: wrap(
            openPr({
              reviewThreads: {
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: 'p' },
              },
            }),
          ),
        },
        { data: 'garbage' },
      ]).state,
    ).toMatchObject({
      unresolvedReviewThreadCount: undefined,
      mergeQueue: queue,
      incomplete: true,
    });
    for (const value of hostile) {
      expect(() => fold([{ data: value }])).not.toThrow();
      expect(fold([{ data: value }]).state).toEqual({
        unresolvedReviewThreadCount: undefined,
        mergeQueue: undefined,
        mergeQueueSnapshot: undefined,
        incomplete: true,
      });
    }
    const huge = {
      nodes: new Array(50000).fill({ isResolved: false }),
      pageInfo: { hasNextPage: false },
    };
    // S2c: a page larger than reviewThreads(first: 100) is refused as unknown.
    expect(fold([{ data: wrap({ reviewThreads: huge }) }]).state).toEqual({
      unresolvedReviewThreadCount: undefined,
      mergeQueue: undefined,
      mergeQueueSnapshot: undefined,
      incomplete: true,
    });
    const full = { ...huge, nodes: huge.nodes.slice(0, 100) };
    expect(
      fold([{ data: wrap({ reviewThreads: full }) }]).state
        .unresolvedReviewThreadCount,
    ).toBe(100);
  });

  it('reuses a previous read without refetching', () => {
    const mergeQueue = toMergeQueueStatus(openPr(), observedAt);
    const mergeQueueSnapshot = toMergeQueueSnapshot(openPr(), false);
    expect(
      reusablePrGraphQlState({
        status: { unresolvedReviewThreadCount: 4, mergeQueue } as never,
        snapshot: { mergeQueue: mergeQueueSnapshot } as never,
        branchName: 'b',
        remote: null,
      }),
    ).toEqual({
      unresolvedReviewThreadCount: 4,
      mergeQueue,
      mergeQueueSnapshot,
    });
    expect(
      reusablePrGraphQlState({
        status: null,
        snapshot: null,
        branchName: 'b',
        remote: null,
      }),
    ).toEqual({
      unresolvedReviewThreadCount: undefined,
      mergeQueue: undefined,
      mergeQueueSnapshot: undefined,
    });
  });
});

describe('PR tracking status and persisted snapshot builders (S2a-2)', () => {
  const isStr = (v: unknown): v is string => typeof v === 'string';
  const isNullableStr = (v: unknown): v is string | null =>
    v === null || typeof v === 'string';
  const isFiniteNum = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v);
  const isNullableNum = (v: unknown): v is number | null =>
    v === null || isFiniteNum(v);
  const isNullableBool = (v: unknown): v is boolean | null =>
    v === null || typeof v === 'boolean';
  const assertExactKeys = (
    v: unknown,
    expected: readonly string[],
  ): Record<string, unknown> => {
    expect(isRecord(v)).toBe(true);
    if (!isRecord(v)) throw new Error('Expected record');
    expect(Object.keys(v).sort()).toEqual([...expected].sort());
    return v;
  };
  const assertActor = (v: unknown): void => {
    const o = assertExactKeys(v, [
      'login',
      'id',
      'nodeId',
      'htmlUrl',
      'apiUrl',
    ]);
    expect(isStr(o.login) && o.login.length > 0).toBe(true);
    expect(isNullableNum(o.id)).toBe(true);
    expect(isNullableStr(o.nodeId)).toBe(true);
    expect(isNullableStr(o.htmlUrl)).toBe(true);
    expect(isNullableStr(o.apiUrl)).toBe(true);
  };
  const assertNullableActor = (v: unknown): void => {
    if (v !== null) assertActor(v);
  };
  const assertPersistedPrSnapshot = (value: unknown): void => {
    const root = assertExactKeys(value, [
      'version',
      'provider',
      'capturedAt',
      'includesComments',
      'includesReviews',
      'includesReviewComments',
      'repository',
      'branch',
      'pr',
      'issueComments',
      'reviews',
      'reviewComments',
      'checks',
      'mergeConflicts',
    ]);
    expect(root.version).toBe(1);
    expect(root.provider).toBe('github');
    expect(isStr(root.capturedAt)).toBe(true);
    expect(typeof root.includesComments).toBe('boolean');
    expect(typeof root.includesReviews).toBe('boolean');
    expect(typeof root.includesReviewComments).toBe('boolean');

    const repo = assertExactKeys(root.repository, [
      'owner',
      'name',
      'fullName',
    ]);
    expect(isStr(repo.owner)).toBe(true);
    expect(isStr(repo.name)).toBe(true);
    expect(repo.fullName).toBe(`${String(repo.owner)}/${String(repo.name)}`);

    const branch = assertExactKeys(root.branch, [
      'currentName',
      'headRefName',
      'baseRefName',
      'headSha',
      'baseSha',
    ]);
    expect(isStr(branch.currentName)).toBe(true);
    expect(isStr(branch.headRefName)).toBe(true);
    expect(isStr(branch.baseRefName)).toBe(true);
    expect(isStr(branch.headSha)).toBe(true);
    expect(isNullableStr(branch.baseSha)).toBe(true);

    const pr = assertExactKeys(root.pr, [
      'id',
      'number',
      'nodeId',
      'htmlUrl',
      'apiUrl',
      'state',
      'isDraft',
      'title',
      'body',
      'author',
      'createdAt',
      'updatedAt',
      'mergedAt',
      'closedAt',
      'mergeCommitSha',
      'mergedBy',
      'isCrossRepository',
      'labels',
      'assignees',
      'requestedReviewers',
    ]);
    expect(isFiniteNum(pr.id)).toBe(true);
    expect(isFiniteNum(pr.number)).toBe(true);
    expect(isNullableStr(pr.nodeId)).toBe(true);
    expect(isStr(pr.htmlUrl)).toBe(true);
    expect(isNullableStr(pr.apiUrl)).toBe(true);
    expect(['open', 'closed', 'merged', 'draft']).toContain(pr.state);
    expect(typeof pr.isDraft).toBe('boolean');
    expect(isStr(pr.title)).toBe(true);
    expect(isStr(pr.body)).toBe(true);
    assertNullableActor(pr.author);
    expect(isStr(pr.createdAt)).toBe(true);
    expect(isStr(pr.updatedAt)).toBe(true);
    expect(isNullableStr(pr.mergedAt)).toBe(true);
    expect(isNullableStr(pr.closedAt)).toBe(true);
    expect(isNullableStr(pr.mergeCommitSha)).toBe(true);
    assertNullableActor(pr.mergedBy);
    expect(typeof pr.isCrossRepository).toBe('boolean');
    expect(Array.isArray(pr.labels)).toBe(true);
    for (const label of Array.isArray(pr.labels) ? pr.labels : []) {
      const l = assertExactKeys(label, [
        'id',
        'nodeId',
        'name',
        'color',
        'description',
      ]);
      expect(isFiniteNum(l.id)).toBe(true);
      expect(isNullableStr(l.nodeId)).toBe(true);
      expect(isStr(l.name)).toBe(true);
      expect(isStr(l.color)).toBe(true);
      expect(isNullableStr(l.description)).toBe(true);
    }
    expect(Array.isArray(pr.assignees)).toBe(true);
    for (const a of Array.isArray(pr.assignees) ? pr.assignees : []) {
      assertActor(a);
    }
    expect(Array.isArray(pr.requestedReviewers)).toBe(true);
    for (const r of Array.isArray(pr.requestedReviewers)
      ? pr.requestedReviewers
      : []) {
      assertActor(r);
    }

    expect(Array.isArray(root.issueComments)).toBe(true);
    for (const ic of Array.isArray(root.issueComments)
      ? root.issueComments
      : []) {
      const c = assertExactKeys(ic, [
        'id',
        'nodeId',
        'htmlUrl',
        'apiUrl',
        'author',
        'authorAssociation',
        'body',
        'createdAt',
        'updatedAt',
      ]);
      expect(isFiniteNum(c.id)).toBe(true);
      expect(isNullableStr(c.nodeId)).toBe(true);
      expect(isNullableStr(c.htmlUrl)).toBe(true);
      expect(isNullableStr(c.apiUrl)).toBe(true);
      assertNullableActor(c.author);
      expect(isNullableStr(c.authorAssociation)).toBe(true);
      expect(isStr(c.body)).toBe(true);
      expect(isStr(c.createdAt)).toBe(true);
      expect(isStr(c.updatedAt)).toBe(true);
    }

    expect(Array.isArray(root.reviews)).toBe(true);
    for (const rev of Array.isArray(root.reviews) ? root.reviews : []) {
      const r = assertExactKeys(rev, [
        'id',
        'nodeId',
        'htmlUrl',
        'apiUrl',
        'author',
        'state',
        'body',
        'commitId',
        'submittedAt',
      ]);
      expect(isFiniteNum(r.id)).toBe(true);
      expect(isNullableStr(r.nodeId)).toBe(true);
      expect(isNullableStr(r.htmlUrl)).toBe(true);
      expect(isNullableStr(r.apiUrl)).toBe(true);
      assertNullableActor(r.author);
      expect(isStr(r.state)).toBe(true);
      expect(isStr(r.body)).toBe(true);
      expect(isNullableStr(r.commitId)).toBe(true);
      expect(isNullableStr(r.submittedAt)).toBe(true);
    }

    expect(Array.isArray(root.reviewComments)).toBe(true);
    for (const rc of Array.isArray(root.reviewComments)
      ? root.reviewComments
      : []) {
      const c = assertExactKeys(rc, [
        'id',
        'nodeId',
        'htmlUrl',
        'apiUrl',
        'pullRequestReviewId',
        'inReplyToId',
        'author',
        'authorAssociation',
        'body',
        'path',
        'commitId',
        'originalCommitId',
        'diffHunk',
        'line',
        'originalLine',
        'startLine',
        'originalStartLine',
        'side',
        'startSide',
        'createdAt',
        'updatedAt',
      ]);
      expect(isFiniteNum(c.id)).toBe(true);
      expect(isNullableStr(c.nodeId)).toBe(true);
      expect(isNullableStr(c.htmlUrl)).toBe(true);
      expect(isNullableStr(c.apiUrl)).toBe(true);
      expect(isNullableNum(c.pullRequestReviewId)).toBe(true);
      expect(isNullableNum(c.inReplyToId)).toBe(true);
      assertNullableActor(c.author);
      expect(isNullableStr(c.authorAssociation)).toBe(true);
      expect(isStr(c.body)).toBe(true);
      expect(isStr(c.path)).toBe(true);
      expect(isNullableStr(c.commitId)).toBe(true);
      expect(isNullableStr(c.originalCommitId)).toBe(true);
      expect(isNullableStr(c.diffHunk)).toBe(true);
      expect(isNullableNum(c.line)).toBe(true);
      expect(isNullableNum(c.originalLine)).toBe(true);
      expect(isNullableNum(c.startLine)).toBe(true);
      expect(isNullableNum(c.originalStartLine)).toBe(true);
      expect(isNullableStr(c.side)).toBe(true);
      expect(isNullableStr(c.startSide)).toBe(true);
      expect(isStr(c.createdAt)).toBe(true);
      expect(isStr(c.updatedAt)).toBe(true);
    }

    const checks = assertExactKeys(root.checks, ['headSha', 'items']);
    expect(isStr(checks.headSha)).toBe(true);
    expect(Array.isArray(checks.items)).toBe(true);
    for (const chk of Array.isArray(checks.items) ? checks.items : []) {
      const k = assertExactKeys(chk, [
        'id',
        'name',
        'appSlug',
        'appName',
        'status',
        'rawStatus',
        'conclusion',
        'detailsUrl',
        'startedAt',
        'completedAt',
      ]);
      expect(isFiniteNum(k.id)).toBe(true);
      expect(isStr(k.name)).toBe(true);
      expect(isNullableStr(k.appSlug)).toBe(true);
      expect(isNullableStr(k.appName)).toBe(true);
      expect(['passing', 'failing', 'pending', 'neutral', 'none']).toContain(
        k.status,
      );
      expect(isStr(k.rawStatus)).toBe(true);
      expect(isNullableStr(k.conclusion)).toBe(true);
      expect(isNullableStr(k.detailsUrl)).toBe(true);
      expect(isNullableStr(k.startedAt)).toBe(true);
      expect(isNullableStr(k.completedAt)).toBe(true);
    }

    const conflicts = assertExactKeys(root.mergeConflicts, [
      'hasConflicts',
      'mergeable',
      'mergeableState',
    ]);
    expect(typeof conflicts.hasConflicts).toBe('boolean');
    expect(isNullableBool(conflicts.mergeable)).toBe(true);
    expect(isNullableStr(conflicts.mergeableState)).toBe(true);
  };

  const listItem: GitHubPullRequestListItem = {
    number: 42,
    html_url: 'https://github.com/org/repo/pull/42',
    title: 'Fallback title',
    created_at: '2026-12-01T10:00:00Z',
    merged_at: null,
    draft: false,
    state: 'open',
    base: { ref: 'develop' },
    head: { sha: 'a'.repeat(40) },
    updated_at: '2026-12-02T12:00:00Z',
  };

  it('maps actors, labels, PR states, and merge-conflict snapshots verbatim', () => {
    expect(
      mapActor({
        login: 'alice',
        id: 7,
        node_id: 'U_7',
        html_url: 'https://github.com/alice',
        url: 'https://api.github.com/users/alice',
      }),
    ).toEqual({
      login: 'alice',
      id: 7,
      nodeId: 'U_7',
      htmlUrl: 'https://github.com/alice',
      apiUrl: 'https://api.github.com/users/alice',
    });
    expect(mapActor({ login: 'bob', id: Number.NaN })).toEqual({
      login: 'bob',
      id: null,
      nodeId: null,
      htmlUrl: null,
      apiUrl: null,
    });
    expect(mapActor({ login: '' })).toBeNull();
    expect(mapActor(null)).toBeNull();
    expect(mapActor('alice')).toBeNull();

    expect(
      mapPrLabels([
        { name: 'bug', color: 'ff0000', description: 'Defect' },
        { name: 'triage' },
        { name: '', color: '000000' },
        { color: 'ffffff' },
        'not-a-record',
      ]),
    ).toEqual([
      { name: 'bug', color: 'ff0000', description: 'Defect' },
      { name: 'triage', color: '', description: null },
    ]);
    expect(mapPrLabels(null)).toEqual([]);

    expect(
      getPrState({
        merged_at: '2026-12-02T00:00:00Z',
        state: 'closed',
        draft: true,
      }),
    ).toBe('merged');
    expect(getPrState({ merged_at: null, state: 'closed', draft: true })).toBe(
      'closed',
    );
    expect(getPrState({ merged_at: '', state: 'open', draft: true })).toBe(
      'draft',
    );
    expect(getPrState({ state: 'open', draft: false })).toBe('open');
    expect(getPrState({ merged_at: 123, draft: 'true', state: 'open' })).toBe(
      'open',
    );

    expect(
      hasMergeConflicts({ mergeable: false, mergeable_state: 'clean' }),
    ).toBe(true);
    expect(
      hasMergeConflicts({ mergeable: null, mergeable_state: 'dirty' }),
    ).toBe(true);
    expect(
      hasMergeConflicts({ mergeable: true, mergeable_state: 'clean' }),
    ).toBe(false);
    expect(
      buildMergeConflictSnapshot({
        mergeable: false,
        mergeable_state: 'dirty',
      }),
    ).toEqual({
      hasConflicts: true,
      mergeable: false,
      mergeableState: 'dirty',
    });
    expect(
      buildMergeConflictSnapshot({
        mergeable: 'no',
        mergeable_state: 42,
      }),
    ).toEqual({
      hasConflicts: false,
      mergeable: null,
      mergeableState: null,
    });
  });

  it('builds full and fallback PR statuses matching desktop fields and body truncation', () => {
    const checkDetails = [
      { name: 'ci', status: 'passing' as const, detailsUrl: null },
    ];
    const reviewers = [{ login: 'alice', state: 'approved' as const }];
    const longBody = 'x'.repeat(PR_BODY_MAX_LENGTH + 50);

    const status = buildPrStatus({
      pr: {
        number: 99,
        html_url: 'https://github.com/org/repo/pull/99',
        head: { sha: 'b'.repeat(40) },
        base: { ref: 'main' },
        state: 'closed',
        merged_at: '2026-12-03T01:02:03Z',
        title: 'Detail title',
        body: longBody,
        labels: [{ name: 'feat', color: '00ff00', description: null }],
        mergeable: false,
        mergeable_state: 'dirty',
        comments: 3,
        review_comments: 4,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-03T01:02:03Z',
        additions: 0,
        deletions: 12,
        changed_files: 2,
      },
      fallback: listItem,
      checkDetails,
      reviewers,
    });
    expect(status).toEqual({
      prNumber: 99,
      prUrl: 'https://github.com/org/repo/pull/99',
      headSha: 'b'.repeat(40),
      baseRefName: 'main',
      state: 'merged',
      title: 'Detail title',
      body: 'x'.repeat(PR_BODY_MAX_LENGTH),
      checkStatus: 'passing',
      checkDetails,
      reviewStatus: 'approved',
      reviewers,
      labels: [{ name: 'feat', color: '00ff00', description: null }],
      hasConflicts: true,
      mergeable: false,
      mergeableState: 'dirty',
      commentCount: 7,
      updatedAt: '2026-12-03T01:02:03Z',
      openedAt: '2026-12-01T00:00:00Z',
      mergedAt: '2026-12-03T01:02:03Z',
      additions: 0,
      deletions: 12,
      changedFiles: 2,
    });

    const sparseStatus = buildPrStatus({
      pr: {
        body: '',
        labels: [],
        merged_at: '',
        additions: Number.NaN,
      },
      fallback: listItem,
      checkDetails: [],
      reviewers: [],
    });
    expect(sparseStatus).toEqual({
      prNumber: 42,
      prUrl: 'https://github.com/org/repo/pull/42',
      state: 'open',
      title: 'Fallback title',
      checkStatus: 'none',
      checkDetails: [],
      reviewStatus: 'none',
      reviewers: [],
      hasConflicts: false,
      mergeable: null,
      mergeableState: null,
      commentCount: 0,
      updatedAt: '2026-12-02T12:00:00Z',
      openedAt: '2026-12-01T10:00:00Z',
    });
    expect('body' in sparseStatus).toBe(false);
    expect('labels' in sparseStatus).toBe(false);
    expect('mergedAt' in sparseStatus).toBe(false);
    expect('additions' in sparseStatus).toBe(false);

    const fallbackStatus = buildFallbackPrStatus({
      pr: { ...listItem, draft: true },
      checkDetails,
      reviewers,
    });
    expect(fallbackStatus).toEqual({
      prNumber: 42,
      prUrl: 'https://github.com/org/repo/pull/42',
      headSha: 'a'.repeat(40),
      baseRefName: 'develop',
      state: 'draft',
      title: 'Fallback title',
      checkStatus: 'passing',
      checkDetails,
      reviewStatus: 'approved',
      reviewers,
      hasConflicts: false,
      mergeable: null,
      mergeableState: null,
      commentCount: 0,
      updatedAt: '2026-12-02T12:00:00Z',
    });
    expect('openedAt' in fallbackStatus).toBe(false);
    expect('mergedAt' in fallbackStatus).toBe(false);
  });

  it('builds schema-valid persisted PR snapshots with sorted collections and strict narrowing', () => {
    const checkRun: GitHubCheckRunRecord = {
      id: 501,
      name: 'unit',
      status: 'completed',
      conclusion: 'success',
      details_url: 'https://ci.example/501',
      html_url: 'https://github.com/org/repo/runs/501',
      started_at: '2026-12-02T11:00:00Z',
      completed_at: '2026-12-02T11:05:00Z',
      app: { slug: 'gha', name: 'GitHub Actions' },
    };

    expect(
      mapCommentBase(
        {
          node_id: 'IC_1',
          html_url: 'https://github.com/org/repo/pull/42#issuecomment-1',
          url: 'https://api.github.com/repos/org/repo/issues/comments/1',
          user: { login: 'alice', id: 1 },
          author_association: 'MEMBER',
          body: 'Looks good',
          created_at: '2026-12-02T10:00:00Z',
          updated_at: '2026-12-02T10:01:00Z',
        },
        1,
      ),
    ).toEqual({
      id: 1,
      nodeId: 'IC_1',
      htmlUrl: 'https://github.com/org/repo/pull/42#issuecomment-1',
      apiUrl: 'https://api.github.com/repos/org/repo/issues/comments/1',
      author: {
        login: 'alice',
        id: 1,
        nodeId: null,
        htmlUrl: null,
        apiUrl: null,
      },
      authorAssociation: 'MEMBER',
      body: 'Looks good',
      createdAt: '2026-12-02T10:00:00Z',
      updatedAt: '2026-12-02T10:01:00Z',
    });

    const snapshot: PersistedPrSnapshotFileV1 = buildPersistedPrSnapshot({
      remote: { owner: 'org', repo: 'repo' },
      branchName: 'feat/snap',
      pr: listItem,
      prDetails: {
        id: 9001,
        number: 42,
        node_id: 'PR_9001',
        html_url: 'https://github.com/org/repo/pull/42',
        url: 'https://api.github.com/repos/org/repo/pulls/42',
        state: 'open',
        draft: false,
        title: 'Add snapshot builder',
        body: 'Full body',
        user: { login: 'author1', id: 10 },
        created_at: '2026-12-01T10:00:00Z',
        updated_at: '2026-12-02T12:00:00Z',
        merged_at: null,
        closed_at: null,
        merge_commit_sha: null,
        merged_by: null,
        head: {
          ref: 'feat/snap-head',
          sha: 'c'.repeat(40),
          repo: { full_name: 'fork-user/repo' },
        },
        base: {
          ref: 'develop',
          sha: 'd'.repeat(40),
          repo: { full_name: 'org/repo' },
        },
        labels: [
          {
            id: 20,
            node_id: 'L_20',
            name: 'z',
            color: '111111',
            description: null,
          },
          {
            id: 10,
            node_id: 'L_10',
            name: 'a',
            color: '222222',
            description: 'first',
          },
          { id: 'bad', name: 'skip' },
        ],
        assignees: [{ login: 'dev1', id: 11 }, { login: '' }, null],
        requested_reviewers: [{ login: 'rev1', id: 12 }],
        mergeable: true,
        mergeable_state: 'clean',
      },
      filteredChecks: [checkRun],
      issueComments: {
        isComplete: true,
        items: [
          {
            id: 200,
            body: 'second',
            created_at: '2026-12-02T02:00:00Z',
            updated_at: '2026-12-02T02:00:00Z',
          },
          {
            id: 100,
            body: 'first',
            created_at: '2026-12-02T01:00:00Z',
            updated_at: '2026-12-02T01:00:00Z',
          },
        ],
      },
      reviews: {
        isComplete: true,
        items: [
          {
            id: 302,
            node_id: 'R_302',
            html_url:
              'https://github.com/org/repo/pull/42#pullrequestreview-302',
            url: 'https://ignored.example/302',
            user: { login: 'rev1', id: 12 },
            state: 'APPROVED',
            body: 'LGTM',
            commit_id: 'c'.repeat(40),
            submitted_at: '2026-12-02T11:30:00Z',
          },
          { id: 301, state: 'COMMENTED' },
        ],
      },
      reviewComments: {
        isComplete: false,
        items: [
          {
            id: 402,
            pull_request_review_id: 302,
            in_reply_to_id: 401,
            path: 'src/b.ts',
            commit_id: 'c'.repeat(40),
            original_commit_id: 'b'.repeat(40),
            diff_hunk: '@@ -1 +1 @@',
            line: 12,
            original_line: 11,
            start_line: 10,
            original_start_line: 9,
            side: 'RIGHT',
            start_side: 'RIGHT',
            body: 'reply',
            created_at: '2026-12-02T11:20:00Z',
            updated_at: '2026-12-02T11:21:00Z',
          },
          { id: 401, path: 'src/a.ts', body: 'root' },
        ],
      },
      capturedAt: '2026-12-02T12:34:56.000Z',
    });

    assertPersistedPrSnapshot(snapshot);
    const roundTripped: unknown = JSON.parse(JSON.stringify(snapshot));
    assertPersistedPrSnapshot(roundTripped);
    expect(roundTripped).toEqual(snapshot);
    expect(snapshot.pr.isCrossRepository).toBe(true);
    expect(snapshot.pr.labels.map((l) => l.id)).toEqual([10, 20]);
    expect(snapshot.pr.assignees.map((a) => a.login)).toEqual(['dev1']);
    expect(snapshot.issueComments.map((c) => c.id)).toEqual([100, 200]);
    expect(snapshot.reviews.map((r) => [r.id, r.apiUrl])).toEqual([
      [301, null],
      [302, null],
    ]);
    expect(snapshot.reviewComments.map((c) => c.id)).toEqual([401, 402]);
    expect(snapshot.checks?.headSha).toBe('c'.repeat(40));
    expect(snapshot.branch.headSha).toBe('c'.repeat(40));
    expect(snapshot.includesComments).toBe(true);
    expect(snapshot.includesReviews).toBe(true);
    expect(snapshot.includesReviewComments).toBe(false);

    const sameRepoAndHostile = buildPersistedPrSnapshot({
      remote: { owner: 'org', repo: 'repo' },
      branchName: 'feat/min',
      pr: listItem,
      prDetails: {
        id: Number.POSITIVE_INFINITY,
        number: 'bad',
        head: { repo: { full_name: 'org/repo' } },
        base: { repo: { full_name: 'org/repo' } },
        labels: 'not-array',
        assignees: 42,
      },
      filteredChecks: [],
      issueComments: { items: [], isComplete: false },
      reviews: { items: [], isComplete: false },
      reviewComments: { items: [], isComplete: false },
    });
    const minRoundTripped: unknown = JSON.parse(
      JSON.stringify(sameRepoAndHostile),
    );
    assertPersistedPrSnapshot(sameRepoAndHostile);
    assertPersistedPrSnapshot(minRoundTripped);
    expect(minRoundTripped).toEqual(sameRepoAndHostile);
    expect(sameRepoAndHostile.pr.id).toBe(0);
    expect(sameRepoAndHostile.pr.number).toBe(42);
    expect(sameRepoAndHostile.pr.isCrossRepository).toBe(false);
    expect(sameRepoAndHostile.branch.headSha).toBe('a'.repeat(40));
    expect(sameRepoAndHostile.checks?.headSha).toBe('a'.repeat(40));
    expect(Number.isNaN(Date.parse(sameRepoAndHostile.capturedAt))).toBe(false);
  });

  it('decodes PR list items strictly and hardens builders against hostile inputs', () => {
    expect(toPullRequestListItem(listItem)).toEqual(listItem);
    expect(
      toPullRequestListItem({
        number: 5,
        html_url: 'https://github.com/org/repo/pull/5',
        title: '',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        base: { ref: '' },
        head: { sha: '' },
      }),
    ).toEqual({
      number: 5,
      html_url: 'https://github.com/org/repo/pull/5',
      title: '',
      created_at: '2026-12-01T00:00:00Z',
      merged_at: null,
      draft: null,
      base: { ref: '' },
      head: { sha: '' },
      updated_at: '2026-12-01T00:00:00Z',
    });
    for (const bad of [
      null,
      'x',
      { ...listItem, number: Number.POSITIVE_INFINITY },
      { ...listItem, number: 0 },
      { ...listItem, number: -1 },
      { ...listItem, number: 1.5 },
      { ...listItem, html_url: '' },
      { ...listItem, created_at: '' },
      { ...listItem, updated_at: '' },
      { ...listItem, title: 123 },
      { ...listItem, head: null },
      { ...listItem, head: { sha: { bad: true } } },
      { ...listItem, base: null },
    ]) {
      expect(toPullRequestListItem(bad)).toBeNull();
    }

    const overflowStatus = buildPrStatus({
      pr: {
        comments: 1e308,
        review_comments: 1e308,
        additions: -0,
      },
      fallback: listItem,
      checkDetails: [],
      reviewers: [],
    });
    expect(overflowStatus.commentCount).toBe(0);
    expect(Object.is(overflowStatus.additions, 0)).toBe(true);

    const safeIntOverflow = buildPrStatus({
      pr: {
        comments: Number.MAX_SAFE_INTEGER,
        review_comments: 1,
      },
      fallback: listItem,
      checkDetails: [],
      reviewers: [],
    });
    expect(safeIntOverflow.commentCount).toBe(0);

    const hostileList: Record<string, unknown> = {
      number: Number.POSITIVE_INFINITY,
      html_url: 42,
      title: null,
      created_at: null,
      updated_at: null,
      head: null,
      base: null,
    };
    const fallbackFromHostile = buildFallbackPrStatus({
      pr: hostileList,
      checkDetails: [],
      reviewers: [],
    });
    expect(fallbackFromHostile).toEqual({
      prNumber: 0,
      prUrl: '',
      state: 'open',
      title: '',
      checkStatus: 'none',
      checkDetails: [],
      reviewStatus: 'none',
      reviewers: [],
      hasConflicts: false,
      mergeable: null,
      mergeableState: null,
      commentCount: 0,
      updatedAt: '',
    });
    expect('headSha' in fallbackFromHostile).toBe(false);
    expect('baseRefName' in fallbackFromHostile).toBe(false);

    const statusFromHostileFallback = buildPrStatus({
      pr: {},
      fallback: hostileList,
      checkDetails: [],
      reviewers: [],
    });
    expect(statusFromHostileFallback.prNumber).toBe(0);
    expect(statusFromHostileFallback.prUrl).toBe('');
    expect(statusFromHostileFallback.title).toBe('');
    expect(statusFromHostileFallback.updatedAt).toBe('');
    expect(statusFromHostileFallback.openedAt).toBe('');

    const hostileCollections = {
      isComplete: true,
      items: [null, 42, { id: -0, body: 'ok' }, { id: null, body: 'drop' }],
    };
    const nonArrayCollection = {
      isComplete: true,
      items: 'not-an-array',
    };
    const hostileChecks: readonly unknown[] = [
      {
        id: -0,
        name: 'zero',
        status: 'completed',
        conclusion: 'success',
        details_url: null,
        html_url: null,
        started_at: null,
        completed_at: null,
        app: null,
      },
      null,
      {
        id: Number.POSITIVE_INFINITY,
        name: 'inf',
        status: 'completed',
        conclusion: 'success',
      },
    ];
    const snap = buildPersistedPrSnapshot({
      remote: { owner: 'org', repo: 'repo' },
      branchName: 'feat/hardened',
      pr: hostileList,
      prDetails: {
        id: -0,
        user: { login: 'alice', id: -0 },
        labels: [{ id: -0, name: 'zero', color: 'fff' }],
      },
      filteredChecks: hostileChecks,
      issueComments: hostileCollections,
      reviews: nonArrayCollection,
      reviewComments: hostileCollections,
      capturedAt: '2026-12-02T12:34:56.000Z',
    });
    assertPersistedPrSnapshot(snap);
    const rt: unknown = JSON.parse(JSON.stringify(snap));
    assertPersistedPrSnapshot(rt);
    expect(rt).toEqual(snap);
    expect(snap.includesComments).toBe(false);
    expect(snap.includesReviews).toBe(false);
    expect(snap.includesReviewComments).toBe(false);
    expect(snap.issueComments.map((c) => c.id)).toEqual([0]);
    expect(Object.is(snap.issueComments[0]?.id, 0)).toBe(true);
    expect(snap.reviews).toEqual([]);
    expect(snap.reviewComments.map((c) => c.id)).toEqual([0]);
    expect(Object.is(snap.pr.id, 0)).toBe(true);
    expect(Object.is(snap.pr.author?.id, 0)).toBe(true);
    expect(Object.is(snap.pr.labels[0]?.id, 0)).toBe(true);
    expect(snap.checks?.items.map((c) => c.id)).toEqual([0]);
    expect(Object.is(snap.checks?.items[0]?.id, 0)).toBe(true);
    expect(snap.branch.headSha).toBe('');
  });
});

describe('PR tracking reader over the daemon broker (CAN-9912 S2c)', () => {
  const remote = { owner: 'acme', repo: 'widgets' };
  const SHA = 'a'.repeat(40);
  const REPO = '/repos/acme/widgets';
  const OPEN_LIST = `${REPO}/pulls?head=acme%3Afeature&state=open&per_page=1`;
  const ALL_LIST = `${REPO}/pulls?head=acme%3Afeature&state=all&per_page=1`;
  const DETAILS = `${REPO}/pulls/42`;
  const CHECKS = `${REPO}/commits/${SHA}/check-runs?per_page=100`;
  const page = (path: string, n = 1): string =>
    `${REPO}/${path}?per_page=100&page=${n}`;
  const REVIEWS = page('pulls/42/reviews');
  const ISSUE_COMMENTS = page('issues/42/comments');
  const REVIEW_COMMENTS = page('pulls/42/comments');
  const at = '2026-12-01T00:00:00Z';
  const listItem = {
    number: 42,
    html_url: 'https://github.com/acme/widgets/pull/42',
    title: 'T',
    created_at: at,
    updated_at: at,
    state: 'open',
    draft: false,
    merged_at: null,
    head: { sha: SHA },
    base: { ref: 'develop' },
  };
  const details = (over: Record<string, unknown> = {}): unknown => ({
    ...listItem,
    id: 1001,
    node_id: 'PR_1',
    body: 'B',
    user: { login: 'alice' },
    head: { ref: 'feature', sha: SHA, repo: { full_name: 'acme/widgets' } },
    base: {
      ref: 'develop',
      sha: 'b'.repeat(40),
      repo: { full_name: 'acme/widgets' },
    },
    mergeable: true,
    mergeable_state: 'clean',
    comments: 1,
    review_comments: 0,
    labels: [],
    ...over,
  });
  const threads = (
    nodes: unknown[],
    hasNextPage = false,
    endCursor: unknown = null,
  ): Record<string, unknown> => ({
    data: {
      repository: {
        pullRequest: {
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
          mergeQueueEntry: null,
          reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } },
        },
      },
    },
  });
  const json = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ): Response =>
    new Response(status === 304 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const quota = (remaining: number): Record<string, string> => ({
    'x-ratelimit-limit': '5000',
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
    'x-ratelimit-resource': 'core',
  });
  const REST: Record<string, unknown> = {
    [OPEN_LIST]: [listItem],
    [ALL_LIST]: [],
    [DETAILS]: details(),
    [CHECKS]: {
      check_runs: [
        {
          id: 1,
          name: 'build',
          status: 'completed',
          conclusion: 'success',
          app: { slug: 'gha' },
        },
        {
          id: 2,
          name: 'build',
          status: 'completed',
          conclusion: 'failure',
          app: { slug: 'gha' },
        },
        { id: 3, name: 'prepare', status: 'queued' },
      ],
    },
    [REVIEWS]: [{ id: 7, user: { login: 'bob' }, state: 'APPROVED' }],
    [ISSUE_COMMENTS]: [
      {
        id: 5,
        body: 'hi',
        user: { login: 'c' },
        created_at: at,
        updated_at: at,
      },
    ],
    [REVIEW_COMMENTS]: [],
  };

  let calls: {
    path: string | undefined;
    operation: string;
    githubCliScope?: string;
    credentialScope?: string;
    ifNoneMatch?: string;
    variables?: Record<string, unknown>;
  }[];
  let route: (path: string | undefined) => Response;
  // Holds a request in the transport until the test releases it.
  let hold: ((path: string | undefined) => Promise<void>) | undefined;
  let resolved: number;
  let own: DaemonGitHubBroker;
  // Whether each request reached the transport with the caller's check.
  let standsSeen: boolean[];
  const graphQlCalls = (): typeof calls => calls.filter((c) => !c.path);
  const reader = (
    scope: PrTrackingDispatchScope = { credentialScope: 'pat-scope' },
  ): PrTrackingReader =>
    createPrTrackingReader({
      broker: own,
      resolveScope: () => {
        resolved += 1;
        return Promise.resolve(scope);
      },
    });
  const seed = {
    number: 42,
    url: listItem.html_url,
    title: 'T',
    state: 'open' as const,
    isDraft: false,
    headSha: SHA,
    baseRefName: 'develop',
    createdAt: at,
    updatedAt: at,
    mergedAt: null,
  };

  beforeEach(() => {
    calls = [];
    standsSeen = [];
    hold = undefined;
    resolved = 0;
    route = (path): Response =>
      path === undefined
        ? json(threads([{ isResolved: false }, { isResolved: true }]))
        : path in REST
          ? json(REST[path])
          : json({ message: 'Not Found' }, 404);
    own = createDaemonGitHubBroker({
      documents: {
        'core.pullRequest.poller.poll': [OPEN_PR_GRAPHQL_STATE_QUERY],
      } as unknown as GitHubReadDocuments,
      log: () => undefined,
      transport: async (r) => {
        standsSeen.push(r.stands !== undefined);
        const body: unknown = r.body ? JSON.parse(r.body) : undefined;
        calls.push({
          path: r.path,
          operation: r.audience.operation,
          ...(r.githubCliScope ? { githubCliScope: r.githubCliScope } : {}),
          ...(r.credentialScope ? { credentialScope: r.credentialScope } : {}),
          ...(r.ifNoneMatch ? { ifNoneMatch: r.ifNoneMatch } : {}),
          ...(isRecord(body) && isRecord(body.variables)
            ? { variables: body.variables }
            : {}),
        });
        if (hold) await hold(r.path);
        const response = route(r.path);
        // As the daemon transport: the caller's check is made last, right
        // before the request would go out.
        if (r.stands && !r.stands())
          throw new GitHubBrokerError('cancelled', 'No longer stands.');
        return response;
      },
    });
  });
  afterEach(() => own.shutdown());

  it("hands the caller's check to the transport with every request, REST and GraphQL (CAN-9912)", async () => {
    await reader().fetchRepoPrTrackingDataForRemote(remote, 'feature', {
      requestStands: () => true,
    });
    expect(graphQlCalls()).toHaveLength(1);
    expect(standsSeen.length).toBe(calls.length);
    expect(standsSeen.every(Boolean)).toBe(true);
  });

  it('ends the read as cancelled once it no longer stands, so no optional collection swallows it and nothing more is queued (CAN-9912)', async () => {
    let stands = true;
    const base = route;
    route = (path): Response => {
      // The worktree is removed while the first comment page is read.
      if (path === ISSUE_COMMENTS) stands = false;
      return base(path);
    };
    const failure: unknown = await reader()
      .fetchRepoPrTrackingDataForRemote(remote, 'feature', {
        includeCommentCollections: true,
        requestStands: () => stands,
      })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'cancelled' });
    const fell = calls.findIndex((c) => c.path === ISSUE_COMMENTS);
    expect(fell).toBeGreaterThanOrEqual(0);
    // Nothing after the request that saw it fall: no review comments, no
    // GraphQL, and no retry of the cancelled one.
    expect(calls.slice(fell + 1)).toEqual([]);
    expect(graphQlCalls()).toEqual([]);
  });

  it('never shares a guarded read with another caller: a sibling worktree on the same branch reads on when the first is removed (CAN-9912)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    hold = async (path): Promise<void> => {
      // An unrelated read holds the broker while both callers queue.
      if (path?.includes('acme%3Aother')) await gate;
    };
    const blocker = reader()
      .fetchRepoPrTrackingDataForRemote(remote, 'other')
      .catch(() => undefined);
    for (let tick = 0; tick < 100 && calls.length === 0; tick += 1)
      await new Promise((resolve) => setImmediate(resolve));
    let removedStands = true;
    const removed = reader()
      .fetchRepoPrTrackingDataForRemote(remote, 'feature', {
        requestStands: () => removedStands,
      })
      .catch((error: unknown) => error);
    const live = reader().fetchRepoPrTrackingDataForRemote(remote, 'feature', {
      requestStands: () => true,
    });
    for (let tick = 0; tick < 20; tick += 1)
      await new Promise((resolve) => setImmediate(resolve));
    // The first caller's worktree is removed while both reads wait.
    removedStands = false;
    release();
    await expect(live).resolves.toMatchObject({
      status: { prNumber: 42 },
    });
    expect(await removed).toMatchObject({ code: 'cancelled' });
    // Only the live caller's request went out.
    expect(calls.filter((c) => c.path === OPEN_LIST)).toHaveLength(1);
    await blocker;
  });

  it('sends no further request once the read no longer stands, with no notification from anyone (CAN-9912)', async () => {
    let stands = true;
    const sent = (): number => calls.length;
    const route0 = route;
    route = (path): Response => {
      // The read falls once its first request is made.
      stands = false;
      return route0(path);
    };
    await expect(
      reader().fetchRepoPrTrackingDataForRemote(remote, 'feature', {
        requestStands: () => stands,
      }),
    ).rejects.toBeDefined();
    expect(sent()).toBe(1);
  });

  it('assembles REST and GraphQL like desktop readTrackedPullRequest, in one scoped poller dispatch', async () => {
    const data = await reader().fetchRepoPrTrackingDataForRemote(
      remote,
      'feature',
    );
    expect(data.status).toMatchObject({
      prNumber: 42,
      state: 'open',
      checkStatus: 'failing',
      checkDetails: [{ name: 'build', status: 'failing' }],
      reviewers: [{ login: 'bob', state: 'approved' }],
      reviewStatus: 'approved',
      unresolvedReviewThreadCount: 1,
      mergeQueue: { required: false, inQueue: false },
      hasConflicts: false,
    });
    expect(data.snapshot).toMatchObject({
      includesComments: false,
      includesReviews: false,
      pr: { id: 1001, number: 42, author: { login: 'alice' } },
      checks: { headSha: SHA, items: [{ id: 2, conclusion: 'failure' }] },
    });
    expect(calls.map((c) => c.path)).toEqual([
      OPEN_LIST,
      DETAILS,
      CHECKS,
      REVIEWS,
      undefined,
    ]);
    expect(graphQlCalls()[0]?.variables).toEqual({
      owner: 'acme',
      repo: 'widgets',
      number: 42,
      cursor: null,
      withQueueEvents: true,
    });
    expect(
      calls.every(
        (c) =>
          c.operation === 'core.pullRequest.poller.poll' &&
          c.credentialScope === 'pat-scope',
      ),
    ).toBe(true);
    expect(resolved).toBe(1);
  });

  it('looks up all states after no open PR and reports no status without one', async () => {
    REST[OPEN_LIST] = [];
    try {
      await expect(
        reader().fetchRepoPrTrackingDataForRemote(remote, 'feature'),
      ).resolves.toEqual({
        status: null,
        snapshot: null,
        branchName: 'feature',
        remote,
      });
      expect(calls.map((c) => c.path)).toEqual([OPEN_LIST, ALL_LIST]);
    } finally {
      REST[OPEN_LIST] = [listItem];
    }
  });

  it('marks partial failures complete:false: failed checks keep the snapshot, failed details fall back without one', async () => {
    const base = route;
    route = (path): Response => (path === CHECKS ? json({}, 404) : base(path));
    const noChecks = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
    });
    expect(noChecks.complete).toBe(false);
    expect(noChecks.trackingData.status?.checkStatus).toBe('none');
    expect(noChecks.trackingData.snapshot).not.toBeNull();
    route = (path): Response => (path === DETAILS ? json({}, 404) : base(path));
    const noDetails = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
    });
    expect(noDetails).toMatchObject({
      complete: false,
      trackingData: {
        snapshot: null,
        status: { prNumber: 42, title: 'T', checkStatus: 'failing' },
      },
    });
    // A malformed 200 is a failed part too, never an accepted shape.
    route = (path): Response =>
      path === DETAILS ? json({ number: 'x' }) : base(path);
    const malformed = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
    });
    expect(malformed.trackingData.snapshot).toBeNull();
    expect(malformed.complete).toBe(false);
  });

  it('ends the read on a credential refusal instead of returning partial data', async () => {
    const base = route;
    route = (path): Response =>
      path === undefined
        ? json({ message: 'Bad credentials' }, 401)
        : base(path);
    const error: unknown = await reader()
      .fetchTrackedPullRequestData({
        remote,
        branchName: 'feature',
        pullRequest: seed,
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(['not_authenticated', 'credential_reset']).toContain(
      isRecord(error) ? error.code : undefined,
    );
  });

  it('caps REST pages and drops checks read for a head the details no longer name', async () => {
    const base = route;
    const full = Array.from({ length: 100 }, (_, id) => ({
      id,
      user: { login: `u${id}` },
      state: 'COMMENTED',
    }));
    route = (path): Response =>
      path?.includes('/reviews?') ? json(full) : base(path);
    const capped = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
    });
    expect(calls.filter((c) => c.path?.includes('/reviews?'))).toHaveLength(30);
    expect(capped.complete).toBe(false);
    expect(capped.trackingData.status?.reviewers).toEqual([]);
    route = (path): Response =>
      path === DETAILS
        ? json(
            details({
              head: {
                ref: 'feature',
                sha: 'c'.repeat(40),
                repo: { full_name: 'acme/widgets' },
              },
            }),
          )
        : base(path);
    const moved = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
    });
    expect(moved.complete).toBe(false);
    expect(moved.trackingData.status?.checkStatus).toBe('none');
    expect(moved.trackingData.snapshot?.checks).toEqual({
      headSha: 'c'.repeat(40),
      items: [],
    });
  });

  it('rethrows a rate limit instead of degrading the read', async () => {
    const base = route;
    route = (path): Response =>
      path === OPEN_LIST ? json([listItem], 200, quota(0)) : base(path);
    await expect(
      reader().fetchRepoPrTrackingDataForRemote(remote, 'feature'),
    ).rejects.toMatchObject({
      code: 'rate_limited',
    });
    expect(calls.map((c) => c.path)).toEqual([OPEN_LIST]);
  });

  it('fetches comment collections with budget, and skips them below the floor with a notice', async () => {
    const full = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
      options: { includeCommentCollections: true },
    });
    expect(full.complete).toBe(true);
    expect(full.trackingData.snapshot).toMatchObject({
      includesComments: true,
      includesReviews: true,
      includesReviewComments: true,
      issueComments: [{ id: 5, body: 'hi' }],
      reviews: [{ id: 7, state: 'APPROVED' }],
    });
    calls = [];
    const base = route;
    const low = COMMENTS_FETCH_RATE_LIMIT_FLOOR - 5;
    route = (path): Response => {
      const response = base(path);
      return path === undefined
        ? response
        : json(REST[path ?? ''], response.status, quota(low));
    };
    const skipped: unknown[][] = [];
    const read = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
      options: {
        includeCommentCollections: true,
        priority: 'high',
        onCommentFetchSkipped: (...args) => skipped.push(args),
      },
    });
    expect(read.complete).toBe(false);
    expect(read.trackingData.snapshot).toMatchObject({
      includesComments: false,
      issueComments: [],
    });
    expect(calls.map((c) => c.path)).not.toContain(ISSUE_COMMENTS);
    expect(skipped).toEqual([
      [
        'Skipped GitHub comment fetches for acme/widgets#42 because the API rate-limit budget is low.',
        expect.objectContaining({ kind: 'primary', resource: 'core' }),
      ],
    ]);
  });

  it('salvages queueEvents-only GraphQL errors as incomplete and treats other errors as unknown', async () => {
    const queueError = {
      path: ['repository', 'pullRequest', 'queueEvents', 0],
    };
    const tracked = (): Promise<TrackedPullRequestRead> =>
      reader().fetchTrackedPullRequestData({
        remote,
        branchName: 'feature',
        pullRequest: seed,
      });
    route = (path): Response =>
      path === undefined
        ? json({ ...threads([{ isResolved: false }]), errors: [queueError] })
        : json(REST[path]);
    const salvaged = await tracked();
    expect(salvaged.complete).toBe(false);
    expect(salvaged.trackingData.status?.unresolvedReviewThreadCount).toBe(1);
    route = (path): Response =>
      path === undefined
        ? json({ ...threads([]), errors: [{ path: ['repository'] }] })
        : json(REST[path]);
    const failed = await tracked();
    expect(failed.complete).toBe(false);
    expect(
      failed.trackingData.status?.unresolvedReviewThreadCount,
    ).toBeUndefined();
  });

  it('stops paging threads without a cursor and at the page cap', async () => {
    const tracked = (): Promise<TrackedPullRequestRead> =>
      reader().fetchTrackedPullRequestData({
        remote,
        branchName: 'feature',
        pullRequest: seed,
      });
    route = (path): Response =>
      path === undefined
        ? json(threads([{ isResolved: false }], true, null))
        : json(REST[path]);
    const noCursor = await tracked();
    expect(graphQlCalls()).toHaveLength(1);
    expect(noCursor.complete).toBe(false);
    expect(
      noCursor.trackingData.status?.unresolvedReviewThreadCount,
    ).toBeUndefined();
    calls = [];
    route = (path): Response =>
      path === undefined
        ? json(threads([{ isResolved: false }], true, 'Y3Vy'))
        : json(REST[path]);
    const capped = await tracked();
    expect(graphQlCalls()).toHaveLength(OPEN_PR_GRAPHQL_MAX_PAGES);
    expect(graphQlCalls()[1]?.variables).toMatchObject({
      cursor: 'Y3Vy',
      withQueueEvents: false,
    });
    expect(capped.complete).toBe(true);
    expect(
      capped.trackingData.status?.unresolvedReviewThreadCount,
    ).toBeUndefined();
  });

  it('reuses GraphQL state and skips GraphQL for closed pull requests', async () => {
    const reused = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
      reuseGraphQlState: {
        unresolvedReviewThreadCount: 9,
        mergeQueue: undefined,
        mergeQueueSnapshot: undefined,
      },
    });
    expect(reused.trackingData.status?.unresolvedReviewThreadCount).toBe(9);
    REST[DETAILS] = details({ state: 'closed' });
    try {
      const closed = await reader().fetchTrackedPullRequestData({
        remote,
        branchName: 'feature',
        pullRequest: { ...seed, state: 'closed' },
      });
      expect(closed.trackingData.status?.state).toBe('closed');
      expect(closed.complete).toBe(true);
    } finally {
      REST[DETAILS] = details();
    }
    expect(graphQlCalls()).toEqual([]);
  });

  it('uses the caller dispatch scope as-is: gh CLI fallback reads match PAT reads', async () => {
    const pat = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
    });
    calls = [];
    resolved = 0;
    const gh = await reader().fetchTrackedPullRequestData({
      remote,
      branchName: 'feature',
      pullRequest: seed,
      options: { dispatchScope: { githubCliScope: 'gh-1' } },
    });
    expect(resolved).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(
      calls.every(
        (c) => c.githubCliScope === 'gh-1' && c.credentialScope === undefined,
      ),
    ).toBe(true);
    expect({ ...gh.trackingData.status, mergeQueue: undefined }).toEqual({
      ...pat.trackingData.status,
      mergeQueue: undefined,
    });
    expect(gh.complete).toBe(pat.complete);
  });

  it('refuses unscoped poller reads as not authenticated', async () => {
    await expect(
      reader({}).fetchRepoPrTrackingDataForRemote(remote, 'feature'),
    ).rejects.toMatchObject({ code: 'not_authenticated' });
    // The seeded entry never synthesizes a status from the seed either.
    await expect(
      reader({}).fetchTrackedPullRequestData({
        remote,
        branchName: 'feature',
        pullRequest: seed,
      }),
    ).rejects.toMatchObject({ code: 'not_authenticated' });
    expect(calls).toEqual([]);
  });

  it('ends an aborted read instead of returning a fallback status', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      reader().fetchTrackedPullRequestData({
        remote,
        branchName: 'feature',
        pullRequest: seed,
        options: { signal: controller.signal },
      }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    // Aborted while the broker backs off a failed GraphQL page: still rejects.
    const mid = new AbortController();
    const base = route;
    route = (path): Response => {
      if (path !== undefined) return base(path);
      mid.abort();
      return json({ message: 'unavailable' }, 503);
    };
    await expect(
      reader().fetchTrackedPullRequestData({
        remote,
        branchName: 'feature',
        pullRequest: seed,
        options: { signal: mid.signal },
      }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(graphQlCalls()).toHaveLength(1);
  });

  it('encodes branch names for the allowlist and revalidates with ETags', async () => {
    const path = `${REPO}/pulls?head=acme%3Afix%2Fit%27s%281%29&state=open&per_page=1`;
    route = (p): Response =>
      p === path
        ? calls.filter((c) => c.path === path).length > 1
          ? json(undefined, 304, { etag: '"v1"' })
          : json([], 200, { etag: '"v1"' })
        : json([]);
    const first = await reader().fetchRepoPrTrackingDataForRemote(
      remote,
      "fix/it's(1)",
    );
    const second = await reader().fetchRepoPrTrackingDataForRemote(
      remote,
      "fix/it's(1)",
    );
    expect(second).toEqual(first);
    const sent = calls.filter((c) => c.path === path);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.ifNoneMatch).toBeUndefined();
    expect(sent[1]?.ifNoneMatch).toBe('"v1"');
  });
});

// CAN-9912 S3d: the PR poller's interactive refresh path.
registerPrPollerRefreshSuite();

registerPrSweepDecodeSuite();
registerPrPollerSweepSuite();

// CAN-9912 S3f: the PR poller's prState advance.
registerPrPollerAdvanceSuite();
