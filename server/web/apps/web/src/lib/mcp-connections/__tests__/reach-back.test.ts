/**
 * Reach-back (CAN-6176, PR 6): cloud chats call MCP servers on their owner's
 * own desktop through the web core. Pins the owner gate (D27), delivery at
 * most once (D23), offline, lost and timeout answers (D22, D23), that a
 * request wakes the desktop's stream at once, and that only a desktop-key
 * connection holds `core.integration.host` (D21).
 */
interface RequestRow {
  id: number;
  externalId: string;
  connectionId: number;
  hostApiKeyId: number;
  status: 'PENDING' | 'DELIVERED' | 'ANSWERED' | 'WITHDRAWN';
  withdrawnReason: string | null;
  withdrawalSequence: number | null;
  chatExternalId: string;
  chatTitle: string;
  method: string;
  headers: Record<string, string>;
  bodyBase64: string;
  deadlineAt: Date;
  deliveredAt: Date | null;
  answeredAt: Date | null;
  responseStatus: number | null;
  responseHeaders: Record<string, string> | null;
  responseBodyBase64: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const db = {
  requests: [] as RequestRow[],
  keys: new Map<number, { coreSessionId: string | null }>(),
  chats: [] as {
    externalId: string;
    title: string | null;
    coreAgentSessionId: string;
    shared: boolean;
    ownerOrganizationId: number | null;
    ownerUserId: number;
  }[],
  /** Host key ids with a live leased connection holding the stream open. */
  online: new Set<number>(),
  wakes: 0,
  /** Advisory locks taken, by key. */
  locks: [] as string[],
  /** The `mcp_host_requests` handler, called by each NOTIFY. */
  notify: null as ((payload: string) => void) | null,
  /** The request table's id sequence, which withdrawals draw from too. */
  sequence: 0,
  /** The canopy-desktop-cloud-chats flag for the caller. */
  desktopFlag: true,
  /** The gateway delivery marker of the last proxied request. */
  marker: null as { transmitted?: boolean } | null,
  /** The isolation level of each batch of reads. */
  readIsolation: [] as unknown[],
  /** The DESKTOP connection's enabled tools; null allows every tool. */
  enabledTools: null as string[] | null,
};

const DESKTOP_CONNECTION = {
  id: 10,
  externalId: '11111111-1111-4111-8111-111111111111',
  upstreamUrl: 'desktop:key-ext/fs/default',
  kind: 'DESKTOP' as const,
};

type Where = Record<string, unknown>;
const statusIn = (where: Where, row: RequestRow): boolean => {
  const status = where.status;
  if (status === undefined) return true;
  if (typeof status === 'string') return row.status === status;
  const list = (status as { in: string[] }).in;
  return list.includes(row.status);
};
const matches = (where: Where, row: RequestRow): boolean =>
  (where.externalId === undefined || row.externalId === where.externalId) &&
  (where.withdrawalSequence === undefined ||
    (row.withdrawalSequence !== null &&
      row.withdrawalSequence >
        (where.withdrawalSequence as { gt: number }).gt)) &&
  (where.id === undefined ||
    (typeof where.id === 'number'
      ? row.id === where.id
      : row.id > (where.id as { gt: number }).gt)) &&
  (where.hostApiKeyId === undefined ||
    row.hostApiKeyId === where.hostApiKeyId) &&
  statusIn(where, row) &&
  (where.deadlineAt === undefined ||
    ('gt' in (where.deadlineAt as object)
      ? row.deadlineAt > (where.deadlineAt as { gt: Date }).gt
      : row.deadlineAt <= (where.deadlineAt as { lte: Date }).lte));

jest.mock('@/lib/prisma', () => ({
  prisma: {
    mcpHostRequest: {
      create: ({ data }: { data: Partial<RequestRow> }) => {
        db.sequence += 1;
        const id = db.sequence;
        const row: RequestRow = {
          id,
          externalId: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
          connectionId: data.connectionId ?? 0,
          hostApiKeyId: data.hostApiKeyId ?? 0,
          status: 'PENDING',
          withdrawnReason: null,
          withdrawalSequence: null,
          chatExternalId: data.chatExternalId ?? '',
          chatTitle: data.chatTitle ?? '',
          method: data.method ?? 'POST',
          headers: (data.headers as Record<string, string>) ?? {},
          bodyBase64: data.bodyBase64 ?? '',
          deadlineAt: data.deadlineAt ?? new Date(),
          deliveredAt: null,
          answeredAt: null,
          responseStatus: null,
          responseHeaders: null,
          responseBodyBase64: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        db.requests.push(row);
        return Promise.resolve({ externalId: row.externalId });
      },
      updateMany: ({
        where,
        data,
      }: {
        where: Where;
        data: Partial<RequestRow>;
      }) => {
        const hit = db.requests.filter((row) => matches(where, row));
        for (const row of hit)
          Object.assign(row, data, { updatedAt: new Date() });
        return Promise.resolve({ count: hit.length });
      },
      findUnique: ({ where }: { where: Where }) =>
        Promise.resolve(db.requests.find((row) => matches(where, row)) ?? null),
      findFirst: ({ where }: { where: Where }) =>
        Promise.resolve(db.requests.find((row) => matches(where, row)) ?? null),
      findMany: ({ where, take }: { where: Where; take?: number }) =>
        Promise.resolve(
          db.requests
            .filter((row) => matches(where, row))
            .sort((a, b) =>
              where.withdrawalSequence === undefined
                ? a.id - b.id
                : (a.withdrawalSequence ?? 0) - (b.withdrawalSequence ?? 0),
            )
            .slice(0, take)
            .map((row) => ({ ...row, connection: DESKTOP_CONNECTION })),
        ),
    },
    webCoreConnection: {
      findFirst: ({ where }: { where: { userApiKeyId: number } }) =>
        Promise.resolve(db.online.has(where.userApiKeyId) ? { id: 1 } : null),
      findMany: ({ where }: { where: { userApiKeyId: number } }) =>
        Promise.resolve(
          db.online.has(where.userApiKeyId) ? [{ externalId: 'conn-ext' }] : [],
        ),
    },
    $executeRaw: (sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join('?');
      if (text.includes('pg_notify')) {
        db.wakes += 1;
        db.notify?.(String(values[1]));
      } else if (text.includes('pg_advisory_xact_lock'))
        db.locks.push(String(values[0]));
      return Promise.resolve(1);
    },
    $queryRaw: (sql: TemplateStringsArray) => {
      if (!sql.join('?').includes('nextval'))
        return Promise.reject(new Error('unexpected query'));
      db.sequence += 1;
      return Promise.resolve([{ value: BigInt(db.sequence) }]);
    },
    $transaction: (
      work: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[],
      options?: { isolationLevel?: string },
    ) => {
      if (Array.isArray(work)) {
        db.readIsolation.push(options?.isolationLevel);
        return Promise.all(work);
      }
      return work(jest.requireMock<{ prisma: unknown }>('@/lib/prisma').prisma);
    },
    userApiKey: {
      findUnique: ({ where }: { where: { id: number } }) =>
        Promise.resolve(db.keys.get(where.id) ?? null),
    },
    cloudChat: {
      findMany: ({ where }: { where: { coreAgentSessionId: string } }) =>
        Promise.resolve(
          db.chats
            .filter(
              (chat) => chat.coreAgentSessionId === where.coreAgentSessionId,
            )
            .map((chat) => ({
              externalId: chat.externalId,
              title: chat.title,
              sharedContainer: chat.shared ? { id: 1 } : null,
              workspace: {
                ownerOrganizationId: chat.ownerOrganizationId,
                account: { userId: chat.ownerUserId },
              },
            })),
        ),
    },
  },
}));
jest.mock('@/lib/realtime/pg-listener', () => ({
  MCP_HOST_REQUEST_CHANNEL: 'mcp_host_requests',
  setMcpHostRequestHandler: (handler: (payload: string) => void) => {
    db.notify = handler;
  },
  ensureRealtimeListener: () => Promise.resolve(),
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: () =>
    Promise.resolve({
      ok: true,
      user: { id: 1, apiKeyId: 5, apiKeySource: 'COWORK_SESSION' },
    }),
}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: () => Promise.resolve({}),
}));
jest.mock('@/lib/feature-flags/mcp-account-connections', () => ({
  isMcpAccountConnectionsEnabledFor: () => Promise.resolve(true),
}));
jest.mock('@/lib/feature-flags/desktop-cloud-chats', () => ({
  isDesktopCloudChatsEnabledFor: () => Promise.resolve(db.desktopFlag),
}));
jest.mock('@/lib/brand', () => ({ requireBrandForRequest: () => null }));
jest.mock('@/lib/llm-proxy/gateway-forward', () => ({
  runCorrelatedProxyRoute: (
    run: (marker: { transmitted?: boolean }) => Promise<Response>,
  ) => {
    db.marker = { transmitted: false };
    return run(db.marker);
  },
  withGatewayCorrelation: (response: Response) => response,
  STRIPPED_REQUEST_HEADERS: [],
}));
jest.mock('../proxy-brand-claim', () => ({
  MCP_PROXY_BRAND_CLAIM_HEADER: 'x-claim',
  verifyMcpProxyBrandClaim: () => null,
}));
jest.mock('../token-resolver', () => ({}));
jest.mock('../outbound', () => ({}));
jest.mock('../extra-headers', () => ({ resolveExtraHeaders: () => ({}) }));
jest.mock('../service', () => ({
  getProxyConnection: () =>
    Promise.resolve({
      ok: true,
      connection: {
        id: 10,
        externalId: '11111111-1111-4111-8111-111111111111',
        userId: 1,
        kind: 'DESKTOP',
        serverKey: 'desktop:key-ext:fs',
        configId: 'default',
        displayName: 'Files',
        upstreamUrl: 'desktop:key-ext/fs/default',
        authMode: 'NONE',
        status: 'CONNECTED',
        enabledTools: db.enabledTools,
        version: 1,
        extraHeadersEnc: null,
        extraHeadersKeyVersion: null,
        hostApiKeyId: 7,
        brand: null,
      },
    }),
}));

import {
  CORE_INTEGRATION_HOST_GRANT,
  CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MCP_HOST_STREAM_DEFINITIONS,
  McpHostRequestRespondParamsSchema,
} from '@canopy/protocol/canopy-core';
import { proxyMcpRequest } from '../proxy';
import {
  awaitDesktopHostAnswer,
  desktopHostFrames,
  desktopHostStream,
  desktopHostWatcherCount,
  desktopReachAllowed,
  withdrawDesktopHostRequest,
  enqueueDesktopHostRequest,
  respondToDesktopHostRequest,
} from '../host-requests';
import { webCoreGrants } from '@/lib/web-core/manifest';
import { connectionsForClients } from '../desktop-connections';
import {
  desktopServerKey,
  isDesktopCatalogEntryId,
} from '../desktop-server-key';
import { WEB_CORE_MCP_HOST_OPERATIONS } from '@/lib/web-core/mcp-host-requests';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';

const HOST_KEY = 7;
const COWORK = { apiKeyId: 5, apiKeySource: 'COWORK_SESSION' };
const toolCall = (): Request =>
  new Request('https://cloud.example/api/v1/mcp-proxy/route-1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' }),
  });

beforeEach(() => {
  db.requests = [];
  db.keys = new Map([[5, { coreSessionId: 'session-1' }]]);
  db.chats = [
    {
      externalId: '22222222-2222-4222-8222-222222222222',
      title: 'Plan\nthe launch',
      coreAgentSessionId: 'session-1',
      shared: false,
      ownerOrganizationId: null,
      ownerUserId: 1,
    },
  ];
  db.online = new Set([HOST_KEY]);
  db.wakes = 0;
  db.locks = [];
  db.sequence = 0;
  db.desktopFlag = true;
  db.marker = null;
  db.readIsolation = [];
  db.enabledTools = null;
});

const CHAT = { id: '22222222-2222-4222-8222-222222222222', title: 'Plan' };
const enqueue = (now?: Date): ReturnType<typeof enqueueDesktopHostRequest> =>
  enqueueDesktopHostRequest(
    { id: 10, hostApiKeyId: HOST_KEY },
    {
      method: 'POST',
      headers: new Headers(),
      body: new Uint8Array(),
      chat: CHAT,
    },
    now,
  );

/** Waits for the proxy to record its request. */
async function recorded(): Promise<void> {
  for (let i = 0; i < 50 && db.requests.length === 0; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

/** The stream's next frame, or `idle` when none comes within `ms`. */
function within<T>(next: Promise<T>, ms = 1_000): Promise<T | 'idle'> {
  return Promise.race([
    next,
    new Promise<'idle'>((resolve) => setTimeout(() => resolve('idle'), ms)),
  ]);
}

describe('reach-back to a desktop MCP server (CAN-6176)', () => {
  it('never lets the web itself reach back into a desktop: its capabilities leave cloudReachBack off', () => {
    // Only a desktop serves its own MCP servers to cloud chats; the
    // desktop side is pinned in reach-back-desktop.qualification.test.ts.
    expect(WEB_CAPABILITIES.cloudReachBack).not.toBe(true);
  });

  it('grants core.integration.host to a desktop-key connection only', () => {
    const desktop = webCoreGrants('user:u-1', {
      kind: 'desktop-key',
      userApiKeyId: HOST_KEY,
    });
    const browser = webCoreGrants('user:u-1', {
      kind: 'browser',
      sessionId: 3,
    });
    expect(desktop.has(CORE_INTEGRATION_HOST_GRANT)).toBe(true);
    expect(browser.has(CORE_INTEGRATION_HOST_GRANT)).toBe(false);
    expect(webCoreGrants('user:u-1').has(CORE_INTEGRATION_HOST_GRANT)).toBe(
      false,
    );
    // Both operations require it, so a browser session is denied before them.
    for (const definition of [
      CORE_INTEGRATION_MCP_HOST_STREAM_DEFINITIONS[
        'core.integration.mcpHostRequests'
      ],
      CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS[
        'core.integration.mcpHostRequest.respond'
      ],
    ])
      expect(definition.requiredGrants).toEqual([CORE_INTEGRATION_HOST_GRANT]);
  });

  describe('the owner gate (D27)', () => {
    it('allows a cloud turn in the owner’s own unshared personal chat', async () => {
      await expect(desktopReachAllowed(COWORK, 1)).resolves.toEqual({
        id: CHAT.id,
        title: 'Plan\nthe launch',
      });
    });

    it('refuses an organization workspace, an unbound session, another owner and other keys', async () => {
      db.chats[0].ownerOrganizationId = 9;
      await expect(desktopReachAllowed(COWORK, 1)).resolves.toBeNull();
      db.chats[0].ownerOrganizationId = null;

      await expect(desktopReachAllowed(COWORK, 2)).resolves.toBeNull();

      db.keys.set(5, { coreSessionId: 'session-without-chat' });
      await expect(desktopReachAllowed(COWORK, 1)).resolves.toBeNull();
      db.keys.set(5, { coreSessionId: null });
      await expect(desktopReachAllowed(COWORK, 1)).resolves.toBeNull();

      await expect(
        desktopReachAllowed({ apiKeyId: 5, apiKeySource: 'MANUAL' }, 1),
      ).resolves.toBeNull();
    });

    it('refuses a shared chat, including one shared mid-turn', async () => {
      await expect(desktopReachAllowed(COWORK, 1)).resolves.toEqual({
        id: CHAT.id,
        title: 'Plan\nthe launch',
      });
      // Shared before the turn's next call: a recipient may now write turns
      // that present the owner's key.
      db.chats[0].shared = true;
      await expect(desktopReachAllowed(COWORK, 1)).resolves.toBeNull();
    });

    it('answers 403 through the proxy and records nothing for a refused turn', async () => {
      db.chats[0].shared = true;
      const response = await proxyMcpRequest(toolCall(), 'route-1');
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: 'mcp_desktop_not_available_here',
      });
      expect(db.requests).toEqual([]);
      // Nothing reached the desktop, so the failure may read as never sent.
      expect(db.marker?.transmitted).toBe(false);
    });
  });

  it('answers 503 at once while desktop cloud chats are off for the owner, recording nothing', async () => {
    db.desktopFlag = false;
    const response = await proxyMcpRequest(toolCall(), 'route-1');
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'mcp_desktop_offline',
    });
    expect(db.requests).toEqual([]);
  });

  it('keeps DESKTOP rows out of the connection list clients parse', () => {
    expect(
      connectionsForClients([
        { kind: 'CUSTOM' },
        { kind: 'DESKTOP' },
        { kind: 'CURATED' },
      ]).map((connection) => connection.kind),
    ).toEqual(['CUSTOM', 'CURATED']);
  });

  it('answers 503 at once while the desktop is offline, recording nothing', async () => {
    db.online.clear();
    const response = await proxyMcpRequest(toolCall(), 'route-1');
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'mcp_desktop_offline',
    });
    expect(db.requests).toEqual([]);
  });

  it('refuses a GET: no server-initiated streams over reach-back', async () => {
    const response = await proxyMcpRequest(
      new Request('https://cloud.example/api/v1/mcp-proxy/route-1'),
      'route-1',
    );
    expect(response.status).toBe(405);
  });

  it('delivers a request once and returns the desktop’s answer to the caller', async () => {
    const answered = proxyMcpRequest(toolCall(), 'route-1');
    await recorded();
    expect(db.wakes).toBe(1);
    // Inserted under the desktop's lock, so its requests commit in id order
    // and a stream reading past one never skips an earlier one.
    expect(db.locks).toEqual([`mcp-host-requests:${String(HOST_KEY)}`]);
    // Recorded, so a failure from here may follow a run: never `not-sent`.
    expect(db.marker?.transmitted).toBe(true);
    const [frame] = await desktopHostFrames(HOST_KEY, 0, new Date());
    expect(frame).toMatchObject({
      kind: 'request',
      item: {
        serverId: 'fs',
        configId: 'default',
        method: 'POST',
        // The chat as the proxy received it: its title on one line.
        chat: { id: CHAT.id, title: 'Plan the launch' },
      },
    });
    if (frame.kind !== 'request') throw new Error('expected a request');
    await expect(frame.claim()).resolves.toBe(true);
    await expect(frame.claim()).resolves.toBe(false);
    const body = Buffer.from('{"result":{}}').toString('base64');
    const params = {
      requestId: frame.item.requestId,
      status: 200,
      headers: { 'content-type': 'application/json' },
      bodyBase64: body,
    };
    await expect(
      respondToDesktopHostRequest(HOST_KEY, params),
    ).resolves.toMatchObject({ outcome: 'applied' });
    // A second answer changes nothing.
    await expect(
      respondToDesktopHostRequest(HOST_KEY, { ...params, status: 500 }),
    ).resolves.toMatchObject({ outcome: 'already_settled' });
    const response = await answered;
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('{"result":{}}');
    // Another desktop's key can't answer it, and an unknown id is not found.
    await expect(respondToDesktopHostRequest(8, params)).resolves.toBeNull();
  });

  it('never delivers twice: a request a dropped stream sent is withdrawn on reopen and its caller told it was lost', async () => {
    const queued = await enqueue();
    const [first] = await desktopHostFrames(HOST_KEY, 0, new Date());
    if (first.kind !== 'request') throw new Error('expected a request');
    await first.claim();
    // The stream dropped before the answer; a new one starts from the start.
    const [again] = await desktopHostFrames(HOST_KEY, 0, new Date());
    expect(again).toMatchObject({
      kind: 'withdrawal',
      item: { withdrawn: true, reason: 'redelivery_refused' },
    });
    await expect(
      awaitDesktopHostAnswer(
        queued.requestId,
        queued.deadlineAt,
        new AbortController().signal,
      ),
    ).resolves.toEqual({ kind: 'withdrawn', reason: 'redelivery_refused' });
  });

  it('withdraws a request past its deadline, and the caller times out', async () => {
    const start = Date.now();
    const queued = await enqueue(new Date(start));
    let now = start;
    await expect(
      awaitDesktopHostAnswer(
        queued.requestId,
        queued.deadlineAt,
        new AbortController().signal,
        (ms) => {
          now += ms * 1_000;
          return Promise.resolve();
        },
        () => now,
      ),
    ).resolves.toEqual({ kind: 'timeout' });
    expect(db.requests[0]).toMatchObject({
      status: 'WITHDRAWN',
      withdrawnReason: 'deadline',
    });
    // A late answer can't apply.
    await expect(
      respondToDesktopHostRequest(HOST_KEY, {
        requestId: queued.requestId,
        status: 200,
        headers: {},
        bodyBase64: '',
      }),
    ).resolves.toMatchObject({ outcome: 'already_settled' });
    // A stream reaching a still-pending request past its deadline withdraws it.
    await enqueue(new Date(start - 400_000));
    const frames = await desktopHostFrames(HOST_KEY, 0, new Date());
    expect(frames).toEqual([
      expect.objectContaining({
        kind: 'withdrawal',
        item: expect.objectContaining({ reason: 'deadline' }),
      }),
    ]);
  });

  describe('the request stream', () => {
    it('wakes an idle stream as soon as a request is recorded, and claims it right before it is sent', async () => {
      const abort = new AbortController();
      const stream = desktopHostStream(HOST_KEY, 0, abort.signal);
      try {
        const next = stream.next();
        // Nothing open: the stream waits instead of ending.
        await expect(within(next, 50)).resolves.toBe('idle');
        const queued = await enqueue();
        // Woken by the NOTIFY, well before its 5 second poll.
        const result = await within(next);
        if (result === 'idle' || result.done === true)
          throw new Error('no item');
        // Not claimed until the pump is about to send it.
        expect(db.requests[0].status).toBe('PENDING');
        await result.value.ready?.();
        expect(db.requests[0].status).toBe('DELIVERED');
        expect(result.value.item).toMatchObject({
          requestId: queued.requestId,
          chat: CHAT,
        });
      } finally {
        abort.abort();
        await stream.return('closed');
      }
    });

    it('sends a request withdrawn while it waited for room as its withdrawal, and stays open', async () => {
      const abort = new AbortController();
      const first = await enqueue();
      const second = await enqueue();
      const stream = desktopHostStream(HOST_KEY, 0, abort.signal);
      try {
        const head = await within(stream.next());
        if (head === 'idle' || head.done === true) throw new Error('no item');
        // Its caller leaves while the pump waits for room in the window.
        await withdrawDesktopHostRequest(first.requestId, 'caller_gone');
        await head.value.ready?.();
        expect(head.value.item).toEqual({
          requestId: first.requestId,
          withdrawn: true,
          reason: 'caller_gone',
        });
        // Never delivered: the row stays withdrawn.
        expect(db.requests[0]).toMatchObject({
          status: 'WITHDRAWN',
          deliveredAt: null,
        });
        const next = await within(stream.next());
        if (next === 'idle' || next.done === true) throw new Error('no item');
        await next.value.ready?.();
        expect(next.value.item).toMatchObject({ requestId: second.requestId });
      } finally {
        abort.abort();
        await stream.return('closed');
      }
    });

    it('tells the desktop when the caller of a delivered request goes, live and after a reopen', async () => {
      const abort = new AbortController();
      const queued = await enqueue();
      const stream = desktopHostStream(HOST_KEY, 0, abort.signal);
      try {
        const sent = await within(stream.next());
        if (sent === 'idle' || sent.done === true) throw new Error('no item');
        await sent.value.ready?.();
        expect(db.requests[0].status).toBe('DELIVERED');
        const next = stream.next();
        await expect(within(next, 50)).resolves.toBe('idle');
        // The cloud caller gives up while the desktop is still on it.
        await withdrawDesktopHostRequest(queued.requestId, 'caller_gone');
        await expect(within(next)).resolves.toMatchObject({
          done: false,
          value: {
            item: {
              requestId: queued.requestId,
              withdrawn: true,
              reason: 'caller_gone',
            },
          },
        });
      } finally {
        abort.abort();
        await stream.return('closed');
      }
      // A stream opened afterwards learns it too, as the same withdrawal.
      await expect(desktopHostFrames(HOST_KEY, 0, new Date())).resolves.toEqual(
        [
          expect.objectContaining({
            kind: 'withdrawal',
            item: expect.objectContaining({ reason: 'caller_gone' }),
          }),
        ],
      );
    });

    it('reads open requests and withdrawals from one snapshot', async () => {
      await enqueue();
      await desktopHostFrames(HOST_KEY, 0, new Date());
      // Under the desktop's lock, a sequence seen in either page means every
      // lower one is seen in both, only within one snapshot.
      expect(db.readIsolation).toEqual(['RepeatableRead']);
    });

    it('leaves a row past a full page for the next one, so its withdrawal is never lost', async () => {
      /** Delivers the request just recorded, as an open stream would. */
      const deliver = async (): Promise<void> => {
        const row = db.requests.at(-1);
        const [frame] = await desktopHostFrames(
          HOST_KEY,
          (row?.id ?? 1) - 1,
          new Date(),
        );
        if (frame.kind !== 'request') throw new Error('expected a request');
        await frame.claim();
      };
      // 32 delivered requests whose callers left: a full page of withdrawals.
      for (let i = 0; i < 32; i += 1) {
        const queued = await enqueue();
        await deliver();
        await withdrawDesktopHostRequest(queued.requestId, 'caller_gone');
      }
      // Then one a dropped stream delivered, after all of them.
      const stale = await enqueue();
      await deliver();

      // A stream reopened from the start gets the 32 withdrawals first...
      const first = await desktopHostFrames(HOST_KEY, 0, new Date());
      expect(first).toHaveLength(32);
      expect(first.every((frame) => frame.kind === 'withdrawal')).toBe(true);
      // ...and the stale request stays as it was until its page.
      expect(db.requests.at(-1)?.status).toBe('DELIVERED');
      const next = await desktopHostFrames(
        HOST_KEY,
        first.at(-1)?.sequence ?? 0,
        new Date(),
      );
      expect(next).toEqual([
        expect.objectContaining({
          kind: 'withdrawal',
          item: {
            requestId: stale.requestId,
            withdrawn: true,
            reason: 'redelivery_refused',
          },
        }),
      ]);
    });

    it('refuses a request another stream of the desktop delivered first, as on a reopen', async () => {
      const queued = await enqueue();
      // Two push streams of one connection overlap; both read the request.
      const [first] = await desktopHostFrames(HOST_KEY, 0, new Date());
      const [second] = await desktopHostFrames(HOST_KEY, 0, new Date());
      if (first.kind !== 'request' || second.kind !== 'request')
        throw new Error('expected requests');
      await expect(first.claim()).resolves.toBe(true);
      await expect(second.claim()).resolves.toBe(false);
      // Not past its deadline: never labelled one.
      await expect(second.lost()).resolves.toEqual({
        requestId: queued.requestId,
        withdrawn: true,
        reason: 'redelivery_refused',
      });
      // Withdrawn at a new place, so every stream tells the desktop, and the
      // caller hears it was lost rather than timing out.
      expect(db.requests[0]).toMatchObject({
        status: 'WITHDRAWN',
        withdrawnReason: 'redelivery_refused',
        withdrawalSequence: expect.any(Number),
      });
      await expect(
        awaitDesktopHostAnswer(
          queued.requestId,
          queued.deadlineAt,
          new AbortController().signal,
        ),
      ).resolves.toEqual({ kind: 'withdrawn', reason: 'redelivery_refused' });
    });

    it('withdraws a lost claim for its deadline only once the deadline passed', async () => {
      const queued = await enqueue(new Date(Date.now() - 400_000));
      const [frame] = await desktopHostFrames(HOST_KEY, -1, new Date(0));
      if (frame.kind !== 'request') throw new Error('expected a request');
      await expect(frame.claim()).resolves.toBe(false);
      await expect(frame.lost()).resolves.toMatchObject({
        requestId: queued.requestId,
        reason: 'deadline',
      });
      expect(db.requests[0]).toMatchObject({
        status: 'WITHDRAWN',
        withdrawnReason: 'deadline',
        withdrawalSequence: null,
      });
    });

    it('replays only withdrawals still within their deadline, so a long history never delays a live request', async () => {
      // More than a page of past withdrawals, all past their deadlines.
      for (let i = 0; i < 40; i += 1) {
        const queued = await enqueue();
        const row = db.requests.at(-1);
        const [frame] = await desktopHostFrames(
          HOST_KEY,
          (row?.id ?? 1) - 1,
          new Date(),
        );
        if (frame.kind !== 'request') throw new Error('expected a request');
        await frame.claim();
        await withdrawDesktopHostRequest(queued.requestId, 'caller_gone');
      }
      for (const row of db.requests) row.deadlineAt = new Date(Date.now() - 1);
      const live = await enqueue();
      // A new subscription starts from the beginning.
      const page = await desktopHostFrames(HOST_KEY, 0, new Date());
      expect(page).toEqual([
        expect.objectContaining({
          kind: 'request',
          item: expect.objectContaining({ requestId: live.requestId }),
        }),
      ]);
    });

    it('releases its watcher when the web core closes the stream early', async () => {
      await enqueue();
      const stream =
        WEB_CORE_MCP_HOST_OPERATIONS['core.integration.mcpHostRequests'].stream;
      if (stream === undefined) throw new Error('not a stream');
      const frames = stream.frames({
        session: {
          auth: { kind: 'desktop-key', userApiKeyId: HOST_KEY },
          user: { id: 1 },
        },
        params: {},
        from: { daemonEpoch: 'mcp-host-requests-v1', sequence: 0 },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof stream.frames>[0]);
      // As the pump's `for await` drives it.
      const iterator = frames[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({ done: false });
      expect(desktopHostWatcherCount(HOST_KEY)).toBe(1);
      // The pump leaves at a yield: abort, a lost delivery, or a retry.
      await iterator.return?.();
      expect(desktopHostWatcherCount(HOST_KEY)).toBe(0);
    });

    it('ends when reach-back is turned off', async () => {
      const stream = desktopHostStream(
        HOST_KEY,
        0,
        new AbortController().signal,
        () => Promise.resolve(false),
      );
      await expect(stream.next()).resolves.toEqual({
        done: true,
        value: 'disabled',
      });
    });
  });

  it('lists only the connection’s enabled tools from a desktop’s answer', async () => {
    db.enabledTools = ['allowed'];
    const answered = proxyMcpRequest(
      new Request('https://cloud.example/api/v1/mcp-proxy/route-1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      'route-1',
    );
    await recorded();
    const [frame] = await desktopHostFrames(HOST_KEY, 0, new Date());
    if (frame.kind !== 'request') throw new Error('expected a request');
    await frame.claim();
    await respondToDesktopHostRequest(HOST_KEY, {
      requestId: frame.item.requestId,
      status: 200,
      headers: { 'content-type': 'application/json' },
      bodyBase64: Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { tools: [{ name: 'allowed' }, { name: 'disabled' }] },
        }),
      ).toString('base64'),
    });
    const response = await answered;
    await expect(response.json()).resolves.toMatchObject({
      result: { tools: [{ name: 'allowed' }] },
    });
  });

  it('tells a desktop’s own server from the catalog, so the web never edits its tools', () => {
    const serverKey = desktopServerKey('key-ext', 'fs');
    expect(isDesktopCatalogEntryId(`app:${serverKey}/default`)).toBe(true);
    expect(isDesktopCatalogEntryId('app:custom-server/default')).toBe(false);
  });

  it('returns a desktop’s bodiless answer, and refuses an informational status', async () => {
    const answered = proxyMcpRequest(toolCall(), 'route-1');
    await recorded();
    const [frame] = await desktopHostFrames(HOST_KEY, 0, new Date());
    if (frame.kind !== 'request') throw new Error('expected a request');
    await frame.claim();
    const params = {
      requestId: frame.item.requestId,
      status: 204,
      headers: {},
      bodyBase64: '',
    };
    expect(
      McpHostRequestRespondParamsSchema.safeParse({ ...params, status: 101 })
        .success,
    ).toBe(false);
    await respondToDesktopHostRequest(HOST_KEY, params);
    const response = await answered;
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });
});
