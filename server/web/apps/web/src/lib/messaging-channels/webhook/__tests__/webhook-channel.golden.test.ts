import { createHash, createHmac } from 'node:crypto';
import type { InboundMessage } from '@/lib/messaging-channels/core/contract';
import type { ChannelRecordOutcome } from '@/lib/messaging-channels/core/ingress';
import { channelPostKey } from '@/lib/messaging-channels/core/ids';

type Fields = Record<string, unknown>;
const HOUR = 60 * 60_000;
const REMOTE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = {
  id: 7,
  externalId: '77777777-7777-4777-8777-777777777777',
  email: 'person@example.test',
  name: 'Person',
  role: 'USER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  organizationUsers: [],
  organizationTeamUsers: [],
};
const PAIRED = {
  externalId: REMOTE_ID,
  userId: USER.id,
  relayDeviceId: 'device-1',
  hostedPairedAt: new Date(0),
  hostedRemovalRequestedAt: null,
  hostedDeviceName: 'MacBook Pro',
  hostedHostPublicKey: 'key',
};
interface Request {
  url: string;
  headers: Record<string, string>;
  body: string;
}
interface World {
  clock: number;
  flag: boolean;
  user: Fields;
  computer: Fields;
  tokens: Fields[];
  messages: Fields[];
  posts: Fields[];
  dispatch: Fields | null;
  recorded: InboundMessage[];
  receives: 'normally' | 'nothing' | 'but reports an error';
  requests: Request[];
}
const newWorld = (): World => ({
  clock: Date.parse('2026-12-04T12:00:00.000Z'),
  flag: true,
  user: USER,
  computer: PAIRED,
  tokens: [],
  messages: [],
  posts: [],
  dispatch: null,
  recorded: [],
  receives: 'normally',
  requests: [],
});
let mockWorld = newWorld();
let lastId = 0;
const now = (): Date => new Date(mockWorld.clock);

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !(value instanceof Date);
const same = (a: unknown, b: unknown): boolean =>
  a instanceof Date && b instanceof Date ? +a === +b : a === b;
const matches = (row: Fields, where: Fields): boolean =>
  Object.entries(where).every(([field, want]) => {
    if (want === undefined) return true;
    if (Array.isArray(want)) return want.some((each) => matches(row, each));
    if (!isFields(want)) return same(row[field], want);
    if (field.includes('_')) return matches(row, want);
    const value = Number(row[field]);
    return (
      row[field] !== null &&
      (want.gt === undefined || value > Number(want.gt)) &&
      (want.gte === undefined || value >= Number(want.gte)) &&
      (want.lte === undefined || value <= Number(want.lte))
    );
  });

interface Query {
  where: Fields;
  data: Fields;
}
const table = (
  name: 'tokens' | 'messages' | 'posts',
  defaults: Fields,
  key: string[],
  view: (row: Fields) => Fields,
) => {
  const find = ({ where }: Pick<Query, 'where'>): Fields[] =>
    mockWorld[name].filter((row) => matches(row, where));
  const add = (data: Fields): Fields => {
    lastId += 1;
    const id = name === 'tokens' ? lastId : BigInt(lastId);
    const row = { ...defaults, createdAt: now(), ...data, id };
    mockWorld[name].push(row);
    return row;
  };
  return {
    findUnique: async (query: Query) => find(query).map(view)[0] ?? null,
    count: async (query: Query) => find(query).length,
    create: async ({ data }: Query) => view(add(data)),
    createMany: async ({ data }: { data: Fields[] }) => {
      for (const row of data)
        if (
          !mockWorld[name].some((each) =>
            key.every((field) => same(each[field], row[field])),
          )
        )
          add(row);
    },
    update: async ({ where, data }: Query) =>
      Object.assign(find({ where })[0] ?? {}, data),
    updateMany: async ({ where, data }: Query) => {
      const found = find({ where });
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
    },
    deleteMany: async (query: Query) => {
      const found = find(query);
      mockWorld[name] = mockWorld[name].filter((row) => !found.includes(row));
    },
  };
};
const tokenView = (row: Fields): Fields => ({
  ...row,
  user: mockWorld.user,
  agentRemoteIdentity: mockWorld.computer,
});
const messageView = (row: Fields): Fields => ({
  ...row,
  token: mockWorld.tokens.find(({ id }) => id === row.tokenId),
  posts: mockWorld.posts.filter(({ messageId }) => messageId === row.id),
});
const mockPrisma = {
  channelWebhookToken: table(
    'tokens',
    { purpose: 'message', lastUsedAt: null, revokedAt: null },
    ['externalId'],
    tokenView,
  ),
  channelWebhookMessage: table(
    'messages',
    { callbackUrlEnc: null, callbackUrlKeyVersion: null },
    ['tokenId', 'eventKey'],
    messageView,
  ),
  channelWebhookPost: table(
    'posts',
    {
      callbackStatus: 'none',
      callbackAttempts: 0,
      callbackNextAt: null,
      callbackClaimedTill: null,
      callbackLastError: null,
    },
    ['messageId', 'postKey'],
    (row) => ({
      ...row,
      message: mockWorld.messages
        .filter(({ id }) => id === row.messageId)
        .map(messageView)[0],
    }),
  ),
  agentRemoteIdentity: {
    findFirst: async () => (mockWorld.computer === PAIRED ? { id: 1 } : null),
  },
  channelEvent: {
    findUnique: async ({
      where: { channel_realm_eventKey: key },
    }: {
      where: { channel_realm_eventKey: { eventKey: string } };
    }) =>
      mockWorld.recorded.some(({ eventKey }) => eventKey === key.eventKey)
        ? { id: BigInt(1), dispatchCompletedAt: null, abandonedAt: null }
        : null,
  },
  channelDispatch: { findUnique: async () => mockWorld.dispatch },
  $executeRaw: async () => 0,
  $queryRaw: async () => {
    const due = mockWorld.posts.filter((post) =>
      matches(post, {
        callbackStatus: 'pending',
        callbackNextAt: { lte: now() },
        OR: [
          { callbackClaimedTill: null },
          { callbackClaimedTill: { lte: now() } },
        ],
      }),
    );
    return due.map((post) => {
      post.callbackAttempts = Number(post.callbackAttempts) + 1;
      post.callbackClaimedTill = new Date(mockWorld.clock + 60_000);
      return {
        id: post.id,
        callback_attempts: post.callbackAttempts,
        callback_claimed_till: post.callbackClaimedTill,
      };
    });
  },
  $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
    run(mockPrisma),
};

jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockPrisma;
  },
}));
jest.mock('@/lib/external-agents/computers', () => ({
  listHostedComputers: async () => ({ computers: [] }),
}));
jest.mock('@/lib/mcp-server/remotes/direct/admission-user', () => ({
  loadHostedAdmissionUser: async () => null,
}));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({
  getHostedRemoteRuntime: () => ({}),
}));
jest.mock('@/lib/feature-flags/webhook-orchestrator-requests', () => ({
  isWebhookOrchestratorRequestsEnabledFor: async () => mockWorld.flag,
}));

import { runWebhookCallbackPass } from '../callbacks';
import { readWebhookMessageStatus, sendWebhookMessage } from '../messages';
import { createWebhookPostPort } from '../post-store';
import {
  createAccountWebhookToken,
  revokeAccountWebhookToken,
} from '../tokens';
import {
  parseChannelDispatchJob,
  parseChannelReplyJob,
} from '../../runtime/jobs';

async function receive(
  message: InboundMessage,
): Promise<ChannelRecordOutcome | 'error'> {
  const { recorded, receives } = mockWorld;
  if (receives === 'nothing') return 'error';
  if (recorded.some(({ eventKey }) => eventKey === message.eventKey))
    return 'duplicate';
  recorded.push(message);
  return receives === 'normally' ? 'published' : 'error';
}
const send = (
  bearer: string | null,
  body: Fields = { text: 'hello' },
  idempotencyKey: string | null = null,
) =>
  sendWebhookMessage(
    { bearer, idempotencyKey, body: undefined, readBody: async () => body },
    { receive, now },
  );
const read = (bearer: string | null, messageId: string) =>
  readWebhookMessageStatus({ bearer, messageId }, { now });

async function newToken() {
  const input = { name: 'iPhone Shortcuts', remoteId: REMOTE_ID };
  const created = await createAccountWebhookToken(USER.id, input);
  if (!created.ok) throw new Error(created.reason);
  return { secret: created.secret, tokenId: created.token.tokenId };
}
const CALLBACK = 'https://hooks.example.com/in';

async function newMessage(callbackUrl = CALLBACK) {
  const { secret, tokenId } = await newToken();
  const sent = await send(secret, { text: 'hello', callbackUrl });
  expect(sent.status).toBe(202);
  const messageId = String(sent.body.messageId);
  const token = mockWorld.tokens.at(-1);
  const eventKey = mockWorld.recorded.at(-1)?.eventKey ?? '';
  const port = createWebhookPostPort(
    { id: Number(token?.id), externalId: tokenId },
    now,
  );
  const post = async (text: string, key = 'card'): Promise<string> => {
    const kept = ['final', 'result', 'approval'] as const;
    const kind = kept.find((each) => each === key);
    const event = { channel: 'webhook', realm: tokenId, eventKey } as const;
    const put = await port.put({
      messageId,
      key: kind === undefined ? key : channelPostKey(event, kind),
      text,
    });
    if (!put.ok) throw new Error(put.error);
    return put.ref;
  };
  const edit = (ref: string, text: string) => port.edit(messageId, ref, text);
  const status = (bearer = secret) => read(bearer, messageId);
  return { secret, tokenId, messageId, post, edit, status };
}

const deliver = (
  answer: () => number | Response | Promise<number> = () => 204,
  address = '93.184.216.34',
) =>
  runWebhookCallbackPass({
    now,
    network: {
      lookup: async () => [{ address, family: 4 }],
      request: async (url, _addresses, _signal, init) => {
        mockWorld.requests.push({
          url: url.toString(),
          headers: init?.headers ?? {},
          body: String(init?.body),
        });
        const result = await answer();
        return typeof result === 'number'
          ? new Response(null, { status: result })
          : result;
      },
    },
  });

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 9).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
});
beforeEach(() => {
  mockWorld = newWorld();
});

const stored = (): string =>
  JSON.stringify(
    [mockWorld.tokens, mockWorld.messages, mockWorld.posts],
    (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
  );

it('answers a message by polling and a signed callback, keeping its secrets sealed', async () => {
  const { secret, messageId, post, status } = await newMessage(`${CALLBACK}#x`);
  expect(secret).toMatch(/^cwh_[A-Za-z0-9_-]{43}$/);
  expect(mockWorld.tokens[0]).toMatchObject({
    tokenHash: createHash('sha256').update(secret).digest('hex'),
    lastUsedAt: now(),
  });
  mockWorld.dispatch = { finalKind: 'reply', finalPostedAt: now() };
  const text = 'Three PRs are open.';
  expect(await post(text, 'final')).toBe(await post(text, 'final'));
  expect(stored()).not.toContain(secret.slice(4));
  expect(stored()).not.toMatch(/Three PRs|hooks\.example/);

  const answer = { messageId, status: 'replied', reply: text };
  expect(await status()).toMatchObject({ status: 200, body: answer });
  expect((await status((await newToken()).secret)).status).toBe(404);

  expect(await deliver()).toEqual(['delivered']);
  expect(mockWorld.requests).toHaveLength(1);
  const [{ url, headers, body }] = mockWorld.requests;
  expect(url).toBe(CALLBACK);
  expect(JSON.parse(body)).toMatchObject({
    type: 'message.post',
    messageId,
    kind: 'reply',
    text,
  });
  const key = createHmac('sha256', secret)
    .update('webhook-callback-v1')
    .digest();
  const signed = `${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`;
  expect(headers['webhook-signature']).toBe(
    `v1,${createHmac('sha256', key).update(signed).digest('base64')}`,
  );
  expect(JSON.stringify(headers)).not.toContain(secret);
  expect(await deliver()).toEqual([]);
});

const change = (world: Partial<World>) => () => {
  Object.assign(mockWorld, world);
};
const revoke = async (tokenId: string): Promise<void> => {
  expect(await revokeAccountWebhookToken(USER.id, tokenId, now())).toBe(true);
};
const removed = { ...PAIRED, hostedPairedAt: null };
const disabled = { ...USER, status: 'DISABLED' };

describe('sending', () => {
  it.each<
    [string, number, string, (tokenId: string) => unknown, (string | null)?]
  >([
    ['no token', 401, 'invalid_token', () => null, null],
    [
      'an unknown token',
      401,
      'invalid_token',
      () => null,
      `cwh_${'B'.repeat(43)}`,
    ],
    ['an API key', 401, 'invalid_token', () => null, `csk_${'B'.repeat(43)}`],
    ['a revoked token', 401, 'invalid_token', revoke],
    [
      'a workflow token',
      401,
      'invalid_token',
      () => Object.assign(mockWorld.tokens[0] ?? {}, { purpose: 'workflow' }),
    ],
    [
      'an account without the feature',
      403,
      'not_available',
      change({ flag: false }),
    ],
    [
      'an inactive account',
      403,
      'account_inactive',
      change({ user: disabled }),
    ],
    [
      'a computer no longer paired',
      409,
      'computer_unavailable',
      change({ computer: removed }),
    ],
  ])(
    'refuses %s before reading the message',
    async (_case, status, code, before, bearer = 'its own') => {
      const { secret, tokenId } = await newToken();
      await before(tokenId);
      const used = bearer === 'its own' ? secret : bearer;
      const readBody = jest.fn();
      const refused = await sendWebhookMessage(
        { bearer: used, idempotencyKey: null, body: undefined, readBody },
        { receive, now },
      );
      expect(refused).toMatchObject({ status, body: { error: { code } } });
      expect(readBody).not.toHaveBeenCalled();
      expect([mockWorld.recorded, mockWorld.messages]).toEqual([[], []]);
      if (status === 401)
        expect((await read(used, REMOTE_ID)).status).toBe(401);
    },
  );

  it.each([
    'http://hooks.example.com/x',
    'https://localhost/x',
    'https://app.localhost/x',
    'https://127.0.0.1/x',
    'https://10.0.0.5/x',
    'https://192.168.1.20/x',
    'https://169.254.169.254/latest',
    'https://[::1]/x',
    'https://[fd00::1]/x',
    'https://printer.local/x',
    'https://service.internal/x',
    'https://intranet/x',
    'https://user:pw@hooks.example.com/x',
  ])('refuses the callback URL %s', async (callbackUrl) => {
    const { secret } = await newToken();
    expect(await send(secret, { text: 'hello', callbackUrl })).toMatchObject({
      status: 400,
      body: { error: { code: 'callback_url_not_allowed' } },
    });
    expect([mockWorld.recorded, mockWorld.messages]).toEqual([[], []]);
  });

  it('starts one turn for one idempotency key, for days after its answer expired', async () => {
    const { secret } = await newToken();
    const again = () =>
      send(secret, { text: 'My PRs', conversationId: 'daily' }, 'run-42');
    const first = await again();
    expect(first.status).toBe(202);
    expect(await again()).toEqual({ status: 200, body: first.body });
    mockWorld.clock += 48 * HOUR;
    expect(await again()).toEqual({ status: 200, body: first.body });
    expect(mockWorld.recorded).toMatchObject([
      {
        kind: 'direct_message',
        address: {
          channel: 'webhook',
          conversationId: 'daily',
          threadId: 'daily',
        },
      },
    ]);
    expect(stored()).not.toContain('run-42');
    expect(await read(secret, String(first.body.messageId))).toMatchObject({
      status: 410,
      body: { error: { code: 'expired' } },
    });
  });

  it.each([
    ['nothing', 0, 202],
    ['but reports an error', 1, 200],
  ] as const)(
    'can be tried again when the core records %s',
    async (receives, kept, status) => {
      const { secret } = await newToken();
      mockWorld.receives = receives;
      const again = () => send(secret, undefined, 'run-1');
      expect((await again()).status).toBe(503);
      expect(mockWorld.messages).toHaveLength(kept);
      mockWorld.receives = 'normally';
      expect((await again()).status).toBe(status);
      expect(mockWorld.recorded).toHaveLength(1);
    },
  );

  it('allows a token 20 messages and 60 status reads a minute, whoever else polls', async () => {
    const { secret, status } = await newMessage();
    for (let i = 1; i < 20; i += 1)
      expect((await send(secret)).status).toBe(202);
    expect(await send(secret)).toMatchObject({
      status: 429,
      headers: { 'retry-after': '60' },
    });
    expect(mockWorld.recorded).toHaveLength(20);
    for (let i = 0; i < 60; i += 1) expect((await status()).status).toBe(200);
    for (let i = 0; i < 10_001; i += 1)
      await status(`cwh_${String(i).padStart(43, 'A')}`);
    expect((await status()).status).toBe(429);
    mockWorld.clock += 60_000;
    expect((await status()).status).toBe(200);
    expect((await send(secret)).status).toBe(202);
  });
});

describe('tokens', () => {
  it('belong to one person', async () => {
    const { tokenId } = await newToken();
    expect(await revokeAccountWebhookToken(USER.id + 1, tokenId)).toBe(false);
    expect(mockWorld.tokens[0]?.revokedAt).toBeNull();
  });

  it('need a paired computer', async () => {
    const reason = 'computer_not_paired';
    const create = (remoteId: string) =>
      createAccountWebhookToken(USER.id, { name: 'x', remoteId });
    expect(await create('not-a-uuid')).toEqual({ ok: false, reason });
    mockWorld.computer = removed;
    expect(await create(REMOTE_ID)).toEqual({ ok: false, reason });
  });
});

describe('the status of a message', () => {
  const at = new Date(0);
  const posted = {
    finalKind: 'reply',
    finalPostedAt: at,
    resultExpectedAt: null,
  };
  const started = { ...posted, resultExpectedAt: at };
  const open = { finalKind: null, finalPostedAt: null, resultExpectedAt: null };
  const waits = { resultPostedAt: null, replyCompletedAt: null };
  it.each<[string, boolean, Fields | null, string[]]>([
    ['queued', false, null, []],
    ['working', false, { ...open, ...waits }, ['card']],
    [
      'needs_approval',
      false,
      { ...open, ...waits },
      ['approval', 'card', 'approval'],
    ],
    ['working', false, { ...open, ...waits }, ['approval', 'card']],
    ['working', true, { ...started, ...waits }, ['final']],
    [
      'replied',
      false,
      { ...started, ...waits, resultPostedAt: at },
      ['final', 'result'],
    ],
    [
      'replied',
      false,
      { ...started, ...waits, replyCompletedAt: at },
      ['final'],
    ],
    ['failed', false, { ...posted, ...waits, finalKind: 'notice' }, ['final']],
  ])(
    'is %s (result pending: %s) after %j, %j',
    async (state, resultPending, dispatch, posts) => {
      const { post, edit, status } = await newMessage();
      mockWorld.dispatch = dispatch;
      for (const key of posts) {
        mockWorld.clock += 1_000;
        await edit(await post(key, key), key);
      }
      expect((await status()).body).toMatchObject({
        status: state,
        resultPending,
        reply: posts.includes('final') && state !== 'failed' ? 'final' : null,
      });
    },
  );

  it('stays readable for a day after its last post, without posts it can’t decrypt', async () => {
    const { post, status } = await newMessage();
    mockWorld.clock += 20 * HOUR;
    await post('kept', 'a');
    await post('broken', 'b');
    Object.assign(mockWorld.posts[1] ?? {}, { textEnc: 'not-an-envelope' });
    mockWorld.clock += 23 * HOUR;
    const { body } = await status();
    expect(body.posts).toEqual([expect.objectContaining({ text: 'kept' })]);
    mockWorld.clock += 2 * HOUR;
    expect((await status()).status).toBe(410);
  });
});

describe('a callback', () => {
  it.each<[string, number | Response, string, string | null]>([
    [
      'any success',
      new Response('x'.repeat(8_192), { status: 200 }),
      'delivered',
      null,
    ],
    ['a redirect, never followed', 302, 'failed', 'http_302'],
    ['a bad request', 400, 'failed', 'http_400'],
    ['a missing page', 404, 'failed', 'http_404'],
    ['a conflict', 409, 'retry', 'http_409'],
    ['a rate limit', 429, 'retry', 'http_429'],
    ['a server error', 500, 'retry', 'http_500'],
  ])('after %s (%s) is %s', async (_case, answer, outcome, error) => {
    const { post } = await newMessage();
    await post('x');
    expect(await deliver(() => answer)).toEqual([outcome]);
    expect(mockWorld.requests).toHaveLength(1);
    expect(mockWorld.posts[0]).toMatchObject({
      callbackStatus: outcome === 'retry' ? 'pending' : outcome,
      callbackLastError: error,
    });
  });

  it('never reaches a name that resolves to a private address, and gives up after six tries', async () => {
    const { post } = await newMessage();
    await post('x');
    const outcomes: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      outcomes.push(...(await deliver(undefined, '10.1.2.3')));
      mockWorld.clock += 4 * HOUR;
    }
    expect(outcomes).toEqual([...Array(5).fill('retry'), 'failed']);
    expect(mockWorld.requests).toEqual([]);
    expect(mockWorld.posts[0]).toMatchObject({
      callbackStatus: 'failed',
      callbackLastError: 'address_not_public',
    });
  });

  it.each<[string, (tokenId: string) => unknown]>([
    ['token_revoked', revoke],
    ['not_enabled', change({ flag: false })],
    ['account_inactive', change({ user: disabled })],
  ])('is never sent after %s', async (callbackLastError, before) => {
    const { tokenId, post } = await newMessage();
    await post('x');
    await before(tokenId);
    expect(await deliver()).toEqual(['failed']);
    expect(mockWorld.requests).toEqual([]);
    expect(mockWorld.posts[0]).toMatchObject({ callbackLastError });
  });

  it('fails when its last try never finished', async () => {
    const { post } = await newMessage();
    await post('x');
    const lost = { callbackAttempts: 6, callbackClaimedTill: now() };
    Object.assign(mockWorld.posts[0] ?? {}, lost);
    expect(await deliver()).toEqual([]);
    expect(mockWorld.requests).toEqual([]);
    expect(mockWorld.posts[0]).toMatchObject({
      callbackStatus: 'failed',
      callbackLastError: 'lease_expired',
    });
  });

  it('is sent again for every edit, even one made while it was on its way', async () => {
    const { post, edit } = await newMessage();
    const ref = await post('Working on it');
    const editing = async (): Promise<number> => {
      await edit(ref, 'Almost');
      return 204;
    };
    expect(await deliver(editing)).toEqual(['superseded']);
    mockWorld.clock += 61_000;
    expect(await deliver()).toEqual(['delivered']);
    await edit(ref, 'Done');
    expect(await deliver()).toEqual(['delivered']);
    expect(mockWorld.requests.map(({ body }) => JSON.parse(body).text)).toEqual(
      ['Working on it', 'Almost', 'Done'],
    );
    expect(
      new Set(mockWorld.requests.map(({ headers }) => headers['webhook-id']))
        .size,
    ).toBe(3);
  });
});

it('shares the job format of every other channel', () => {
  const body = JSON.stringify({
    schemaVersion: 1,
    channel: 'webhook',
    realm: REMOTE_ID,
    eventKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  });
  expect(parseChannelDispatchJob(body)).toMatchObject({ channel: 'webhook' });
  expect(parseChannelReplyJob(body)).toMatchObject({ channel: 'webhook' });
});
