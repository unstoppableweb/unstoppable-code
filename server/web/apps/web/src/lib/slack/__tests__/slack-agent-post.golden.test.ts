import { randomUUID } from 'node:crypto';
import {
  SLACK_MESSAGE_SEND_ERROR_CODES as CODES,
  type SlackMessageSendParams,
} from '@canopy/protocol/canopy-core';
import { slackAgentPostAttempts } from '@/lib/slack/agent-post';
import { POST } from '@/app/api/v1/slack/messages/route';
import { baselinePolicy } from '@/lib/oauth-server/connection-policy';
import { SLACK_FIRST_PARTY_CLIENT_ID } from '@/lib/slack/link/first-party-client';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';

const TEAM = 'T0TESTAAAA';
const OTHER_TEAM = 'T0TESTBBBB';
const APP = 'A0TESTAPP1';
const BOT_USER = 'U0BOTUSER1';
const PERSON = 'U0SENDER01';
const PUBLIC = 'C0PUBLIC01';
const PRIVATE = 'G0PRIVATE1';
const SECRET_CHANNEL = 'G0SECRET01';
const UNJOINED = 'C0UNJOINED';
const ARCHIVED = 'C0ARCHIVED';
const RELAUNCHED = 'C0PUBLIC02';
const THREAD = '1735570000.000100';
const OWNER_PHOTO = 'https://images.example.test/ada.png';
const BOT_AVATAR = 'https://public.example.test/bots/u-42/lens.png';
const USER_ID = 42;
const REMOTE_ID = '9b2c4a5e-0000-4000-8000-000000000001';
const BOT_ID = 'bot_01ma2fv0v69dhy4tnsv46wfmz7';

type Row = Record<string, unknown>;

const TASKS_POLICY = baselinePolicy('tasks');
const STORED_POLICY = {
  ...TASKS_POLICY,
  groups: { account: 'read' },
  organizations: { mode: 'selected', organizationIds: [], overrides: [] },
  hosts: {
    ...TASKS_POLICY.hosts,
    managed: false,
    connected: { mode: 'selected', remoteIds: [REMOTE_ID] },
  },
};

const mockState: {
  rows: Row[];
  links: Row[];
  scopes: string[];
  auth: Row;
  installed: boolean;
  recordsFail: boolean;
} = {
  rows: [],
  links: [],
  scopes: [],
  auth: {},
  installed: true,
  recordsFail: false,
};

function mockMatches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([field, wanted]) => {
    if (field === 'OR' && Array.isArray(wanted))
      return wanted.some((each: Row) => mockMatches(row, each));
    const value = row[field];
    if (typeof wanted !== 'object' || wanted === null) return value === wanted;
    if (wanted instanceof Date) return Number(value) === Number(wanted);
    if ('userId' in wanted) return mockMatches(row, { ...wanted });
    if ('in' in wanted && Array.isArray(wanted.in))
      return wanted.in.includes(value);
    if ('has' in wanted)
      return Array.isArray(value) && value.includes(wanted.has);
    if ('not' in wanted) return value !== wanted.not;
    if ('gt' in wanted) return Number(value) > Number(wanted.gt);
    throw new Error(`unsupported filter on ${field}`);
  });
}

jest.mock('@/lib/prisma', () => {
  const newest = (where: Row) =>
    mockState.rows
      .filter((row) => mockMatches(row, where))
      .sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
  let turn: Promise<unknown> = Promise.resolve();
  const prisma = {
    channelAgentPost: {
      findUnique: async ({ where }: { where: Row }) => newest(where)[0] ?? null,
      findFirst: async ({ where }: { where: Row }) => newest(where)[0] ?? null,
      findMany: async ({ where, take }: { where: Row; take: number }) =>
        newest(where).slice(0, take),
      create: async ({ data }: { data: Row }) => {
        const row = {
          messageId: null,
          adoptedKeyHash: null,
          displacedKeyHashes: [],
          ...data,
          id: BigInt(mockState.rows.length + 1),
          externalId: `post-${mockState.rows.length + 1}`,
        };
        mockState.rows.push(row);
        return { ...row };
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const row = newest(where)[0] ?? {};
        for (const [field, value] of Object.entries(data)) {
          const held = row[field];
          row[field] =
            Array.isArray(held) &&
            typeof value === 'object' &&
            value !== null &&
            'push' in value
              ? [...held, value.push]
              : value;
        }
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        if (mockState.recordsFail) throw new Error('database down');
        const found = newest(where);
        for (const row of found) Object.assign(row, data);
        return { count: found.length };
      },
    },
    channelAccountLink: {
      findMany: async ({ where }: { where: Row }) =>
        mockState.links.filter((row) => mockMatches(row, where)),
    },
    user: {
      findUnique: async () => ({
        image: 'https://images.example.test/ada.png',
        externalId: 'u-42',
      }),
    },
    $executeRaw: async () => 1,
    $transaction: (run: (tx: unknown) => Promise<unknown>) => {
      const result = turn.then(() => run(prisma));
      turn = result.catch(() => undefined);
      return result;
    },
  };
  return { prisma };
});
jest.mock('@/lib/web-core/connections', () => ({
  resolveWebCoreSession: async (request: Request) =>
    request.headers.get('authorization') === null
      ? Response.json({ error: 'Unauthorized' }, { status: 401 })
      : mockState.auth,
}));
jest.mock('@/lib/account/auth-gate-service', () => ({}));
jest.mock('@/lib/session-user', () => ({}));
jest.mock('@/lib/feature-flags/slack-mentions', () => ({
  isSlackMentionsEnabledFor: async () => true,
}));
jest.mock('@/lib/slack/bot-token', () => ({
  getSlackBotToken: async (teamId: string) =>
    mockState.installed
      ? {
          botToken: `xoxb-${teamId}`,
          botUserId: 'U0BOTUSER1',
          scopes: mockState.scopes,
        }
      : null,
}));
jest.mock('@/lib/slack/channel-tables/member-store', () => ({
  CHANNEL_SLACK_MEMBER_STORE: {
    readMembers: async () => ({ kind: 'stale' }),
    beginFill: async () => new Date(),
    markFillFailed: async () => undefined,
    releaseFill: async () => undefined,
    commitFill: async () => 'committed',
  },
}));
jest.mock('@/lib/object-storage', () => ({
  getObjectStore: async () => ({
    keyFromPublicUrl: (url: string) =>
      url.startsWith('https://public.example.test/')
        ? url.slice('https://public.example.test/'.length)
        : null,
  }),
}));
jest.mock('@/lib/uploads/gcs-config', () => ({
  ...jest.requireActual('@/lib/uploads/gcs-config'),
  isOwnBotAvatarKey: (key: string, userId: string) =>
    key.startsWith(`bots/${userId}/`),
}));

interface Posted {
  readonly ts: string;
  readonly body: Row;
}

const slack: {
  posted: Posted[];
  calls: string[];
  onPost: ((body: Row) => Response | 'lost' | 'dropped' | null) | null;
  guest: boolean;
  historyDown: boolean;
  namesApp: boolean;
  launch: string;
} = {
  posted: [],
  calls: [],
  onPost: null,
  guest: false,
  historyDown: false,
  namesApp: true,
  launch: 'C0PUBLIC01',
};

const CHANNELS: Record<string, Row> = {
  [PUBLIC]: { name: 'launch', is_private: false, is_member: true },
  [PRIVATE]: { name: 'team-private', is_private: true, is_member: true },
  [SECRET_CHANNEL]: { name: 'secret', is_private: true, is_member: true },
  [UNJOINED]: { name: 'unjoined', is_private: false, is_member: false },
  [RELAUNCHED]: { name: 'relaunch', is_private: false, is_member: true },
  [ARCHIVED]: {
    name: 'old',
    is_private: false,
    is_member: true,
    is_archived: true,
  },
  D0DIRECT01: { is_im: true },
};
const MEMBERS: Record<string, string[]> = {
  [PUBLIC]: [BOT_USER],
  [PRIVATE]: [BOT_USER, PERSON],
  [SECRET_CHANNEL]: [BOT_USER],
};

function channelNow(id: string): Row | undefined {
  const channel = CHANNELS[id];
  if (id !== PUBLIC && id !== RELAUNCHED) return channel;
  return { ...channel, name: id === slack.launch ? 'launch' : 'other' };
}

function ok(body: Row): Response {
  return Response.json({ ok: true, ...body });
}

function slackError(error: string, headers?: Record<string, string>) {
  return Response.json(
    { ok: false, error },
    headers === undefined ? {} : { status: 429, headers },
  );
}

function stored({ ts, body }: Posted): Row {
  return {
    ts,
    type: 'message',
    text: body.text,
    metadata: body.metadata,
    ...(body.username === undefined
      ? { user: BOT_USER }
      : {
          subtype: 'bot_message',
          bot_id: 'B0TESTBOT1',
          username: body.username,
          ...(slack.namesApp ? { app_id: APP } : {}),
        }),
  };
}

function bodyOf(init: RequestInit | undefined): Row {
  const raw = init?.body;
  const text = typeof raw === 'string' ? raw : '';
  return Object.fromEntries(
    [...new URLSearchParams(text)].map(([name, value]) => [
      name,
      name === 'metadata' || name === 'blocks' ? JSON.parse(value) : value,
    ]),
  );
}

async function fakeSlack(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== 'slack.com')
    throw new Error(`unexpected host ${url.hostname}`);
  const method = url.pathname.replace('/api/', '');
  const args = { ...Object.fromEntries(url.searchParams), ...bodyOf(init) };
  const channel = String(args.channel);
  slack.calls.push(method);
  switch (method) {
    case 'users.info':
      return ok({
        user: {
          is_restricted: slack.guest,
          is_ultra_restricted: false,
          profile: { display_name: 'Ada Example' },
        },
      });
    case 'conversations.info': {
      const found = channelNow(channel);
      return found === undefined
        ? slackError('channel_not_found')
        : ok({ channel: { id: channel, ...found } });
    }
    case 'users.conversations':
      return ok({
        channels: Object.entries(CHANNELS).flatMap(([id, each]) =>
          each.is_member === true ? [{ id, ...each, ...channelNow(id) }] : [],
        ),
      });
    case 'conversations.list':
      return ok({
        channels: Object.entries(CHANNELS).flatMap(([id, each]) =>
          each.is_private === false && each.is_archived !== true
            ? [{ id, ...each, ...channelNow(id) }]
            : [],
        ),
      });
    case 'conversations.members':
      return ok({ members: MEMBERS[channel] ?? [] });
    case 'conversations.history':
    case 'conversations.replies':
      if (slack.historyDown) return slackError('internal_error');
      return ok({
        messages: slack.posted
          .filter(({ body }) => body.channel === channel)
          .map(stored),
        has_more: false,
      });
    case 'chat.postMessage': {
      const answer = slack.onPost?.(args) ?? null;
      if (answer instanceof Response) return answer;
      if (answer === 'dropped') throw new Error('socket hang up');
      const ts = `1735570100.00000${slack.posted.length + 1}`;
      slack.posted.push({ ts, body: args });
      if (answer === 'lost') throw new Error('socket hang up');
      return ok({ ts, channel, message: { thread_ts: args.thread_ts } });
    }
    default:
      throw new Error(`unexpected Slack call ${method}`);
  }
}

function link(teamId: string, name: string, overrides: Row = {}): Row {
  return {
    id: teamId === TEAM ? 11 : 12,
    externalId: `link-${teamId}`,
    userId: USER_ID,
    channel: 'slack',
    realm: `${teamId}:${APP}`,
    externalUserId: `${teamId}:${PERSON}`,
    enterpriseId: null,
    realmName: name,
    linkedAt: new Date(0),
    unlinkedAt: null,
    user: {
      id: USER_ID,
      externalId: 'u-42',
      email: 'ada@example.test',
      name: 'Ada',
      role: 'DEVELOPER',
      status: 'ACTIVE',
      isAnonymous: false,
      isServiceAccount: false,
      organizationUsers: [],
      organizationTeamUsers: [],
    },
    agentConnection: {
      id: 1,
      externalId: 'connection-1',
      userId: USER_ID,
      server: 'TASKS',
      status: 'ACTIVE',
      expiresAt: null,
      policy: STORED_POLICY,
      oauthClient: {
        clientId: SLACK_FIRST_PARTY_CLIENT_ID,
        kind: 'FIRST_PARTY',
        isEnabled: true,
      },
    },
    agentRemoteIdentity: {
      externalId: REMOTE_ID,
      userId: USER_ID,
      relayDeviceId: 'relay-1',
      hostedPairedAt: new Date(0),
      hostedRemovalRequestedAt: null,
      hostedDeviceName: null,
      hostedHostPublicKey: 'key',
    },
    ...overrides,
  };
}

const CHAT_AGENT = { kind: 'agent' } as const;
const LENS = {
  kind: 'bot',
  botId: BOT_ID,
  name: 'Lens',
  imageUrl: BOT_AVATAR,
} as const;

interface Answer {
  readonly status: number;
  readonly code: string | undefined;
  readonly payload: Row;
}

async function send(
  overrides: Partial<Omit<SlackMessageSendParams, '_meta'>> = {},
  key: string = randomUUID(),
): Promise<Answer> {
  const response = await POST(
    new Request('https://web.example.test/api/v1/slack/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer csk_test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        channel: PUBLIC,
        text: 'Shipped.',
        agent: CHAT_AGENT,
        source: { projectId: 'p1', worktreeId: 'w1', chatId: 'chat-1' },
        ...overrides,
        _meta: { idempotencyKey: key },
      }),
    }),
  );
  const payload: Row = await response.json();
  const { error } = payload;
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return {
    status: response.status,
    code: typeof code === 'string' ? code : undefined,
    payload,
  };
}

const ALL_SCOPES = [
  'chat:write',
  'chat:write.customize',
  'channels:read',
  'groups:read',
  'users:read',
];
const REAL_FETCH = global.fetch;
const REAL_ENV = process.env;

beforeEach(() => {
  slackAgentPostAttempts.reset();
  jest.useFakeTimers({ advanceTimers: true });
  process.env = {
    ...REAL_ENV,
    SLACK_APP_ID: APP,
    SLACK_APP_INSTALL_URL: 'https://slack.com/oauth/v2/authorize?client_id=1.2',
    SLACK_APP_CLIENT_SECRET: 'test-secret',
    SLACK_EVENTS_FORWARD_TEAM_IDS: '',
    SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 1).toString('base64'),
  };
  const session = webCoreTestSession(USER_ID);
  Object.assign(mockState, {
    rows: [],
    links: [link(TEAM, 'Acme')],
    scopes: ALL_SCOPES,
    installed: true,
    recordsFail: false,
    auth: {
      ...session,
      auth: { kind: 'desktop-key', userApiKeyId: 1 },
      user: { ...session.user, status: 'ACTIVE' },
    },
  });
  Object.assign(slack, {
    posted: [],
    calls: [],
    onPost: null,
    guest: false,
    historyDown: false,
    namesApp: true,
    launch: PUBLIC,
  });
  global.fetch = fakeSlack;
});

afterEach(() => {
  jest.useRealTimers();
  global.fetch = REAL_FETCH;
  process.env = REAL_ENV;
});

function shown(body: Row | undefined): string {
  return JSON.stringify([body?.text, body?.blocks]);
}

describe('who the message is from', () => {
  it.each([
    [
      'a Bot',
      LENS,
      { username: "Ada Example's Lens bot", icon_url: BOT_AVATAR },
    ],
    [
      'a chat without a Bot',
      CHAT_AGENT,
      { username: "Ada Example's agent", icon_url: OWNER_PHOTO },
    ],
    [
      "a Bot with someone else's picture",
      { ...LENS, imageUrl: 'https://public.example.test/bots/u-7/x.png' },
      { username: "Ada Example's Lens bot", icon_url: OWNER_PHOTO },
    ],
  ])('names the owner and shows a picture for %s', async (_, agent, from) => {
    const first = await send({ agent });
    const later = await send({ agent, threadTs: THREAD, text: 'More.' });

    expect([first.status, later.status]).toEqual([200, 200]);
    expect(slack.posted.map(({ body }) => body)).toEqual([
      expect.objectContaining({ ...from, channel: PUBLIC }),
      expect.objectContaining({ ...from, thread_ts: THREAD }),
    ]);
    expect(shown(slack.posted[0]?.body)).not.toContain('Ada Example');
  });

  it.each([
    ['the install never got the scope', false],
    ['Slack refuses the scope', true],
  ])('says it in the message when %s', async (_, granted) => {
    if (!granted)
      mockState.scopes = ALL_SCOPES.filter((each) => !each.includes('custom'));
    slack.onPost = (body) =>
      body.username === undefined ? null : slackError('missing_scope');

    expect((await send({ agent: LENS })).status).toBe(200);
    expect(slack.posted).toHaveLength(1);
    expect(shown(slack.posted[0]?.body)).toContain("Ada Example's Lens bot");
    expect(shown(slack.posted[0]?.body)).toContain('Shipped.');
  });
});

describe('where it may post', () => {
  it.each<[string, Row, () => void]>([
    [CODES.notLinked, {}, () => (mockState.links = [])],
    [
      CODES.connectionPaused,
      {},
      () => {
        const paused = link(TEAM, 'Acme');
        mockState.links = [
          {
            ...paused,
            agentConnection: {
              ...Object(paused.agentConnection),
              status: 'PAUSED',
            },
          },
        ];
      },
    ],
    [CODES.notInstalled, {}, () => (mockState.installed = false)],
    [CODES.reinstallRequired, {}, () => (mockState.scopes = ['chat:write'])],
    [
      CODES.workspaceElsewhere,
      {},
      () => (process.env.SLACK_EVENTS_FORWARD_TEAM_IDS = TEAM),
    ],
    [CODES.workspaceUnknown, { workspace: 'Globex' }, () => undefined],
    [CODES.appNotInChannel, { channel: UNJOINED }, () => undefined],
    [CODES.appNotInChannel, { channel: '#unjoined' }, () => undefined],
    [
      CODES.channelUnavailable,
      { channel: '#unjoined' },
      () => (slack.guest = true),
    ],
    [CODES.channelUnavailable, { channel: '#nowhere' }, () => undefined],
    [CODES.channelUnavailable, { channel: SECRET_CHANNEL }, () => undefined],
    [CODES.channelUnavailable, { channel: '#secret' }, () => undefined],
    [CODES.channelUnavailable, { channel: 'G0MISSING1' }, () => undefined],
    [CODES.channelUnavailable, {}, () => (slack.guest = true)],
    [CODES.channelArchived, { channel: ARCHIVED }, () => undefined],
    [CODES.directMessage, { channel: PERSON }, () => undefined],
    [CODES.directMessage, { channel: '@ada' }, () => undefined],
    [CODES.directMessage, { channel: 'D0DIRECT01' }, () => undefined],
  ])('refuses with %s for %j', async (code, overrides, arrange) => {
    arrange();
    const answer = await send(overrides);

    expect(answer.code).toBe(code);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(slack.posted).toEqual([]);
    expect(mockState.rows).toEqual([]);
  });

  it('calls nothing in Slack for a workspace another deployment serves', async () => {
    process.env.SLACK_EVENTS_FORWARD_TEAM_IDS = TEAM;
    await send();
    expect(slack.calls).toEqual([]);
  });

  it.each([PRIVATE, '#team-private', `<#${PUBLIC}|launch>`, '#Launch'])(
    'posts in %s, which the person and the app are both in',
    async (channel) => {
      expect((await send({ channel })).status).toBe(200);
      expect(slack.posted).toHaveLength(1);
    },
  );

  it('asks which workspace when several are linked, then posts in the named one', async () => {
    mockState.links = [link(TEAM, 'Acme'), link(OTHER_TEAM, 'Globex')];
    const asked = await send();
    const named = await send({ workspace: 'globex' });

    expect(asked.payload).toMatchObject({
      error: {
        code: CODES.workspaceRequired,
        details: {
          workspaces: [
            { id: TEAM, name: 'Acme' },
            { id: OTHER_TEAM, name: 'Globex' },
          ],
        },
      },
    });
    expect(named.payload).toMatchObject({
      result: { workspaceId: OTHER_TEAM },
    });
    expect(slack.posted).toHaveLength(1);
  });

  it.each([
    ['no sign-in', { 'content-type': 'application/json' }, 401],
    ['a browser session', { authorization: 'Bearer x' }, 403],
  ])('refuses %s', async (_, headers, status) => {
    mockState.auth = { ...webCoreTestSession(USER_ID) };
    const response = await POST(
      new Request('https://web.example.test/api/v1/slack/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: '{}',
      }),
    );
    expect(response.status).toBe(status);
    expect(slack.calls).toEqual([]);
  });
});

it('never pings a channel, and still mentions a person', async () => {
  const text =
    'Hi <@U0PERSON01> <!channel> <!here|here> <!everyone> <!subteam^S0TEAM0001> @channel @here';
  expect((await send({ text })).status).toBe(200);

  const posted = shown(slack.posted[0]?.body);
  expect(posted).toContain('<@U0PERSON01>');
  expect(posted).not.toContain('<!');
  expect(slack.posted[0]?.body).not.toHaveProperty('link_names');
  expect(slack.posted[0]?.body).not.toHaveProperty('parse');
});

describe('sending once', () => {
  it.each<[string, () => Partial<typeof slack>]>([
    ['it was posted', () => ({})],
    ["Slack's answer was lost", () => ({ onPost: () => 'lost' as const })],
  ])('answers a retry with the same message when %s', async (_, arrange) => {
    Object.assign(slack, arrange());
    const first = await send({ agent: LENS }, 'key-1');
    slack.onPost = null;
    const again = await send({ agent: LENS }, 'key-1');

    expect(slack.posted).toHaveLength(1);
    const { ts } = slack.posted[0] ?? { ts: '' };
    expect([first.payload, again.payload]).toEqual([
      { result: expect.objectContaining({ messageTs: ts, replayed: false }) },
      { result: expect.objectContaining({ messageTs: ts, replayed: true }) },
    ]);
  });

  it('says it cannot tell when the post is missing, then sends once on a later retry', async () => {
    slack.onPost = () => 'dropped';
    const first = await send({}, 'key-1');
    slack.onPost = null;
    const soon = await send({}, 'key-1');
    const underAnotherKey = await send({}, 'key-2');
    expect([first.code, soon.code, underAnotherKey.code]).toEqual(
      Array(3).fill(CODES.deliveryUnknown),
    );
    expect(slack.posted).toHaveLength(0);

    jest.setSystemTime(Date.now() + 31_000);
    expect((await send({}, 'key-1')).status).toBe(200);
    expect(slack.posted).toHaveLength(1);
  });

  it.each([
    [undefined, true],
    [THREAD, true],
    [undefined, false],
  ])(
    "finds a message it couldn't confirm instead of posting it again (thread %s, Slack names the app: %s)",
    async (threadTs, namesApp) => {
      Object.assign(slack, {
        onPost: () => 'lost',
        historyDown: true,
        namesApp,
      });
      const first = await send({ threadTs }, 'key-1');
      jest.setSystemTime(Date.now() + 31_000);
      const stillDown = await send({ threadTs }, 'key-1');
      Object.assign(slack, { onPost: null, historyDown: false });
      const found = await send({ threadTs }, 'key-1');

      expect([first.code, stillDown.code]).toEqual(
        Array(2).fill(CODES.deliveryUnknown),
      );
      expect(found.payload).toMatchObject({
        result: { messageTs: slack.posted[0]?.ts, replayed: true },
      });
      expect(slack.posted).toHaveLength(1);
    },
  );

  it.each([
    ['refused the first time', () => slackError('restricted_action'), 0],
    ['never confirmed', () => 'dropped' as const, 31_000],
  ])(
    'posts a retry only in the channel it just checked, after a post %s',
    async (_, onPost, wait) => {
      slack.onPost = onPost;
      await send({ channel: '#launch' }, 'key-1');
      Object.assign(slack, { onPost: null, launch: RELAUNCHED });
      jest.setSystemTime(Date.now() + wait);
      const again = await send({ channel: '#launch' }, 'key-1');

      expect(slack.posted.map(({ body }) => body.channel)).toEqual([
        RELAUNCHED,
      ]);
      expect(again.payload).toMatchObject({
        result: { channelId: RELAUNCHED },
      });
      expect(mockState.rows).toEqual([
        expect.objectContaining({ conversationId: RELAUNCHED }),
      ]);
    },
  );

  it('finds the first message where it went after the channel name moved', async () => {
    Object.assign(slack, { onPost: () => 'lost', historyDown: true });
    await send({ channel: '#launch' }, 'key-1');
    Object.assign(slack, {
      onPost: null,
      historyDown: false,
      launch: RELAUNCHED,
    });
    jest.setSystemTime(Date.now() + 31_000);

    expect((await send({ channel: '#launch' }, 'key-1')).payload).toMatchObject(
      { result: { channelId: PUBLIC, replayed: true } },
    );
    expect(slack.posted).toHaveLength(1);
  });

  it("sends nothing, and suggests no retry, when an unconfirmed post was in a workspace it can't look in now", async () => {
    slack.onPost = () => 'dropped';
    await send({}, 'key-1');
    slack.onPost = null;
    mockState.links = [link(OTHER_TEAM, 'Globex')];
    jest.setSystemTime(Date.now() + 31_000);

    const again = await send({}, 'key-1');
    expect(again.code).toBe(CODES.deliveryUnknown);
    expect(again.payload).not.toHaveProperty('error.retry.delayMs');
    expect(slack.posted).toEqual([]);
  });

  it('answers every call that took over an unconfirmed message with that message', async () => {
    Object.assign(slack, { onPost: () => 'lost', historyDown: true });
    await send({}, 'key-1');
    slack.onPost = null;
    await send({}, 'key-2');
    slack.historyDown = false;
    const answers = [
      await send({}, 'key-3'),
      await send({}, 'key-2'),
      await send({}, 'key-1'),
    ];

    expect(slack.posted).toHaveLength(1);
    expect(answers.map(({ payload }) => payload)).toEqual(
      Array(3).fill({
        result: expect.objectContaining({ messageTs: slack.posted[0]?.ts }),
      }),
    );
  });

  it("doesn't say nothing was posted when it can't record an unclear answer", async () => {
    slack.onPost = () => {
      mockState.recordsFail = true;
      return 'dropped';
    };
    expect((await send()).code).toBe(CODES.deliveryUnknown);
  });

  it('posts once when the same request arrives twice at the same time', async () => {
    const answers = await Promise.all([send({}, 'key-1'), send({}, 'key-1')]);
    expect(slack.posted).toHaveLength(1);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 503]);
  });

  it('refuses a used key for another message', async () => {
    await send({}, 'key-1');
    expect((await send({ text: 'Something else' }, 'key-1')).code).toBe(
      CODES.keyReused,
    );
    expect(slack.posted).toHaveLength(1);
  });
});

it('stops after ten messages in a minute and says when to try again', async () => {
  const codes: (string | undefined)[] = [];
  for (let sent = 0; sent < 11; sent += 1)
    codes.push((await send({ text: `Update ${sent}` })).code);

  expect(codes).toEqual([...Array(10).fill(undefined), CODES.rateLimited]);
  expect(slack.posted).toHaveLength(10);
  jest.setSystemTime(Date.now() + 61_000);
  expect((await send({ text: 'Later' })).status).toBe(200);
});

it('stops looking channels up after thirty requests in a minute', async () => {
  const codes: (string | undefined)[] = [];
  for (let asked = 0; asked < 31; asked += 1)
    codes.push((await send({ channel: '#nowhere' })).code);
  expect(codes).toEqual([
    ...Array(30).fill(CODES.channelUnavailable),
    CODES.rateLimited,
  ]);
});

it("passes on Slack's own limit without posting", async () => {
  slack.onPost = () => slackError('ratelimited', { 'retry-after': '7' });
  expect((await send()).payload).toMatchObject({
    error: { code: CODES.rateLimited, retry: { delayMs: 7_000 } },
  });
});

it('remembers which chat and Bot started a thread, and its text only encrypted', async () => {
  await send({ agent: LENS, text: 'A private plan' });
  expect(mockState.rows).toEqual([
    expect.objectContaining({
      state: 'POSTED',
      realm: `${TEAM}:${APP}`,
      conversationId: PUBLIC,
      threadId: slack.posted[0]?.ts,
      messageId: slack.posted[0]?.ts,
      botId: BOT_ID,
      sourceChatId: 'chat-1',
      channelAccountLinkId: 11,
      textEnc: expect.any(String),
    }),
  ]);
  expect(
    JSON.stringify(mockState.rows, (_, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    ),
  ).not.toContain('private plan');
});
