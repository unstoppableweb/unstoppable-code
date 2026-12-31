import {
  CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS,
  McpHostRequestRespondParamsSchema,
} from '@canopy/protocol/canopy-core';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';
import { outcome, webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import { WEB_CORE_MCP_HOST_OPERATIONS } from '@/lib/web-core/mcp-host-requests';
import { connectionsForClients } from '../desktop-connections';
import {
  desktopServerKey,
  isDesktopCatalogEntryId,
} from '../desktop-server-key';
import { desktopHostWatcherCount } from '../host-requests';
import { proxyMcpRequest } from '../proxy';

type Row = Record<string, unknown>;

const HOST_KEY = 7;
const CHAT = '22222222-2222-4222-8222-222222222222';
const JSON_TYPE = { 'content-type': 'application/json' };

let requests: Row[];
let chats: Row[];
let sequence = 0;
let caller: Row;
let session: string | null;
let online = true;
let enabled = true;
let enabledTools: string[] | null;
let transmitted: { transmitted?: boolean };
let wake: (payload: string) => void = () => undefined;

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, wanted]) => {
    const value = row[key] ?? null;
    if (wanted === null || typeof wanted !== 'object') return value === wanted;
    if ('in' in wanted && Array.isArray(wanted.in))
      return wanted.in.includes(value);
    if (value === null) return false;
    return 'gt' in wanted
      ? Number(value) > Number(wanted.gt)
      : 'lte' in wanted && Number(value) <= Number(wanted.lte);
  });
const find = async ({ where }: { where: Row }) => {
  const row = requests.find((entry) => matches(entry, where));
  return row ? { ...row } : null;
};

const mockDb = {
  mcpHostRequest: {
    create: async ({ data }: { data: Row }) => {
      sequence += 1;
      const row = {
        ...data,
        id: sequence,
        externalId: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
        status: 'PENDING',
        createdAt: new Date(),
        updatedAt: new Date(),
        connection: {
          externalId: '11111111-1111-4111-8111-111111111111',
          upstreamUrl: 'desktop:key-ext/fs/default',
          kind: 'DESKTOP',
        },
      };
      requests.push(row);
      return row;
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const hit = requests.filter((row) => matches(row, where));
      for (const row of hit) Object.assign(row, data);
      return { count: hit.length };
    },
    findUnique: find,
    findFirst: find,
    findMany: async (query: { where: Row; orderBy: Row; take: number }) => {
      const [key] = Object.keys(query.orderBy);
      return requests
        .filter((row) => matches(row, query.where))
        .sort((a, b) => Number(a[key]) - Number(b[key]))
        .slice(0, query.take)
        .map((row) => ({ ...row }));
    },
  },
  webCoreConnection: {
    findFirst: async ({ where }: { where: Row }) =>
      online && where.userApiKeyId === HOST_KEY ? { id: 1 } : null,
  },
  userApiKey: { findUnique: async () => ({ coreSessionId: session }) },
  cloudChat: {
    findMany: async ({ where }: { where: Row }) =>
      chats.filter((row) => matches(row, where)),
  },
  $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
    if (sql.join('').includes('pg_notify')) wake(String(values[1]));
  },
  $queryRaw: async () => {
    sequence += 1;
    return [{ value: BigInt(sequence) }];
  },
  $transaction: (
    work: ((tx: unknown) => unknown) | Promise<unknown>[],
    options?: { isolationLevel?: string },
  ) => {
    if (!Array.isArray(work)) return work(mockDb);
    reads.push([work.length, options?.isolationLevel]);
    return Promise.all(work);
  },
};

jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockDb;
  },
}));
jest.mock('@/lib/realtime/pg-listener', () => ({
  setMcpHostRequestHandler: (handler: typeof wake) => {
    wake = handler;
  },
  ensureRealtimeListener: async () => undefined,
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: async () => ({ ok: true, user: caller }),
}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({}),
}));
jest.mock('@/lib/feature-flags/desktop-cloud-chats', () => ({
  isDesktopCloudChatsEnabledFor: async () => enabled,
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: () => ({ id: 'brand' }),
}));
jest.mock('@/lib/llm-proxy/gateway-forward', () => ({
  runCorrelatedProxyRoute: (run: (marker: object) => Promise<Response>) =>
    run(transmitted),
  withGatewayCorrelation: (response: Response) => response,
  STRIPPED_REQUEST_HEADERS: [],
}));
jest.mock('../proxy-brand-claim', () => ({
  verifyMcpProxyBrandClaim: () => null,
}));
jest.mock('../token-resolver', () => ({}));
jest.mock('../outbound', () => ({}));
jest.mock('../extra-headers', () => ({ resolveExtraHeaders: () => ({}) }));
jest.mock('../service', () => ({
  getProxyConnection: async () => ({
    ok: true,
    connection: {
      id: 10,
      userId: 1,
      kind: 'DESKTOP',
      serverKey: 'desktop:key-ext:fs',
      configId: 'default',
      status: 'CONNECTED',
      enabledTools,
      hostApiKeyId: HOST_KEY,
    },
  }),
}));

const tick = (ms = 0) => jest.advanceTimersByTimeAsync(ms);

const callers: AbortController[] = [];
async function callTool(message: Row = {}, caller = new AbortController()) {
  callers.push(caller);
  const response = proxyMcpRequest(
    new Request('https://cloud.example/api/v1/mcp-proxy/route-1', {
      method: 'POST',
      headers: { ...JSON_TYPE, cookie: 'session=secret' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        ...message,
      }),
      signal: caller.signal,
    }),
    'route-1',
  );
  await tick();
  return { response, id: String(requests.at(-1)?.externalId) };
}

const refusal = async (response: Promise<Response>) => {
  const answer = await response;
  return [answer.status, (await answer.json()).error];
};

const desktop = (userApiKeyId = HOST_KEY): WebCoreSession => ({
  ...webCoreTestSession(1),
  auth: { kind: 'desktop-key', userApiKeyId },
});

const reads: unknown[] = [];
const streams: { close: () => Promise<unknown> }[] = [];
function serve(from = 0) {
  const { stream } =
    WEB_CORE_MCP_HOST_OPERATIONS['core.integration.mcpHostRequests'];
  if (stream === undefined) throw new Error('not a stream');
  const abort = new AbortController();
  const frames = stream
    .frames({
      session: desktop(),
      params: {},
      from: { daemonEpoch: 'mcp-host-requests-v1', sequence: from },
      signal: abort.signal,
    })
    [Symbol.asyncIterator]();
  const opened = {
    peek: async () => {
      const next = await frames.next();
      if (next.done) throw new Error('the stream closed');
      return next.value;
    },
    next: async () => {
      const frame = await opened.peek();
      if (frame.kind !== 'item') return frame;
      await frame.ready?.();
      return frame.item;
    },
    close: async () => {
      abort.abort();
      await frames.return?.();
    },
  };
  streams.push(opened);
  return opened;
}

const RESPOND = 'core.integration.mcpHostRequest.respond';
const respond = (requestId: string, answer: Row = {}, as = desktop()) =>
  outcome(
    callWebCoreOperation(
      as,
      RESPOND,
      { requestId, status: 200, headers: {}, bodyBase64: '', ...answer },
      CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS[RESPOND].result,
    ),
  );
const json = (value: unknown) => ({
  headers: JSON_TYPE,
  bodyBase64: Buffer.from(JSON.stringify(value)).toString('base64'),
});
const withdrawn = (requestId: string, reason: string) => ({
  requestId,
  withdrawn: true,
  reason,
});

beforeEach(() => {
  jest.useFakeTimers();
  requests = [];
  sequence = 0;
  caller = { id: 1, apiKeyId: 5, apiKeySource: 'COWORK_SESSION' };
  session = 'session-1';
  online = true;
  enabled = true;
  enabledTools = null;
  transmitted = { transmitted: false };
  chats = [
    {
      externalId: CHAT,
      title: 'Plan\nthe launch',
      coreAgentSessionId: 'session-1',
      sharedContainer: null,
      workspace: { ownerOrganizationId: null, account: { userId: 1 } },
    },
  ];
});

afterEach(async () => {
  for (const open of callers.splice(0)) open.abort();
  for (const stream of streams.splice(0)) await stream.close();
  expect(desktopHostWatcherCount(HOST_KEY)).toBe(0);
  jest.useRealTimers();
});

describe('who may reach a desktop’s own MCP servers', () => {
  const chat = (change: Row) => () => Object.assign(chats[0], change);
  const DENIED = [403, 'mcp_desktop_not_available_here'];
  const OFFLINE = [503, 'mcp_desktop_offline'];
  it.each<[string, () => unknown, (string | number)[]]>([
    ['a shared chat', chat({ sharedContainer: { id: 1 } }), DENIED],
    [
      'an organization’s chat',
      chat({ workspace: { ownerOrganizationId: 9, account: { userId: 1 } } }),
      DENIED,
    ],
    [
      'another person’s chat',
      chat({
        workspace: { ownerOrganizationId: null, account: { userId: 2 } },
      }),
      DENIED,
    ],
    ['a session with two chats', () => chats.push({ ...chats[0] }), DENIED],
    ['a session without a chat', () => (session = 'other'), DENIED],
    ['a key without a session', () => (session = null), DENIED],
    ['a key a person made', () => (caller.apiKeySource = 'MANUAL'), DENIED],
    ['an owner without desktop cloud chats', () => (enabled = false), OFFLINE],
    ['anyone while the desktop is offline', () => (online = false), OFFLINE],
  ])('refuses %s and records nothing', async (_name, arrange, answer) => {
    arrange();
    expect(await refusal((await callTool()).response)).toEqual(answer);
    expect(requests).toEqual([]);
    expect(transmitted.transmitted).toBe(false);
  });

  it('lets only a desktop serve them: never a browser or the web itself', async () => {
    const { id } = await callTool();
    expect(await respond(id, {}, webCoreTestSession(1))).toMatchObject({
      ok: false,
      error: { kind: 'permission_denied' },
    });
    expect(requests[0]?.status).toBe('PENDING');
    expect(WEB_CAPABILITIES.cloudReachBack).not.toBe(true);
  });

  it('takes no server-initiated stream', async () => {
    const response = await proxyMcpRequest(
      new Request('https://cloud.example/api/v1/mcp-proxy/route-1'),
      'route-1',
    );
    expect(response.status).toBe(405);
  });

  it('shows desktop servers to no client that cannot use them, nor lets the web edit their tools', () => {
    expect(
      connectionsForClients([{ kind: 'CUSTOM' }, { kind: 'DESKTOP' }]),
    ).toEqual([{ kind: 'CUSTOM' }]);
    const key = desktopServerKey('key-ext', 'fs');
    expect(isDesktopCatalogEntryId(`app:${key}/default`)).toBe(true);
    expect(isDesktopCatalogEntryId('app:custom-server/default')).toBe(false);
  });
});

describe('answering a call', () => {
  it('sends it to a waiting desktop at once and returns that desktop’s first answer', async () => {
    const stream = serve();
    const waiting = stream.next();
    await tick(50);
    const { response, id } = await callTool();
    expect(transmitted.transmitted).toBe(true);
    expect(await waiting).toEqual({
      requestId: id,
      connectionId: '11111111-1111-4111-8111-111111111111',
      serverId: 'fs',
      configId: 'default',
      method: 'POST',
      headers: JSON_TYPE,
      bodyBase64: Buffer.from(
        '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
      ).toString('base64'),
      deadlineAt: new Date(Date.now() + 300_000).toISOString(),
      chat: { id: CHAT, title: 'Plan the launch' },
    });
    expect(await respond(id, {}, desktop(8))).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    expect(
      await respond(id, { headers: { 'set-cookie': 'a=b' } }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(await respond(id, json({ result: {} }))).toMatchObject({
      result: { outcome: 'applied' },
    });
    expect(await respond(id, { status: 500 })).toMatchObject({
      result: { outcome: 'already_settled' },
    });
    await tick(1_000);
    const answer = await response;
    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toBe('application/json');
    expect(await answer.text()).toBe('{"result":{}}');
  });

  it('returns an answer without a body, and accepts no informational status', async () => {
    const { response, id } = await callTool();
    await serve().next();
    const empty = { requestId: id, headers: {}, bodyBase64: '' };
    const accepts = (status: number) =>
      McpHostRequestRespondParamsSchema.safeParse({ ...empty, status }).success;
    expect([accepts(204), accepts(101)]).toEqual([true, false]);
    await respond(id, { status: 204 });
    await tick(1_000);
    expect(await response).toMatchObject({ status: 204, body: null });
  });

  it('offers and calls only the tools the owner left on', async () => {
    enabledTools = ['allowed'];
    const blocked = await callTool({ params: { name: 'disabled' } });
    expect(await (await blocked.response).json()).toHaveProperty('error');
    expect(requests).toEqual([]);
    const { response, id } = await callTool({ method: 'tools/list' });
    await serve().next();
    const tools = [{ name: 'allowed' }, { name: 'disabled' }];
    await respond(id, json({ jsonrpc: '2.0', id: 1, result: { tools } }));
    await tick(1_000);
    expect(await (await response).json()).toMatchObject({
      result: { tools: [{ name: 'allowed' }] },
    });
  });

  it('times out at the deadline, and takes no answer after it', async () => {
    const { response, id } = await callTool();
    await serve().next();
    await tick(300_000);
    expect(await refusal(response)).toEqual([504, 'mcp_desktop_timeout']);
    expect(await respond(id)).toMatchObject({
      result: { outcome: 'already_settled' },
    });
  });
});

describe('never running a call twice', () => {
  const LOST = [502, 'mcp_desktop_lost'];

  it('withdraws a delivered call when the desktop reconnects, and tells the caller it was lost', async () => {
    const { response, id } = await callTool();
    const dropped = serve();
    expect(await dropped.next()).toMatchObject({ requestId: id });
    await dropped.close();
    reads.length = 0;
    expect(await serve().next()).toEqual(withdrawn(id, 'redelivery_refused'));
    expect(reads[0]).toEqual([2, 'RepeatableRead']);
    await tick(1_000);
    expect(await refusal(response)).toEqual(LOST);
  });

  it('delivers a call to one of two streams that read it together', async () => {
    const { response, id } = await callTool();
    const [first, second] = [await serve().peek(), await serve().peek()];
    if (first.kind !== 'item' || second.kind !== 'item')
      throw new Error('no items');
    await first.ready?.();
    await second.ready?.();
    expect(first.item).toMatchObject({ requestId: id, serverId: 'fs' });
    expect(second.item).toEqual(withdrawn(id, 'redelivery_refused'));
    await tick(1_000);
    expect(await refusal(response)).toEqual(LOST);
    expect(await serve().next()).toEqual(withdrawn(id, 'redelivery_refused'));
  });

  it.each([
    ['the caller left', 'caller_gone', 1_000],
    ['its deadline passed', 'deadline', 300_000],
  ])(
    'does not deliver a call that waited for room until %s, and keeps serving',
    async (_name, reason, waited) => {
      const abort = new AbortController();
      const { id } = await callTool({}, abort);
      const stream = serve();
      const frame = await stream.peek();
      if (reason === 'caller_gone') abort.abort();
      await tick(waited);
      if (frame.kind !== 'item') throw new Error('no item');
      await frame.ready?.();
      expect(frame.item).toEqual(withdrawn(id, reason));
      const next = await callTool();
      expect(await stream.next()).toMatchObject({
        requestId: next.id,
        serverId: 'fs',
      });
    },
  );

  it('tells the desktop when the caller of a delivered call leaves, live and after a reconnect', async () => {
    const abort = new AbortController();
    const { id } = await callTool({}, abort);
    const stream = serve();
    await stream.next();
    const told = stream.next();
    abort.abort();
    await tick(1_000);
    expect(await told).toEqual(withdrawn(id, 'caller_gone'));
    expect(await serve().next()).toEqual(withdrawn(id, 'caller_gone'));
  });

  async function abandonDelivered(count: number) {
    const stream = serve();
    for (let i = 0; i < count; i += 8) {
      const abort = new AbortController();
      for (let call = 0; call < 8; call += 1) {
        await callTool({}, abort);
        await stream.next();
      }
      abort.abort();
      await tick(1_000);
      for (let call = 0; call < 8; call += 1) await stream.next();
    }
    await stream.close();
  }

  it('reports every withdrawal across a full page after a reconnect', async () => {
    await abandonDelivered(32);
    const { id } = await callTool();
    const sent = serve(sequence - 1);
    await sent.next();
    await sent.close();
    const reopened = serve();
    const told = [];
    for (let i = 0; i < 33; i += 1) told.push(await reopened.next());
    expect(told.slice(0, 32)).toEqual(
      requests
        .slice(0, 32)
        .map((row) => withdrawn(String(row.externalId), 'caller_gone')),
    );
    expect(told[32]).toEqual(withdrawn(id, 'redelivery_refused'));
  });

  it('never delays a live call behind withdrawals too old to matter', async () => {
    await abandonDelivered(40);
    await tick(300_000);
    const { id } = await callTool();
    expect(await serve().next()).toMatchObject({
      requestId: id,
      serverId: 'fs',
    });
  });

  it('ends the stream once desktop cloud chats are turned off', async () => {
    enabled = false;
    expect(await serve().next()).toMatchObject({
      kind: 'end',
      error: { kind: 'capability_unavailable' },
    });
  });
});
