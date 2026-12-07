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
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { APP_SCOPE_PROJECT_IDS } from '@canopy/protocol/chat-targets';
import { w5RecordPathFor } from '../../w5/record-port/contract';
import { createDaemonPullRequestHost } from '../daemon-pull-request-host';
import type { GitHubRequestHandle } from '../request-handle';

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
      'core.pullRequest.create': [],
      'core.pullRequest.update': [],
      'core.pullRequest.merge': [QUERY],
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
