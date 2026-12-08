/**
 * Golden: the personal webhook channel (CAN-9006).
 *
 * Carries the webhook's public boundary over an in-memory database: tokens
 * created in settings, the send endpoint, the status endpoint, the post port
 * the channel core writes answers through, and the callback runner.
 *
 * Pins: a token is stored only as its SHA-256 hash and works only as the
 * bearer it was minted as; an unknown or revoked token, a token whose flag is
 * off and one whose computer is no longer paired are refused before anything
 * is recorded; a callback URL that isn't HTTPS to a public address is refused
 * before anything is recorded, and one that resolves inward at delivery is
 * never contacted; a retried request with the same idempotency key records one
 * message, so it starts one turn, and answers the same message ID; a token is
 * held to its rate limit; a token reads only its own messages; the answer the
 * core posts is returned once as the reply and is delivered to the callback
 * signed with a key the token's holder derives; a failed delivery is
 * retried with backoff and given up after its last attempt; and a workflow
 * token (a workflow webhook's) is refused at these message endpoints.
 *
 * What it does not prove: the Prisma SQL (the claim query runs against a
 * fake), the channel core's dispatch and reply (the channel core golden pins
 * those), or a real network.
 */

import { createHash, createHmac } from 'node:crypto';
import type { InboundMessage } from '@/lib/messaging-channels/core/contract';
import type { ChannelRecordOutcome } from '@/lib/messaging-channels/core/ingress';
import { channelPostKey } from '@/lib/messaging-channels/core/ids';

// ---------------------------------------------------------------------------
// The in-memory database
// ---------------------------------------------------------------------------

interface TokenRow {
  id: number;
  externalId: string;
  userId: number;
  agentRemoteIdentityId: number;
  name: string;
  tokenHash: string;
  callbackKeyEnc: string;
  callbackKeyVersion: string;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  /** Absent for the tokens settings creates: the column defaults to `message`. */
  purpose?: string;
}

interface MessageRow {
  id: bigint;
  externalId: string;
  tokenId: number;
  eventKey: string;
  conversationId: string;
  callbackUrlEnc: string | null;
  callbackUrlKeyVersion: string | null;
  createdAt: Date;
}

interface PostRow {
  id: bigint;
  messageId: bigint;
  postKey: string;
  kind: string;
  textEnc: string;
  keyVersion: string;
  callbackStatus: string;
  callbackAttempts: number;
  callbackNextAt: Date | null;
  callbackClaimedTill: Date | null;
  callbackLastError: string | null;
  createdAt: Date;
}

const db = {
  tokens: [] as TokenRow[],
  messages: [] as MessageRow[],
  posts: [] as PostRow[],
  finalKinds: new Map<string, string>(),
  /**
   * Keys whose turn started a task; true once its result posted, and
   * 'completed' when the core finished the dispatch without one.
   */
  results: new Map<string, boolean | 'completed'>(),
  identityPaired: true,
};

let clock = Date.parse('2026-12-04T12:00:00.000Z');
const now = (): Date => new Date(clock);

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

function identity(): Record<string, unknown> {
  return {
    externalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    userId: USER.id,
    relayDeviceId: 'device-1',
    hostedPairedAt: db.identityPaired ? new Date(0) : null,
    hostedRemovalRequestedAt: null,
    hostedDeviceName: 'MacBook Pro',
    hostedHostPublicKey: 'key',
    relayDevice: 'device-1',
  };
}

function tokenView(row: TokenRow | undefined): Record<string, unknown> | null {
  if (row === undefined) return null;
  return { ...row, user: USER, agentRemoteIdentity: identity() };
}

function messageView(
  row: MessageRow | undefined,
): Record<string, unknown> | null {
  if (row === undefined) return null;
  const token = db.tokens.find((each) => each.id === row.tokenId);
  return {
    ...row,
    token,
    posts: db.posts
      .filter((post) => post.messageId === row.id)
      .sort((a, b) => Number(a.id - b.id)),
  };
}

let nextId = 1;

const fakePrisma = {
  channelWebhookToken: {
    findUnique: async ({ where }: { where: Record<string, string> }) =>
      tokenView(
        db.tokens.find(
          (row) =>
            (where.tokenHash !== undefined
              ? row.tokenHash === where.tokenHash
              : row.externalId === where.externalId) &&
            (where.purpose === undefined ||
              (row.purpose ?? 'message') === where.purpose),
        ),
      ),
    findMany: async () => [],
    count: async ({ where }: { where: { userId: number } }) =>
      db.tokens.filter(
        (row) => row.userId === where.userId && row.revokedAt === null,
      ).length,
    create: async ({
      data,
    }: {
      data: Omit<TokenRow, 'id' | 'createdAt' | 'lastUsedAt' | 'revokedAt'>;
    }) => {
      const row: TokenRow = {
        ...data,
        id: nextId++,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: now(),
      };
      db.tokens.push(row);
      return {
        ...row,
        agentRemoteIdentity: {
          externalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          hostedDeviceName: 'MacBook Pro',
          relayDeviceId: 'device-1',
        },
      };
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: Partial<TokenRow>;
      data: Partial<TokenRow>;
    }) => {
      let count = 0;
      for (const row of db.tokens) {
        if (where.id !== undefined && row.id !== where.id) continue;
        if (
          where.externalId !== undefined &&
          row.externalId !== where.externalId
        )
          continue;
        if (where.userId !== undefined && row.userId !== where.userId) continue;
        if (where.revokedAt === null && row.revokedAt !== null) continue;
        Object.assign(row, data);
        count += 1;
      }
      return { count };
    },
  },
  agentRemoteIdentity: {
    findFirst: async () => (db.identityPaired ? { id: 1 } : null),
  },
  channelWebhookMessage: {
    findUnique: async ({ where }: { where: Record<string, unknown> }) => {
      const compound = where.tokenId_eventKey as
        | { tokenId: number; eventKey: string }
        | undefined;
      return messageView(
        db.messages.find((row) =>
          compound === undefined
            ? row.externalId === where.externalId
            : row.tokenId === compound.tokenId &&
              row.eventKey === compound.eventKey,
        ),
      );
    },
    deleteMany: async ({
      where,
    }: {
      where: { tokenId: number; eventKey: string };
    }) => {
      const before = db.messages.length;
      db.messages = db.messages.filter(
        (row) =>
          !(row.tokenId === where.tokenId && row.eventKey === where.eventKey),
      );
      return { count: before - db.messages.length };
    },
    count: async ({
      where,
    }: {
      where: { tokenId: number; createdAt: { gt: Date } };
    }) =>
      db.messages.filter(
        (row) =>
          row.tokenId === where.tokenId && row.createdAt > where.createdAt.gt,
      ).length,
    createMany: async ({
      data,
    }: {
      data: (Omit<
        MessageRow,
        'id' | 'createdAt' | 'callbackUrlEnc' | 'callbackUrlKeyVersion'
      > &
        Partial<
          Pick<MessageRow, 'callbackUrlEnc' | 'callbackUrlKeyVersion'>
        >)[];
    }) => {
      let count = 0;
      for (const each of data) {
        if (
          db.messages.some(
            (row) =>
              row.tokenId === each.tokenId && row.eventKey === each.eventKey,
          )
        )
          continue;
        db.messages.push({
          callbackUrlEnc: null,
          callbackUrlKeyVersion: null,
          ...each,
          id: BigInt(nextId++),
          createdAt: now(),
        });
        count += 1;
      }
      return { count };
    },
  },
  // A recorded event exists once the in-memory record-once path took it.
  channelEvent: {
    findUnique: async ({
      where,
    }: {
      where: { channel_realm_eventKey: { realm: string; eventKey: string } };
    }) =>
      recorded.some(
        (each) =>
          each.address.realm === where.channel_realm_eventKey.realm &&
          each.eventKey === where.channel_realm_eventKey.eventKey,
      )
        ? { id: BigInt(1), dispatchCompletedAt: null, abandonedAt: null }
        : null,
  },
  channelDispatch: {
    findUnique: async ({
      where,
    }: {
      where: { channel_realm_eventKey: { realm: string; eventKey: string } };
    }) => {
      const kind = db.finalKinds.get(
        `${where.channel_realm_eventKey.realm}/${where.channel_realm_eventKey.eventKey}`,
      );
      const result = db.results.get(
        `${where.channel_realm_eventKey.realm}/${where.channel_realm_eventKey.eventKey}`,
      );
      return kind === undefined
        ? null
        : {
            // 'none': a dispatch running that hasn't posted its final.
            finalKind: kind === 'none' ? null : kind,
            finalPostedAt: kind === 'none' ? null : now(),
            resultExpectedAt: result === undefined ? null : now(),
            resultPostedAt: result === true ? now() : null,
            replyCompletedAt:
              result === true || result === 'completed' ? now() : null,
          };
    },
  },
  channelWebhookPost: {
    createMany: async ({
      data,
    }: {
      data: Partial<PostRow> & Pick<PostRow, 'messageId' | 'postKey'>[];
    }) => {
      for (const each of data as (Partial<PostRow> &
        Pick<PostRow, 'messageId' | 'postKey'>)[]) {
        if (
          db.posts.some(
            (row) =>
              row.messageId === each.messageId && row.postKey === each.postKey,
          )
        )
          continue;
        db.posts.push({
          kind: 'status',
          textEnc: '',
          keyVersion: '1',
          callbackStatus: 'none',
          callbackAttempts: 0,
          callbackNextAt: null,
          callbackClaimedTill: null,
          callbackLastError: null,
          ...each,
          id: BigInt(nextId++),
          createdAt: now(),
        });
      }
      return { count: data.length };
    },
    findUnique: async ({ where }: { where: Record<string, unknown> }) => {
      const compound = where.messageId_postKey as
        | { messageId: bigint; postKey: string }
        | undefined;
      const post = db.posts.find((row) =>
        compound === undefined
          ? row.id === where.id
          : row.messageId === compound.messageId &&
            row.postKey === compound.postKey,
      );
      if (post === undefined) return null;
      const message = db.messages.find((row) => row.id === post.messageId);
      return { ...post, message: messageView(message) };
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: bigint };
      data: Partial<PostRow>;
    }) => {
      const post = db.posts.find((row) => row.id === where.id);
      if (post === undefined) throw new Error('no post');
      Object.assign(post, data);
      return post;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id?: bigint;
        callbackStatus?: string;
        callbackAttempts?: number | { gte: number };
        callbackClaimedTill?: Date;
      };
      data: Partial<PostRow>;
    }) => {
      // By id, or the exhausted-row settle: pending, attempts spent, lease lapsed.
      const at = now();
      const matched = db.posts.filter((row) =>
        where.id !== undefined
          ? row.id === where.id &&
            (typeof where.callbackAttempts !== 'number' ||
              row.callbackAttempts === where.callbackAttempts) &&
            (where.callbackClaimedTill === undefined ||
              row.callbackClaimedTill?.getTime() ===
                where.callbackClaimedTill.getTime())
          : row.callbackStatus === where.callbackStatus &&
            typeof where.callbackAttempts === 'object' &&
            row.callbackAttempts >= where.callbackAttempts.gte &&
            (row.callbackClaimedTill === null || row.callbackClaimedTill <= at),
      );
      for (const post of matched) Object.assign(post, data);
      return { count: matched.length };
    },
  },
  // The callback claim: due, pending, unleased posts under the attempt cap.
  $queryRaw: async () => {
    const at = now();
    const claimed = db.posts.filter(
      (post) =>
        post.callbackStatus === 'pending' &&
        post.callbackNextAt !== null &&
        post.callbackNextAt <= at &&
        (post.callbackClaimedTill === null || post.callbackClaimedTill <= at) &&
        post.callbackAttempts < 6,
    );
    for (const post of claimed) {
      post.callbackAttempts += 1;
      post.callbackClaimedTill = new Date(at.getTime() + 60_000);
    }
    return claimed.map((post) => ({
      id: post.id,
      callback_attempts: post.callbackAttempts,
      callback_claimed_till: post.callbackClaimedTill,
    }));
  },
  $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
    run({ ...fakePrisma, $executeRaw: async () => 0 }),
};

jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return fakePrisma;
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
let flagOn = true;
jest.mock('@/lib/feature-flags/webhook-orchestrator-requests', () => ({
  isWebhookOrchestratorRequestsEnabledFor: async () => flagOn,
}));

// Loaded after the mocks.
import {
  checkWebhookCallbackUrl,
  runWebhookCallbackPass,
  WEBHOOK_CALLBACK_MAX_ATTEMPTS,
} from '../callbacks';
import { readWebhookMessageStatus, sendWebhookMessage } from '../messages';
import { createWebhookPostPort } from '../post-store';
import {
  createAccountWebhookToken,
  revokeAccountWebhookToken,
} from '../tokens';

// ---------------------------------------------------------------------------
// The core's record-once path, in memory
// ---------------------------------------------------------------------------

let recorded: InboundMessage[] = [];

let receiveFails = false;
/** Records the event, then reports failure: an insert that committed late. */
let receiveRecordsThenFails = false;

async function receive(
  message: InboundMessage,
): Promise<ChannelRecordOutcome | 'error'> {
  if (receiveFails) return 'error';
  if (receiveRecordsThenFails) {
    recorded.push(message);
    return 'error';
  }
  const key = `${message.address.realm}/${message.eventKey}`;
  if (recorded.some((each) => `${each.address.realm}/${each.eventKey}` === key))
    return 'duplicate';
  recorded.push(message);
  return 'published';
}

const sendDeps = { receive, now };

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 9).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
});

beforeEach(() => {
  db.tokens = [];
  db.messages = [];
  db.posts = [];
  db.finalKinds.clear();
  db.results.clear();
  db.identityPaired = true;
  recorded = [];
  receiveFails = false;
  receiveRecordsThenFails = false;
  flagOn = true;
  clock = Date.parse('2026-12-04T12:00:00.000Z');
});

async function newToken(name = 'iPhone Shortcuts'): Promise<{
  secret: string;
  tokenId: string;
}> {
  const created = await createAccountWebhookToken(USER.id, {
    name,
    remoteId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
  if (!created.ok) throw new Error(created.reason);
  return { secret: created.secret, tokenId: created.token.tokenId };
}

function nothingRecorded(): void {
  expect(recorded).toEqual([]);
  expect(db.messages).toEqual([]);
}

// ---------------------------------------------------------------------------

describe('tokens', () => {
  it('stores only the hash and authenticates only as its own bearer', async () => {
    const { secret } = await newToken();
    expect(secret).toMatch(/^cwh_[A-Za-z0-9_-]{43}$/);
    expect(db.tokens).toHaveLength(1);
    expect(db.tokens[0]?.tokenHash).toBe(
      createHash('sha256').update(secret).digest('hex'),
    );
    expect(JSON.stringify(db.tokens)).not.toContain(secret);
    expect(JSON.stringify(db.tokens)).not.toContain(secret.slice(4));

    const sent = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'hello' } },
      sendDeps,
    );
    expect(sent.status).toBe(202);
    expect(db.tokens[0]?.lastUsedAt).toEqual(now());
  });

  it('refuses an unknown or revoked token before anything is recorded', async () => {
    const { secret, tokenId } = await newToken();
    const unknown = await sendWebhookMessage(
      {
        bearer: `cwh_${'B'.repeat(43)}`,
        idempotencyKey: null,
        body: { text: 'hello' },
      },
      sendDeps,
    );
    expect(unknown.status).toBe(401);
    const apiKey = await sendWebhookMessage(
      {
        bearer: `csk_${'B'.repeat(43)}`,
        idempotencyKey: null,
        body: { text: 'x' },
      },
      sendDeps,
    );
    expect(apiKey.status).toBe(401);
    const none = await sendWebhookMessage(
      { bearer: null, idempotencyKey: null, body: { text: 'x' } },
      sendDeps,
    );
    expect(none.status).toBe(401);

    expect(await revokeAccountWebhookToken(USER.id, tokenId, now())).toBe(true);
    const revoked = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'hello' } },
      sendDeps,
    );
    expect(revoked.status).toBe(401);
    expect(revoked.body).toEqual({
      error: {
        code: 'invalid_token',
        message: 'The token is missing, unknown or revoked.',
      },
    });
    nothingRecorded();
  });

  it('refuses a workflow token at the message endpoints, recording nothing', async () => {
    const { secret } = await newToken();
    const row = db.tokens[0];
    if (row === undefined) throw new Error('no token');
    row.purpose = 'workflow';
    const sent = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'hello' } },
      sendDeps,
    );
    expect(sent.status).toBe(401);
    nothingRecorded();
    const status = await readWebhookMessageStatus({
      bearer: secret,
      messageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    expect(status.status).toBe(401);
  });

  it("refuses another person's revoke", async () => {
    const { tokenId } = await newToken();
    expect(await revokeAccountWebhookToken(USER.id + 1, tokenId)).toBe(false);
    expect(db.tokens[0]?.revokedAt).toBeNull();
  });

  it('refuses with the flag off or the computer unpaired, recording nothing', async () => {
    const { secret } = await newToken();
    flagOn = false;
    const off = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'hello' } },
      sendDeps,
    );
    expect(off.status).toBe(403);
    flagOn = true;
    db.identityPaired = false;
    const unpaired = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'hello' } },
      sendDeps,
    );
    expect(unpaired.status).toBe(409);
    nothingRecorded();
  });
});

describe('callback URLs', () => {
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
  ])('refuses %s before anything is recorded', async (callbackUrl) => {
    expect(checkWebhookCallbackUrl(callbackUrl).ok).toBe(false);
    const { secret } = await newToken();
    const answer = await sendWebhookMessage(
      {
        bearer: secret,
        idempotencyKey: null,
        body: { text: 'hello', callbackUrl },
      },
      sendDeps,
    );
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({
      error: { code: 'callback_url_not_allowed' },
    });
    nothingRecorded();
  });

  it('accepts HTTPS to a public name', () => {
    expect(checkWebhookCallbackUrl('https://hooks.example.com/in#x')).toEqual({
      ok: true,
      url: 'https://hooks.example.com/in',
    });
  });
});

describe('send', () => {
  it('records one message for one idempotency key, so one turn starts', async () => {
    const { secret } = await newToken();
    const request = {
      bearer: secret,
      idempotencyKey: 'shortcut-run-42',
      body: { text: 'Summarize my open PRs', conversationId: 'daily' },
    };
    const first = await sendWebhookMessage(request, sendDeps);
    const second = await sendWebhookMessage(request, sendDeps);
    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(recorded).toHaveLength(1);
    expect(db.messages).toHaveLength(1);
    const message = recorded[0];
    expect(message?.address).toMatchObject({
      channel: 'webhook',
      conversationId: 'daily',
      threadId: 'daily',
    });
    expect(message?.kind).toBe('direct_message');
    // The caller's key is never stored.
    expect(
      JSON.stringify(db.messages, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
    ).not.toContain('shortcut-run-42');
  });

  it('holds a token to 20 messages a minute', async () => {
    const { secret } = await newToken();
    for (let i = 0; i < 20; i += 1) {
      const sent = await sendWebhookMessage(
        { bearer: secret, idempotencyKey: null, body: { text: `m${i}` } },
        sendDeps,
      );
      expect(sent.status).toBe(202);
    }
    const limited = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'one more' } },
      sendDeps,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers).toEqual({ 'retry-after': '60' });
    expect(recorded).toHaveLength(20);
  });
});

describe('status and callbacks', () => {
  async function sendWithCallback(secret: string): Promise<string> {
    const sent = await sendWebhookMessage(
      {
        bearer: secret,
        idempotencyKey: null,
        body: { text: 'hello', callbackUrl: 'https://hooks.example.com/in' },
      },
      sendDeps,
    );
    expect(sent.status).toBe(202);
    return String(sent.body.messageId);
  }

  it('returns the answer to its own token only, and delivers it signed', async () => {
    const { secret } = await newToken();
    const other = await newToken('n8n');
    const messageId = await sendWithCallback(secret);
    const token = db.tokens[0];
    const message = recorded[0];
    if (token === undefined || message === undefined) throw new Error('setup');
    // The reply worker reserves the final slot as an answer, then posts.
    db.finalKinds.set(`${token.externalId}/${message.eventKey}`, 'reply');
    const port = createWebhookPostPort(token, now);
    const key = channelPostKey(
      {
        channel: 'webhook',
        realm: token.externalId,
        eventKey: message.eventKey,
      },
      'final',
    );
    const first = await port.put({
      messageId,
      key,
      text: 'Three PRs are open.',
    });
    const again = await port.put({
      messageId,
      key,
      text: 'Three PRs are open.',
    });
    expect(again).toEqual(first);
    expect(db.posts).toHaveLength(1);
    expect(db.posts[0]?.textEnc).not.toContain('Three PRs');

    const status = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      messageId,
      status: 'replied',
      reply: 'Three PRs are open.',
    });
    const foreign = await readWebhookMessageStatus(
      { bearer: other.secret, messageId },
      { now },
    );
    expect(foreign.status).toBe(404);

    const requests: {
      url: string;
      headers: Record<string, string>;
      body: string;
    }[] = [];
    const outcomes = await runWebhookCallbackPass({
      now,
      network: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async (url, _addresses, _signal, init) => {
          requests.push({
            url: url.toString(),
            headers: init?.headers ?? {},
            body: typeof init?.body === 'string' ? init.body : '',
          });
          return new Response(null, { status: 204 });
        },
      },
    });
    expect(outcomes).toEqual(['delivered']);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (request === undefined) throw new Error('no request');
    expect(request.url).toBe('https://hooks.example.com/in');
    expect(JSON.parse(request.body)).toMatchObject({
      type: 'message.post',
      messageId,
      kind: 'reply',
      text: 'Three PRs are open.',
    });
    // The receiver verifies with a key it derives from the token it holds.
    const keyHex = createHmac('sha256', secret)
      .update('webhook-callback-v1')
      .digest('hex');
    const expected = createHmac('sha256', Buffer.from(keyHex, 'hex'))
      .update(
        `${request.headers['webhook-id']}.${request.headers['webhook-timestamp']}.${request.body}`,
      )
      .digest('base64');
    expect(request.headers['webhook-signature']).toBe(`v1,${expected}`);
    expect(JSON.stringify(request.headers)).not.toContain(secret);
    expect(db.posts[0]?.callbackStatus).toBe('delivered');
  });

  it('never contacts a callback that resolves inward, and gives up after the last attempt', async () => {
    const { secret } = await newToken();
    const messageId = await sendWithCallback(secret);
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    await createWebhookPostPort(token, now).put({
      messageId,
      key: null,
      text: 'MacBook Pro is offline.',
    });
    let requests = 0;
    const network = {
      lookup: async () => [{ address: '10.1.2.3', family: 4 }],
      request: async () => {
        requests += 1;
        return new Response(null, { status: 204 });
      },
    };
    const results: string[] = [];
    for (
      let attempt = 0;
      attempt < WEBHOOK_CALLBACK_MAX_ATTEMPTS;
      attempt += 1
    ) {
      results.push(...(await runWebhookCallbackPass({ now, network })));
      // Past the longest backoff step.
      clock += 4 * 60 * 60_000;
    }
    expect(requests).toBe(0);
    expect(results).toEqual([
      'retry',
      'retry',
      'retry',
      'retry',
      'retry',
      'failed',
    ]);
    expect(db.posts[0]).toMatchObject({
      callbackStatus: 'failed',
      callbackAttempts: WEBHOOK_CALLBACK_MAX_ATTEMPTS,
      callbackLastError: 'address_not_public',
    });
    expect(await runWebhookCallbackPass({ now, network })).toEqual([]);
  });

  it('stops a revoked token’s callbacks', async () => {
    const { secret, tokenId } = await newToken();
    const messageId = await sendWithCallback(secret);
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    await createWebhookPostPort(token, now).put({
      messageId,
      key: null,
      text: 'x',
    });
    await revokeAccountWebhookToken(USER.id, tokenId, now());
    let requests = 0;
    const outcomes = await runWebhookCallbackPass({
      now,
      network: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async () => {
          requests += 1;
          return new Response(null, { status: 204 });
        },
      },
    });
    expect(outcomes).toEqual(['failed']);
    expect(requests).toBe(0);
    const status = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(status.status).toBe(401);
  });
});

describe('review fixes', () => {
  function network(answer: () => Response): {
    calls: () => number;
    deps: {
      lookup: () => Promise<{ address: string; family: number }[]>;
      request: () => Promise<Response>;
    };
  } {
    let count = 0;
    return {
      calls: () => count,
      deps: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async () => {
          count += 1;
          return answer();
        },
      },
    };
  }

  async function postWithCallback(): Promise<string> {
    const { secret } = await newToken();
    const sent = await sendWebhookMessage(
      {
        bearer: secret,
        idempotencyKey: null,
        body: { text: 'hello', callbackUrl: 'https://hooks.example.com/in' },
      },
      sendDeps,
    );
    const messageId = String(sent.body.messageId);
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    await createWebhookPostPort(token, now).put({
      messageId,
      key: null,
      text: 'x',
    });
    return secret;
  }

  it('counts any 2xx as delivered, whatever its body', async () => {
    await postWithCallback();
    const big = network(
      () =>
        new Response('<html>' + 'x'.repeat(8_192) + '</html>', { status: 200 }),
    );
    expect(await runWebhookCallbackPass({ now, network: big.deps })).toEqual([
      'delivered',
    ]);
    expect(db.posts[0]?.callbackStatus).toBe('delivered');
  });

  it('gives up at once on a redirect, which is never followed', async () => {
    await postWithCallback();
    const redirect = network(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://other.example.com/' },
        }),
    );
    expect(
      await runWebhookCallbackPass({ now, network: redirect.deps }),
    ).toEqual(['failed']);
    expect(redirect.calls()).toBe(1);
    expect(db.posts[0]).toMatchObject({
      callbackStatus: 'failed',
      callbackLastError: 'http_302',
    });
  });

  it('fails a row whose last attempt lost its runner', async () => {
    await postWithCallback();
    const post = db.posts[0];
    if (post === undefined) throw new Error('setup');
    post.callbackAttempts = WEBHOOK_CALLBACK_MAX_ATTEMPTS;
    post.callbackClaimedTill = new Date(clock - 1);
    const unused = network(() => new Response(null, { status: 204 }));
    expect(await runWebhookCallbackPass({ now, network: unused.deps })).toEqual(
      [],
    );
    expect(unused.calls()).toBe(0);
    expect(post).toMatchObject({
      callbackStatus: 'failed',
      callbackLastError: 'lease_expired',
    });
  });

  it('keeps a key for the week and the answer for a day', async () => {
    const { secret } = await newToken();
    const request = {
      bearer: secret,
      idempotencyKey: 'run-7',
      body: { text: 'hello' },
    };
    const first = await sendWebhookMessage(request, sendDeps);
    clock += 2 * 24 * 60 * 60_000;
    const again = await sendWebhookMessage(request, sendDeps);
    expect(again.status).toBe(200);
    expect(again.body.messageId).toBe(first.body.messageId);
    expect(recorded).toHaveLength(1);
    const status = await readWebhookMessageStatus(
      { bearer: secret, messageId: String(first.body.messageId) },
      { now },
    );
    expect(status.status).toBe(410);
    expect(status.body).toMatchObject({ error: { code: 'expired' } });
  });

  it('leaves no message behind when nothing was recorded', async () => {
    const { secret } = await newToken();
    receiveFails = true;
    const failed = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'hello' } },
      sendDeps,
    );
    expect(failed.status).toBe(503);
    expect(db.messages).toEqual([]);
  });

  it('holds a token to 60 status reads a minute', async () => {
    const { secret } = await newToken('poller');
    const sent = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: { text: 'hello' } },
      sendDeps,
    );
    const messageId = String(sent.body.messageId);
    clock += 120_000;
    let last = 0;
    for (let i = 0; i < 61; i += 1)
      last = (
        await readWebhookMessageStatus({ bearer: secret, messageId }, { now })
      ).status;
    expect(last).toBe(429);
  });
});

describe('round two fixes', () => {
  const publicNetwork = (requests: Record<string, string>[]) => ({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async (
      _url: URL,
      _addresses: unknown,
      _signal: unknown,
      init?: { headers?: Record<string, string> },
    ) => {
      requests.push(init?.headers ?? {});
      return new Response(null, { status: 204 });
    },
  });

  async function sendWithCallback(): Promise<{
    secret: string;
    messageId: string;
  }> {
    const { secret } = await newToken();
    const sent = await sendWebhookMessage(
      {
        bearer: secret,
        idempotencyKey: null,
        body: { text: 'hello', callbackUrl: 'https://hooks.example.com/in' },
      },
      sendDeps,
    );
    return { secret, messageId: String(sent.body.messageId) };
  }

  it('stops callbacks when the flag is turned off', async () => {
    const { messageId } = await sendWithCallback();
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    await createWebhookPostPort(token, now).put({
      messageId,
      key: null,
      text: 'the answer',
    });
    flagOn = false;
    const requests: Record<string, string>[] = [];
    expect(
      await runWebhookCallbackPass({ now, network: publicNetwork(requests) }),
    ).toEqual(['failed']);
    expect(requests).toEqual([]);
    expect(db.posts[0]).toMatchObject({
      callbackStatus: 'failed',
      callbackLastError: 'not_enabled',
    });
  });

  it('delivers an edit again, under a new webhook id', async () => {
    const { messageId } = await sendWithCallback();
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    const port = createWebhookPostPort(token, now);
    const put = await port.put({
      messageId,
      key: 'card',
      text: 'Working on it',
    });
    const requests: Record<string, string>[] = [];
    await runWebhookCallbackPass({ now, network: publicNetwork(requests) });
    if (!put.ok) throw new Error('put');
    await port.edit(messageId, put.ref, 'Done: three PRs are open');
    expect(db.posts[0]).toMatchObject({
      callbackStatus: 'pending',
      callbackAttempts: 0,
    });
    await runWebhookCallbackPass({ now, network: publicNetwork(requests) });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.['webhook-id']).not.toBe(requests[1]?.['webhook-id']);
  });

  it('refuses a computer id that is not a UUID without a server error', async () => {
    expect(
      await createAccountWebhookToken(USER.id, {
        name: 'x',
        remoteId: 'not-a-uuid',
      }),
    ).toEqual({ ok: false, reason: 'computer_not_paired' });
  });

  it('keeps the message when the event was recorded despite a reported failure', async () => {
    const { secret } = await newToken();
    receiveRecordsThenFails = true;
    const answer = await sendWebhookMessage(
      {
        bearer: secret,
        idempotencyKey: 'late-commit',
        body: { text: 'hello' },
      },
      sendDeps,
    );
    expect(answer.status).toBe(503);
    expect(db.messages).toHaveLength(1);
  });

  it('keeps an answer readable for a day after it was posted', async () => {
    const { secret, messageId } = await sendWithCallback();
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    clock += 20 * 60 * 60_000;
    await createWebhookPostPort(token, now).put({
      messageId,
      key: null,
      text: 'late result',
    });
    clock += 10 * 60 * 60_000;
    const status = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(status.status).toBe(200);
  });
});

describe('round three fixes', () => {
  async function sendWithCallback(): Promise<{
    secret: string;
    messageId: string;
  }> {
    const { secret } = await newToken();
    const sent = await sendWebhookMessage(
      {
        bearer: secret,
        idempotencyKey: null,
        body: { text: 'hello', callbackUrl: 'https://hooks.example.com/in' },
      },
      sendDeps,
    );
    return { secret, messageId: String(sent.body.messageId) };
  }

  it('delivers an edit made while the previous text was in flight', async () => {
    const { messageId } = await sendWithCallback();
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    const port = createWebhookPostPort(token, now);
    const put = await port.put({
      messageId,
      key: 'card',
      text: 'Working on it',
    });
    if (!put.ok) throw new Error('put');
    const bodies: string[] = [];
    const network = {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async (
        _url: URL,
        _addresses: unknown,
        _signal: unknown,
        init?: { body?: unknown },
      ) => {
        bodies.push(String(init?.body));
        // The card is edited while this delivery is in flight.
        if (bodies.length === 1) await port.edit(messageId, put.ref, 'Done');
        return new Response(null, { status: 204 });
      },
    };
    expect(await runWebhookCallbackPass({ now, network })).toEqual([
      'superseded',
    ]);
    expect(db.posts[0]).toMatchObject({
      callbackStatus: 'pending',
      callbackAttempts: 0,
    });
    // Once the in-flight attempt's lease lapses, the edit goes out.
    clock += 61_000;
    expect(await runWebhookCallbackPass({ now, network })).toEqual([
      'delivered',
    ]);
    expect(JSON.parse(bodies[1] ?? '{}')).toMatchObject({ text: 'Done' });
  });

  it('keeps polling working while a started task has not posted its result', async () => {
    const { secret, messageId } = await sendWithCallback();
    const token = db.tokens[0];
    const message = recorded[0];
    if (token === undefined || message === undefined) throw new Error('setup');
    const key = `${token.externalId}/${message.eventKey}`;
    db.finalKinds.set(key, 'reply');
    db.results.set(key, false);
    await createWebhookPostPort(token, now).put({
      messageId,
      key: channelPostKey(
        {
          channel: 'webhook',
          realm: token.externalId,
          eventKey: message.eventKey,
        },
        'final',
      ),
      text: 'Started a task for that.',
    });
    const pending = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(pending.body).toMatchObject({
      status: 'working',
      resultPending: true,
      reply: 'Started a task for that.',
    });
    db.results.set(key, true);
    const done = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(done.body).toMatchObject({
      status: 'replied',
      resultPending: false,
    });
  });

  it('gives up on a client error but retries a rate limit', async () => {
    await sendWithCallback();
    const token = db.tokens[0];
    const message = db.messages[0];
    if (token === undefined || message === undefined) throw new Error('setup');
    const port = createWebhookPostPort(token, now);
    await port.put({ messageId: message.externalId, key: 'a', text: 'one' });
    await port.put({ messageId: message.externalId, key: 'b', text: 'two' });
    let call = 0;
    const network = {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async () => {
        call += 1;
        return new Response(null, { status: call === 1 ? 404 : 429 });
      },
    };
    const outcomes = await runWebhookCallbackPass({ now, network });
    expect([...outcomes].sort()).toEqual(['failed', 'retry']);
  });

  it('leaves out a post that cannot be decrypted instead of failing the read', async () => {
    const { secret, messageId } = await sendWithCallback();
    const token = db.tokens[0];
    if (token === undefined) throw new Error('setup');
    const port = createWebhookPostPort(token, now);
    await port.put({ messageId, key: 'a', text: 'kept' });
    await port.put({ messageId, key: 'b', text: 'broken' });
    const broken = db.posts[1];
    if (broken === undefined) throw new Error('setup');
    broken.textEnc = 'not-an-envelope';
    const status = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(status.status).toBe(200);
    expect(status.body.posts).toEqual([
      expect.objectContaining({ text: 'kept' }),
    ]);
  });
});

describe('round four fixes', () => {
  async function sendWithCallback(): Promise<{
    secret: string;
    messageId: string;
  }> {
    const { secret } = await newToken();
    const sent = await sendWebhookMessage(
      {
        bearer: secret,
        idempotencyKey: null,
        body: { text: 'hello', callbackUrl: 'https://hooks.example.com/in' },
      },
      sendDeps,
    );
    return { secret, messageId: String(sent.body.messageId) };
  }

  it('reads replied once the core completed a dispatch that posted no result', async () => {
    const { secret, messageId } = await sendWithCallback();
    const token = db.tokens[0];
    const message = recorded[0];
    if (token === undefined || message === undefined) throw new Error('setup');
    const key = `${token.externalId}/${message.eventKey}`;
    db.finalKinds.set(key, 'reply');
    db.results.set(key, 'completed');
    await createWebhookPostPort(token, now).put({
      messageId,
      key: channelPostKey(
        {
          channel: 'webhook',
          realm: token.externalId,
          eventKey: message.eventKey,
        },
        'final',
      ),
      text: 'Started a task for that.',
    });
    const status = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(status.body).toMatchObject({
      status: 'replied',
      resultPending: false,
    });
  });

  it('retries a conflict and gives up on a bad request', async () => {
    await sendWithCallback();
    const token = db.tokens[0];
    const message = db.messages[0];
    if (token === undefined || message === undefined) throw new Error('setup');
    const port = createWebhookPostPort(token, now);
    await port.put({ messageId: message.externalId, key: 'a', text: 'one' });
    await port.put({ messageId: message.externalId, key: 'b', text: 'two' });
    let call = 0;
    const network = {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async () => {
        call += 1;
        return new Response(null, { status: call === 1 ? 409 : 400 });
      },
    };
    const outcomes = await runWebhookCallbackPass({ now, network });
    expect(outcomes).toEqual(['retry', 'failed']);
  });

  it('keeps a token’s status-read limit however many made-up tokens poll', async () => {
    const { secret, messageId } = await sendWithCallback();
    for (let i = 0; i < 60; i += 1)
      await readWebhookMessageStatus({ bearer: secret, messageId }, { now });
    const unknown = `cwh_${'A'.repeat(43)}`;
    for (let i = 0; i < 10_001; i += 1) {
      const made = `cwh_${String(i).padStart(43, 'A')}`;
      expect(
        (
          await readWebhookMessageStatus(
            { bearer: i === 0 ? unknown : made, messageId },
            { now },
          )
        ).status,
      ).toBe(401);
    }
    expect(
      (await readWebhookMessageStatus({ bearer: secret, messageId }, { now }))
        .status,
    ).toBe(429);
  });

  it('reads the body only once the token passed', async () => {
    const { secret } = await newToken();
    let reads = 0;
    const readBody = async (): Promise<unknown> => {
      reads += 1;
      return { text: 'hello' };
    };
    const refused = await sendWebhookMessage(
      {
        bearer: `cwh_${'B'.repeat(43)}`,
        idempotencyKey: null,
        body: undefined,
        readBody,
      },
      sendDeps,
    );
    expect(refused.status).toBe(401);
    expect(reads).toBe(0);
    const accepted = await sendWebhookMessage(
      { bearer: secret, idempotencyKey: null, body: undefined, readBody },
      sendDeps,
    );
    expect(accepted.status).toBe(202);
    expect(reads).toBe(1);
  });

  it('asks for approval when the approval is the most recently posted', async () => {
    const { secret, messageId } = await sendWithCallback();
    const token = db.tokens[0];
    const message = recorded[0];
    if (token === undefined || message === undefined) throw new Error('setup');
    db.finalKinds.set(`${token.externalId}/${message.eventKey}`, 'none');
    const port = createWebhookPostPort(token, now);
    const eventKey = {
      channel: 'webhook' as const,
      realm: token.externalId,
      eventKey: message.eventKey,
    };
    await port.put({
      messageId,
      key: channelPostKey(eventKey, 'approval'),
      text: 'Approve?',
    });
    await port.put({ messageId, key: 'card', text: 'Working on it' });
    const approval = db.posts[0];
    if (approval === undefined) throw new Error('setup');
    // The approval was edited after the status card was posted.
    approval.createdAt = new Date(clock + 1_000);
    const status = await readWebhookMessageStatus(
      { bearer: secret, messageId },
      { now },
    );
    expect(status.body).toMatchObject({ status: 'needs_approval' });
  });
});

describe('hosting', () => {
  it('reads a webhook job on the shared channel topics', async () => {
    const { parseChannelDispatchJob, parseChannelReplyJob } =
      await import('../../runtime/jobs');
    const body = JSON.stringify({
      schemaVersion: 1,
      channel: 'webhook',
      realm: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      eventKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    expect(parseChannelDispatchJob(body)).toMatchObject({
      channel: 'webhook',
    });
    expect(parseChannelReplyJob(body)).toMatchObject({ channel: 'webhook' });
  });
});
