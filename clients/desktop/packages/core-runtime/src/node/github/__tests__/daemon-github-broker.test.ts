// CAN-4109: the daemon's GitHub broker sends only GraphQL queries, and only
// inside a pull request dispatch, handing each HTTP request to the host's
// transport with an audience naming the dispatch's operation and key.
import type { GitHubCredentialAudience } from '../../git/github-credential-lease';
import {
  createDaemonGitHubBroker,
  isGitHubQueryDocument,
  type DaemonGitHubBroker,
  type GitHubReadOperation,
} from '../daemon-github-broker';

const QUERY =
  'query Status($owner: String!) { repository(owner: $owner) { id } }';
const LIST_QUERY =
  'query List($owner: String!) { repository(owner: $owner) { pullRequests(first: 1) { totalCount } } }';
const VIEWER_QUERY = '{ viewer { login } }';

let sent: { audience: GitHubCredentialAudience; body: string }[];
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
    },
    log: () => undefined,
    transport: async ({ audience, body }) => {
      sent.push({ audience, body });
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
    expect(sent.map(({ body }) => JSON.parse(body) as unknown)).toEqual([
      { query: LIST_QUERY, variables: { owner: 'acme' } },
    ]);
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
