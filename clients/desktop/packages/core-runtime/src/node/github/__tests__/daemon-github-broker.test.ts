// CAN-4109: the daemon's GitHub broker sends only GraphQL queries, and only
// inside a pull request dispatch, handing each HTTP request to the host's
// transport with an audience naming the dispatch's operation and key.
import type { GitHubCredentialAudience } from '../../git/github-credential-lease';
import {
  createDaemonGitHubBroker,
  isGitHubQueryDocument,
  type DaemonGitHubBroker,
  type DaemonGitHubReadBroker,
  type GitHubReadOperation,
  type GitHubSendRequest,
} from '../daemon-github-broker';
import {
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
  method?: string;
  path?: string;
  body?: string;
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
      'core.pullRequest.create': [],
      'core.pullRequest.update': [],
      'core.pullRequest.merge': [QUERY],
      'core.pullRequest.close': [],
      'core.pullRequest.reopen': [],
      'core.pullRequest.labels.replace': [],
      'core.pullRequest.reviewers.request': [],
    },
    log: () => undefined,
    transport: async ({ audience, method, path, body }) => {
      sent.push({
        audience,
        ...(method === undefined ? {} : { method }),
        ...(path === undefined ? {} : { path }),
        ...(body === undefined ? {} : { body }),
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
