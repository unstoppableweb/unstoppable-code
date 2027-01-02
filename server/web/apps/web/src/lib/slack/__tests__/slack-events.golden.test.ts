import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import type { PublishResult } from '@canopy/pubsub';
import type { SlackInterestTerm } from '@canopy/protocol/canopy-core';
import { prepareInterestTerms } from '@/lib/messaging-channels/core/interest-match';
import type {
  SlackBotInstallDisabledReason,
  SlackBotInstallRow,
} from '@/lib/slack/bot-installs';
import type { SlackMemberRead } from '@/lib/slack/channel-members';
import { readSlackEventsForwardConfig } from '@/lib/slack/config';
import type { SlackDispatchJob } from '@/lib/slack/dispatch-publisher';
import {
  createSlackEventForwarder,
  type SlackEventForwarder,
} from '@/lib/slack/event-forward';
import {
  decryptSlackEventText,
  type SlackEventRecord,
  type SlackEventStore,
} from '@/lib/slack/event-store';
import { sweepSlackEvents } from '@/lib/slack/event-sweep';
import { receiveSlackEvent, type SlackEventDeps } from '@/lib/slack/events';
import {
  slackThreadReplyRouteOf,
  type SlackTaggedPeople,
  type SlackThreadReplyRoute,
} from '@/lib/slack/follow-up-store';
import type { SlackInterestProfileForMatch } from '@/lib/slack/interest-profiles';

const logs: unknown[] = [];

jest.mock('@/lib/logger', () => {
  const record = (...line: unknown[]): void => {
    logs.push(line);
  };
  const make = (): Record<string, unknown> => ({
    warn: record,
    info: record,
    error: record,
    debug: record,
    child: make,
  });
  return { loggerFor: make, logger: make() };
});

const SECRET = 'sentinel-signing-secret-0000000000';
const TEXT = 'sentinel mention text please deploy';
const CHALLENGE = 'sentinel-challenge-3eZbrw1aBm2rZgRNFdxV2595E9CY';
const TOKEN = 'sentinel-verification-token';
const RAW_ERROR = 'sentinel raw error message';
const STAGING = 'https://staging-sentinel.example.test/agent/v1/slack/events';
const TEAM = 'T0TESTAAAA';
const TEAM_B = 'T0TESTBBBB';
const TEAM_FWD = 'T0TESTFWD1';
const APP = 'A0TEST0001';
const BOT = 'U0TESTBOT1';
const SENDER = 'U0SENDER01';
const AARON = 'U0AARON001';
const BEA = 'U0BEA00001';
const CHANNEL = 'C0TESTCHAN';
const DM = 'D0TESTDM01';
const TS = '1763900000.000100';
const REPLY_TS = '1763900100.000300';
const ROOT_TS = '1763899000.000200';
const QUESTION = 'anyone know why #12544 is red on main';
const NEVER_LOGGED = [
  SECRET,
  TEXT,
  CHALLENGE,
  TOKEN,
  RAW_ERROR,
  'staging-sentinel',
  'sentinel-bad-entry',
  SENDER,
  AARON,
  BEA,
  CHANNEL,
  DM,
  TS,
  REPLY_TS,
  ROOT_TS,
  '#12544',
];
const HOUR = 60 * 60_000;

type Fields = Record<string, unknown>;
type Headers = Record<string, string | undefined>;
interface Row extends SlackEventRecord {
  publishedAt: Date | null;
  claimedAt: Date | null;
  abandoned: boolean;
}

let clock: Date;
let rows: Row[];
let jobs: SlackDispatchJob[];
let calls: unknown[][];
let nextEvent: number;
let installs: Map<
  string,
  SlackBotInstallRow & { reason?: SlackBotInstallDisabledReason }
>;

const failing = (): Promise<never> => Promise.reject(new Error(RAW_ERROR));
const done = (): Promise<void> => Promise.resolve();
const outside = () => ({
  flag: (teamId: string): Promise<boolean> => Promise.resolve(teamId !== ''),
  publish: (job: SlackDispatchJob): Promise<PublishResult> => {
    jobs.push(job);
    return Promise.resolve({
      status: 'published',
      eventId: job.eventId,
      messageId: 'm',
    });
  },
  route: (): Promise<SlackThreadReplyRoute> =>
    Promise.resolve({ kind: 'follow_up' }),
  linked: (tagged: SlackTaggedPeople): Promise<readonly string[]> =>
    Promise.resolve(tagged.userIds),
  members: (): Promise<SlackMemberRead> => Promise.resolve({ kind: 'stale' }),
  interests: (): Promise<readonly SlackInterestProfileForMatch[]> =>
    Promise.resolve([]),
  installRead: done,
  insert: done,
  stamp: done,
  note: done,
  stop: done,
  open: done,
  member: done,
});
let on: ReturnType<typeof outside>;

const install = (scopes: string[]): SlackBotInstallRow => ({
  botUserId: BOT,
  botTokenEnc: 'enc-bot',
  refreshTokenEnc: null,
  keyVersion: '1',
  tokenExpiresAt: null,
  scopes,
  disabledAt: null,
});
type Key = Pick<Row, 'teamId' | 'appId' | 'eventId'>;
const sameEvent = (a: Key, b: Key): boolean =>
  a.teamId === b.teamId && a.appId === b.appId && a.eventId === b.eventId;
const pending = (row: Row): boolean => !row.publishedAt && !row.abandoned;

const store: SlackEventStore = {
  insert: async (record) => {
    await on.insert();
    if (rows.some((row) => sameEvent(row, record))) return 'duplicate';
    rows.push({
      ...record,
      publishedAt: null,
      claimedAt: null,
      abandoned: false,
    });
    return 'inserted';
  },
  markPublished: async (key, publishedAt) => {
    await on.stamp();
    for (const row of rows)
      if (sameEvent(row, key)) row.publishedAt = publishedAt;
  },
  claimPending: async (options) => {
    const claimed = rows.filter(
      (row) =>
        pending(row) &&
        row.createdAt <= options.createdAtOrBefore &&
        row.createdAt > options.createdAfter &&
        (!row.claimedAt || row.claimedAt <= options.leaseExpiredAtOrBefore),
    );
    for (const row of claimed) row.claimedAt = options.now;
    return claimed;
  },
  abandonStale: async (before) => {
    const stale = rows.filter((row) => pending(row) && row.createdAt < before);
    for (const row of stale) row.abandoned = true;
    return stale.length;
  },
  clearText: async (before) => {
    const due = rows.filter((row) => row.createdAt < before && row.textEnc);
    for (const row of due) Object.assign(row, { textEnc: null });
    return due.length;
  },
  deleteExpired: async (before) => {
    const kept = rows.filter((row) => row.createdAt >= before);
    const deleted = rows.length - kept.length;
    rows = kept;
    return deleted;
  },
};

const noting =
  <A extends unknown[], R>(name: string, answer: (...args: A) => R) =>
  (...args: A): R => {
    calls.push([name, ...args]);
    return answer(...args);
  };
const deps = (): Partial<SlackEventDeps> => ({
  events: store,
  installs: {
    read: async (teamId, appId) => {
      await on.installRead();
      return installs.get(`${teamId}/${appId}`) ?? null;
    },
    disable: async (teamId, appId, reason, disabledAt) => {
      const row = installs.get(`${teamId}/${appId}`);
      if (row)
        installs.set(`${teamId}/${appId}`, { ...row, disabledAt, reason });
    },
    upsert: failing,
    withRefreshLock: failing,
  },
  publish: (job) => on.publish(job),
  followUps: {
    routeThreadReply: noting('route', () => on.route()),
    noteHumanMessage: noting('note', () => on.note()),
    stopByReaction: noting('stop', () => on.stop()),
    linkedPeople: noting('linked', (tagged: SlackTaggedPeople) =>
      on.linked(tagged),
    ),
    openThread: noting('open', () => on.open()),
  },
  members: {
    noteJoined: noting('joined', () => on.member()),
    noteLeft: noting('left', () => on.member()),
    invalidate: noting('invalidated', () => on.member()),
    readMembers: () => on.members(),
  },
  interests: { linkedProfiles: noting('interests', () => on.interests()) },
  isMentionIngressEnabled: (teamId) => on.flag(teamId),
  now: () => clock,
});

const seconds = (): number => Math.floor(clock.getTime() / 1000);
const advance = (ms: number): void => {
  clock = new Date(clock.getTime() + ms);
};
const sign = (
  body: string | Uint8Array,
  timestamp = seconds(),
  secret = SECRET,
): string =>
  `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest('hex')}`;

async function receive(
  payload: unknown,
  headers: Headers = {},
  overrides: Partial<SlackEventDeps> = {},
): Promise<Response> {
  const body =
    payload instanceof Uint8Array
      ? new Uint8Array(payload)
      : typeof payload === 'string'
        ? payload
        : JSON.stringify(payload);
  const request = new Request('https://example.test/api/v1/slack/events', {
    method: 'POST',
    body,
  });
  for (const [name, value] of Object.entries({
    'x-slack-request-timestamp': String(seconds()),
    'x-slack-signature': sign(body),
    ...headers,
  }))
    if (value !== undefined) request.headers.set(name, value);
  return receiveSlackEvent(request, { ...deps(), ...overrides });
}
const send = async (...args: Parameters<typeof receive>): Promise<number> =>
  (await receive(...args)).status;

const envelope = (event: Fields, outer: Fields = {}): Fields => ({
  token: TOKEN,
  team_id: TEAM,
  api_app_id: APP,
  type: 'event_callback',
  event_id: `Ev0TEST${(nextEvent += 1)}`,
  event_time: seconds(),
  authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
  is_ext_shared_channel: false,
  event,
  ...outer,
});
const post = (fields: Fields = {}, outer?: Fields): Fields =>
  envelope(
    {
      type: 'message',
      channel_type: 'channel',
      user: SENDER,
      text: TEXT,
      ts: TS,
      channel: CHANNEL,
      ...fields,
    },
    outer,
  );
const mention = (fields: Fields = {}, outer?: Fields): Fields =>
  post({ type: 'app_mention', channel_type: undefined, ...fields }, outer);
const reply = (fields: Fields = {}, outer?: Fields): Fields =>
  post({ ts: REPLY_TS, thread_ts: ROOT_TS, ...fields }, outer);
const dm = (fields: Fields = {}, outer?: Fields): Fields =>
  post({ channel_type: 'im', channel: DM, ...fields }, outer);
const hand = (fields: Fields = {}): Fields =>
  envelope({
    type: 'reaction_added',
    user: SENDER,
    reaction: 'raised_hand',
    item_user: BOT,
    item: { type: 'message', channel: CHANNEL, ts: REPLY_TS },
    ...fields,
  });
const member = (type: string, fields: Fields = {}, outer?: Fields): Fields =>
  envelope({ type, user: AARON, channel: CHANNEL, ...fields }, outer);

const channel = { teamId: TEAM, appId: APP, channelId: CHANNEL };
const thread = (threadTs: string) => ({ ...channel, threadTs });
const interest = (
  slackUserId: string,
  ...terms: SlackInterestTerm[]
): SlackInterestProfileForMatch => ({
  slackUserId,
  terms: prepareInterestTerms(terms),
});
const worksOnIt = (person: string): SlackInterestProfileForMatch =>
  interest(person, { text: '#12544', kind: 'id' });
const sweep = (enabled = true): ReturnType<typeof sweepSlackEvents> =>
  sweepSlackEvents(
    { now: () => clock },
    {
      store,
      publish: (job) => on.publish(job),
      isPublishingEnabled: () => Promise.resolve(enabled),
      notices: { prune: () => Promise.resolve(0) },
      deleteExpiredProfiles: () => Promise.resolve(0),
    },
  );

const lastLogged = (field: string): unknown => {
  const last = logs.at(-1);
  return Array.isArray(last) ? Reflect.get(Object(last[1]), field) : null;
};
const lastOutcome = (): unknown => lastLogged('outcome');

const savedEnv = { ...process.env };
beforeEach(() => {
  logs.length = 0;
  Object.assign(process.env, {
    SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 1).toString('base64'),
    SECRET_ENCRYPTION_ACTIVE_VERSION: '1',
    SLACK_APP_SIGNING_SECRET: `  ${SECRET}\n`,
    SLACK_EVENTS_FORWARD_TEAM_IDS: `${TEAM_FWD},sentinel-bad-entry`,
    SLACK_EVENTS_FORWARD_URL: STAGING,
  });
  on = outside();
  clock = new Date('2026-11-23T12:00:00.000Z');
  rows = [];
  jobs = [];
  calls = [];
  nextEvent = 0;
  installs = new Map(
    [TEAM, TEAM_B, TEAM_FWD].map((team) => [
      `${team}/${APP}`,
      install(['app_mentions:read', 'channels:read', 'groups:read']),
    ]),
  );
});
afterEach(() => {
  jest.useRealTimers();
  process.env = { ...savedEnv };
  const logged = inspect(logs, { depth: 8 });
  for (const secret of NEVER_LOGGED) expect(logged).not.toContain(secret);
  expect(logged).not.toMatch(/v0=[0-9a-f]{64}/);
});

it('takes only fresh requests signed by Slack, and passes no others on', async () => {
  const forward = jest.fn();
  for (const team_id of [TEAM, TEAM_FWD]) {
    const body = JSON.stringify(mention({}, { team_id }));
    const at = (offset: number): Headers => ({
      'x-slack-request-timestamp': String(seconds() + offset),
      'x-slack-signature': sign(body, seconds() + offset),
    });
    for (const headers of [
      { 'x-slack-signature': undefined },
      { 'x-slack-request-timestamp': undefined },
      { 'x-slack-signature': 'v0=nothex' },
      { 'x-slack-request-timestamp': '12.5' },
      { 'x-slack-signature': sign(body, seconds(), 'another-secret') },
      { 'x-slack-signature': sign(`${body} `) },
      at(-301),
      at(301),
    ])
      expect([
        headers,
        await send(body, headers, { forwarder: { forward } }),
      ]).toEqual([headers, 401]);
    const huge = mention({ text: 'x'.repeat(300 * 1024) }, { team_id });
    expect(await send(huge, {}, { forwarder: { forward } })).toBe(413);
    if (team_id === TEAM) {
      expect(rows).toEqual([]);
      expect(await send(body, at(-300))).toBe(200);
    }
  }
  expect(rows).toHaveLength(1);
  expect(forward).not.toHaveBeenCalled();
  delete process.env.SLACK_APP_SIGNING_SECRET;
  expect(await send(mention())).toBe(404);
});

it('answers the URL check, and shrugs off anything it does not know', async () => {
  installs.clear();
  const answer = await receive({
    token: TOKEN,
    type: 'url_verification',
    challenge: CHALLENGE,
  });
  expect(await answer.json()).toEqual({ challenge: CHALLENGE });
  for (const payload of [
    'not json {',
    { type: 'app_rate_limited', team_id: TEAM },
    { type: 'url_verification' },
    mention({}, { event_id: 'nope' }),
  ])
    expect(await send(payload)).toBe(200);
  expect(rows).toEqual([]);
});

type Arrange = Partial<ReturnType<typeof outside>>;
it.each<[string, typeof post, Fields, Fields, unknown[][], Arrange]>([
  [
    'a mention, for its sender',
    mention,
    { text: `<@${BOT}> ${TEXT}` },
    { eventType: 'app_mention', claim: 'mention' },
    [],
    {},
  ],
  [
    'a mention in a thread',
    mention,
    { thread_ts: ROOT_TS },
    { eventType: 'app_mention', threadTs: ROOT_TS },
    [],
    {},
  ],
  [
    "a follow-up in the sender's own conversation",
    reply,
    {},
    {
      eventType: 'message',
      claim: 'follow_up',
      messageTs: REPLY_TS,
      threadTs: ROOT_TS,
    },
    [
      [
        'route',
        {
          ...thread(ROOT_TS),
          senderUserId: SENDER,
          messageTs: REPLY_TS,
          eventTime: expect.any(Date),
          ambientAllowed: true,
        },
      ],
    ],
    {},
  ],
  [
    'an untagged reply, for the person whose agent is in the thread',
    reply,
    {},
    {
      eventType: 'ambient',
      claim: 'ambient',
      owner: { userId: AARON, teamId: TEAM_B },
      messageTs: REPLY_TS,
      threadTs: ROOT_TS,
    },
    [['route', expect.anything()]],
    {
      route: () =>
        Promise.resolve({
          kind: 'ambient',
          owner: { userId: AARON, teamId: TEAM_B },
        }),
    },
  ],
  [
    'a post that tags people, for the first linked one',
    post,
    { text: `<@${SENDER}> <@U0NOBODY1> <@${AARON}|a> <@${BEA}> <@${BEA}>` },
    {
      eventType: 'tagged',
      claim: 'ambient',
      owner: { userId: AARON, teamId: TEAM },
      ownerCandidates: [AARON, BEA],
    },
    [
      [
        'linked',
        { teamId: TEAM, appId: APP, userIds: ['U0NOBODY1', AARON, BEA] },
      ],
      ['open', thread(TS), TS, SENDER],
    ],
    { linked: () => Promise.resolve([AARON, BEA]) },
  ],
  [
    'a tag in a thread',
    reply,
    { text: `<@${AARON}> look` },
    {
      eventType: 'tagged',
      owner: { userId: AARON, teamId: TEAM },
      messageTs: REPLY_TS,
      threadTs: ROOT_TS,
    },
    [
      ['note', thread(ROOT_TS), REPLY_TS, SENDER],
      ['linked', { teamId: TEAM, appId: APP, userIds: [AARON] }],
      ['open', thread(ROOT_TS), REPLY_TS, SENDER],
    ],
    {},
  ],
  [
    'a post about something a person works on',
    post,
    { text: QUESTION },
    {
      eventType: 'topic',
      claim: 'ambient',
      owner: { userId: AARON, teamId: TEAM },
      ownerCandidates: [AARON],
      ownerCandidateWeights: [1],
    },
    [
      ['interests', { teamId: TEAM, appId: APP, exceptSlackUserId: SENDER }],
      ['open', thread(TS), TS, SENDER],
    ],
    {
      interests: () =>
        Promise.resolve([
          interest(BEA, { text: 'billing', kind: 'name' }),
          worksOnIt(AARON),
        ]),
    },
  ],
  [
    'a direct message',
    dm,
    {},
    { eventType: 'direct_message', channelId: DM },
    [],
    {},
  ],
  [
    'a direct message in a thread',
    dm,
    { thread_ts: ROOT_TS },
    { eventType: 'direct_message', channelId: DM, threadTs: ROOT_TS },
    [],
    {},
  ],
])(
  'records %s once, encrypted, however often Slack retries',
  async (_what, make, fields, expected, reached, arrange) => {
    Object.assign(on, arrange);
    const key = { teamId: TEAM, appId: APP, eventId: 'Ev0ONCE' };
    const text = String(fields.text ?? TEXT);
    const payload = make(
      {
        subtype: 'file_share',
        files: [{ id: 'F1' }, { id: 'F2' }],
        user_team: TEAM_B,
        added_later: {},
        ...fields,
      },
      { event_id: key.eventId, enterprise_id: 'E0123ABCD', added_later: {} },
    );
    expect(await send(payload)).toBe(200);
    expect(lastOutcome()).toBe('published');
    expect(calls).toEqual(reached);
    expect(await send(payload, { 'x-slack-retry-num': '1' })).toBe(200);
    expect(rows).toEqual([
      expect.objectContaining({
        ...key,
        channelId: CHANNEL,
        senderUserId: SENDER,
        senderTeamId: TEAM_B,
        enterpriseId: 'E0123ABCD',
        messageTs: TS,
        threadTs: TS,
        fileCount: 2,
        eventTime: clock,
        publishedAt: clock,
        ...expected,
      }),
    ]);
    const [{ textEnc, keyVersion, owner }] = rows;
    expect(owner).toEqual(expected.owner);
    expect(jobs).toEqual([
      { schemaVersion: 1, ...key, eventType: expected.eventType },
    ]);
    const readAs = (teamId: string): string =>
      decryptSlackEventText(
        { ...key, teamId },
        textEnc ?? '',
        keyVersion ?? '',
      );
    expect(textEnc).not.toContain(text);
    expect(readAs(TEAM)).toBe(text);
    expect(() => readAs(TEAM_B)).toThrow();
  },
);

it('keeps workspaces apart, and records what a message lacks as missing', async () => {
  const event_id = 'Ev0SAME';
  await send(mention({ text: '' }, { event_id }));
  await send(
    mention(
      { user_team: 'not a team', files: 'not a list' },
      { event_id, team_id: TEAM_B, enterprise_id: 42, authorizations: 'nope' },
    ),
  );
  await send(dm({ subtype: 'file_share', text: '', files: [{}] }));
  await send(mention({ subtype: 'thread_broadcast', channel: 'G0PRIVATE1' }));
  expect(rows).toMatchObject([
    { teamId: TEAM, textEnc: null, keyVersion: null, fileCount: 0 },
    { teamId: TEAM_B, senderTeamId: null, enterpriseId: null, fileCount: 0 },
    { textEnc: null, fileCount: 1 },
    { channelId: 'G0PRIVATE1' },
  ]);
});

it.each<[string, () => Fields[], number?]>([
  [
    'from the bot, edited or malformed',
    () =>
      [mention, reply].flatMap((make) => [
        make({ bot_id: 'B0TESTBOT1' }),
        make({ user: BOT }),
        make({ edited: { user: SENDER, ts: TS } }),
        make({ subtype: 'message_changed' }),
        make({ subtype: 'channel_join' }),
        make({ subtype: 7 }),
        make({ user: 'not-an-id' }),
        make({ channel: undefined }),
        make({ ts: 'yesterday' }),
        make({ thread_ts: 'yesterday' }),
        make({ text: 7 }),
        make({}, { event_time: 'soon' }),
      ]),
  ],
  [
    'with nothing in them, or in a group DM',
    () => [
      reply({ text: '   ' }),
      reply({ thread_ts: REPLY_TS }),
      post({ text: '  ' }),
      reply({ channel_type: 'mpim' }),
      mention({ channel: DM }),
    ],
  ],
  [
    'from the bot or addressed to another bot in a DM',
    (): Fields[] => [
      dm({ user: BOT }),
      dm({}, { authorizations: [{ user_id: 'U0OTHERBOT', is_bot: true }] }),
    ],
    2,
  ],
  [
    'that cannot be direct messages to the bot',
    (): Fields[] => [
      dm({ bot_id: 'B0TESTBOT1' }),
      dm({ subtype: 7 }),
      dm({ channel: undefined }),
      dm({ ts: 'yesterday' }),
      dm({ text: 7 }),
      dm({}, { event_time: 'soon' }),
      dm({ edited: { user: SENDER, ts: TS } }),
      dm({ subtype: 'message_changed' }),
      dm({ subtype: 'channel_join' }),
      dm({ text: '   ' }),
      dm({ text: undefined }),
      dm({ thread_ts: 'nope' }),
      dm({ user: 'not-an-id' }),
      dm({ channel_type: 'mpim', channel: 'G0GROUPDM1' }),
      ...[
        [{ user_id: BOT, is_bot: false }],
        [{ user_id: BOT, is_bot: 'true' }],
        [],
        'nope',
        undefined,
      ].map((authorizations): Fields => dm({}, { authorizations })),
    ],
    0,
  ],
  [
    'reacted to with anything but a ✋ on what the bot said',
    () => [
      hand({ reaction: 'thumbsup' }),
      hand({ item: { type: 'file', channel: CHANNEL, ts: REPLY_TS } }),
      hand({ item_user: AARON }),
      hand({ user: BOT }),
    ],
  ],
])('ignores messages %s', async (...row): Promise<void> => {
  const [, payloads, reads] = row;
  const installRead = jest.fn(done);
  const flag = jest.fn(on.flag);
  Object.assign(on, { installRead, flag });
  for (const payload of payloads()) expect(await send(payload)).toBe(200);
  if (reads !== undefined) {
    expect(installRead).toHaveBeenCalledTimes(reads);
    expect(flag).not.toHaveBeenCalled();
  }
  expect(rows).toEqual([]);
  expect(calls).toEqual([]);
});

it('leaves a message to the bot to its mention event, and notes that a person spoke in the thread', async () => {
  const text = `<@${BOT}> <@${AARON}> look at #12544`;
  await send(reply({ text }));
  on.note = failing;
  for (const other of ['<!here>', '<!subteam^S0TEAM0001>'])
    expect(await send(reply({ text: other }))).toBe(200);
  await send(post({ text }));
  expect(calls).toEqual(
    Array(3).fill(['note', thread(ROOT_TS), REPLY_TS, SENDER]),
  );
  expect(rows).toEqual([]);
});

it("never wakes someone else's agent from a shared channel, without the membership scopes, or when nobody fits", async () => {
  Object.assign(on, {
    interests: () => Promise.resolve([worksOnIt(AARON)]),
    route: () => Promise.resolve({ kind: 'none' }),
  });
  const tagged = { text: `<@${AARON}> look` };
  const topic = { text: QUESTION };
  for (const is_ext_shared_channel of [true, undefined, 'false'])
    for (const payload of [post(tagged), post(topic), reply()])
      await send({ ...payload, is_ext_shared_channel });
  expect(calls).toEqual(
    Array(3).fill([
      'route',
      expect.objectContaining({ ambientAllowed: false }),
    ]),
  );
  calls = [];
  installs.set(
    `${TEAM}/${APP}`,
    install(['app_mentions:read', 'channels:read']),
  );
  await send(post(tagged));
  await send(post(topic));
  expect(calls).toEqual([]);

  installs.set(`${TEAM}/${APP}`, install(['channels:read', 'groups:read']));
  on.linked = () => Promise.resolve([]);
  await send(post(tagged));
  await send(post({ text: 'lunch at noon anyone?' }));
  on.members = () =>
    Promise.resolve({ kind: 'fresh', members: new Set([BEA]) });
  await send(post(topic));
  on.interests = failing;
  expect(await send(post(topic))).toBe(200);
  expect(calls.map(([name]) => name)).not.toContain('open');
  expect(rows).toEqual([]);
});

it('offers a topic to the best ten members of the channel, in an order a retry repeats', async () => {
  const people = Array.from({ length: 12 }, (_, i) => `U0PERSON${i + 10}`);
  const outsiders = people.map((person) => `${person}X`);
  on.interests = () =>
    Promise.resolve([
      ...people.map(worksOnIt),
      ...outsiders.map((person) =>
        interest(
          person,
          { text: '#12544', kind: 'id' },
          { text: 'main', kind: 'name' },
        ),
      ),
    ]);
  on.members = () =>
    Promise.resolve({ kind: 'fresh', members: new Set(people) });
  const payload = post({ text: QUESTION });
  await send(payload);
  const chosen = rows[0].ownerCandidates ?? [];
  expect(chosen).toHaveLength(10);
  expect(people).toEqual(expect.arrayContaining([...chosen]));
  rows = [];
  await send(payload);
  expect(rows[0].ownerCandidates).toEqual(chosen);
  on.members = failing;
  await send(post({ text: QUESTION }));
  expect(outsiders).toContain(rows[1].owner?.userId);
  const everyone = outsiders.map((person) => `<@${person}>`).join(' ');
  await send(post({ text: everyone }));
  expect(rows[2].ownerCandidates).toEqual(outsiders.slice(0, 10));
});

it("routes an untagged reply to the sender's live conversation, then to the agent that posted in the last 24 hours", () => {
  const at = (minutes: number): Date => new Date(minutes * 60_000);
  const route = (read: object, ambientAllowed = true): string =>
    slackThreadReplyRouteOf(
      {
        own: { open: null, anchor: null },
        ambientOwner: { userId: AARON, teamId: null },
        ambientAnchor: at(0),
        threadStopped: false,
        ...read,
      },
      { eventTime: at(24 * 60), ambientAllowed },
    ).kind;
  const own = { open: true, anchor: at(0) };
  expect(route({ own, threadStopped: true })).toBe('follow_up');
  expect(route({ own: { ...own, anchor: at(-1) } })).toBe('ambient');
  expect(route({ own: { ...own, open: false } })).toBe('ambient');
  expect(route({ ambientAnchor: at(-0.1) })).toBe('none');
  expect(route({ threadStopped: true })).toBe('none');
  expect(route({ ambientOwner: null })).toBe('none');
  expect(route({}, false)).toBe('none');
});

it('stops a conversation on a ✋ on a reply of the bot, or one Slack names no author for', async () => {
  for (const reaction of ['raised_hand', 'hand', 'raised_hand::skin-tone-3'])
    await send(hand({ reaction }));
  await send(hand({ item_user: undefined }));
  expect(calls).toEqual(
    Array(4).fill([
      'stop',
      {
        ...channel,
        replyTs: REPLY_TS,
        reactorUserId: SENDER,
        eventTime: clock,
        now: clock,
      },
    ]),
  );
  expect(rows).toEqual([]);
});

it('does nothing for a workspace that is switched off, unknown or disconnected', async () => {
  const everyKind = async (): Promise<void> => {
    for (const payload of [
      mention(),
      reply(),
      reply({ text: `<@${AARON}>` }),
      post({ text: QUESTION }),
      dm(),
      hand(),
    ])
      expect(await send(payload)).toBe(200);
  };
  on.flag = (team) => Promise.resolve(team !== TEAM);
  await everyKind();
  on.flag = failing;
  await everyKind();
  jest.useFakeTimers();
  on.flag = () => new Promise(() => undefined);
  const unanswered = send(mention());
  await jest.advanceTimersByTimeAsync(500);
  expect(await unanswered).toBe(200);
  on = outside();
  installs.set(`${TEAM}/${APP}`, { ...install([]), disabledAt: clock });
  await everyKind();
  installs.clear();
  await everyKind();
  expect(rows).toEqual([]);
  expect(calls).toEqual([]);
});

it('asks Slack to retry when something it needs is down', async () => {
  const tagged = post({ text: `<@${AARON}>` });
  const topic = post({ text: QUESTION });
  const cases: [keyof ReturnType<typeof outside>, Fields[]][] = [
    ['installRead', [mention()]],
    ['insert', [mention(), reply(), tagged, topic, dm()]],
    ['route', [reply()]],
    ['stop', [hand()]],
    ['linked', [tagged]],
    ['open', [tagged, topic]],
    ['member', [member('member_left_channel')]],
  ];
  for (const [part, payloads] of cases) {
    on = {
      ...outside(),
      interests: () => Promise.resolve([worksOnIt(AARON)]),
      [part]: failing,
    };
    for (const payload of payloads)
      expect([part, await send(payload)]).toEqual([part, 500]);
  }
  expect(rows).toEqual([]);
  expect(jobs).toEqual([]);
});

it('keeps the channel member list current, even while switched off', async () => {
  on.flag = () => Promise.resolve(false);
  const event_time = seconds() - 30;
  await send(member('member_joined_channel'));
  await send(member('member_left_channel', {}, { event_time }));
  await send(member('member_left_channel', { user: 7 }));
  await send(member('member_left_channel', {}, { event_time: 'yesterday' }));
  await send(member('member_joined_channel', { user: BOT }));
  expect(calls).toEqual([
    ['joined', channel, AARON, clock],
    ['left', channel, AARON, new Date(event_time * 1000)],
    ['invalidated', channel],
  ]);
});

it('disconnects a workspace that uninstalls the app or revokes the bot token', async () => {
  on.flag = () => Promise.resolve(false);
  const reason = (team: string): unknown =>
    installs.get(`${team}/${APP}`)?.reason;
  const revoked = (tokens: Fields): Fields =>
    envelope({ type: 'tokens_revoked', tokens });
  await send(revoked({ oauth: [SENDER] }));
  await send(revoked({ bot: ['U0OTHERBOT'] }));
  expect(reason(TEAM)).toBeUndefined();
  await send(revoked({ bot: [BOT] }));
  expect(reason(TEAM)).toBe('tokens_revoked');
  await send(envelope({ type: 'app_uninstalled' }, { team_id: TEAM_B }));
  expect(reason(TEAM_B)).toBe('app_uninstalled');
  const unknown = { team_id: 'T0UNKNOWN1' };
  expect(await send(envelope({ type: 'app_uninstalled' }, unknown))).toBe(200);
});

it('delivers a message whose publish failed, stalled or went unrecorded on a later sweep, once', async () => {
  on.publish = (job) =>
    Promise.resolve({ status: 'failed', eventId: job.eventId });
  const payload = mention();
  expect(await send(payload)).toBe(200);
  on = outside();
  await send(payload);
  expect(jobs).toEqual([]);
  advance(10_000);
  expect((await sweep()).republished).toBe(0);
  advance(21_000);
  expect((await sweep(false)).republished).toBe(0);
  const both = await Promise.all([sweep(), sweep()]);
  expect(both[0].republished + both[1].republished).toBe(1);
  advance(HOUR / 2);
  await sweep();
  expect(jobs).toHaveLength(1);

  on.stamp = failing;
  expect(await send(mention())).toBe(200);
  on = outside();
  jest.useFakeTimers();
  let late = (): void => undefined;
  on.publish = (job) =>
    new Promise((resolve) => {
      late = () =>
        resolve({ status: 'published', eventId: job.eventId, messageId: 'l' });
    });
  const stalled = send(mention());
  await jest.advanceTimersByTimeAsync(1_500);
  expect(await stalled).toBe(200);
  expect(lastOutcome()).toBe('publish_deferred');
  late();
  await jest.advanceTimersByTimeAsync(0);
  on = outside();
  advance(31_000);
  expect((await sweep()).republished).toBe(1);
  expect(rows).toHaveLength(3);
  expect(jobs.at(-1)?.eventId).toBe(rows[1].eventId);
});

it('gives up on a message after an hour, forgets its text after a day and the rest after a week', async () => {
  on.publish = failing;
  await send(mention());
  on = outside();
  advance(HOUR + 1);
  expect(await sweep()).toMatchObject({ abandoned: 1, republished: 0 });
  expect(rows[0].textEnc).not.toBeNull();
  advance(23 * HOUR);
  expect(await sweep()).toMatchObject({ cleared: 1, deleted: 0 });
  expect(rows[0].textEnc).toBeNull();
  advance(6 * 24 * HOUR);
  expect((await sweep()).deleted).toBe(1);
  expect(jobs).toEqual([]);
});

describe('workspaces handed over to staging', () => {
  let forwarded: Request[];
  let staging: (request: Request) => Promise<Response>;
  let forwarder: SlackEventForwarder;
  const answer = (status: number) => () =>
    Promise.resolve(
      new Response('staging-sentinel body', {
        status,
        headers: { 'set-cookie': 'a=b' },
      }),
    );
  const theirs = (fields?: Fields, outer?: Fields): Fields =>
    mention(fields, { team_id: TEAM_FWD, ...outer });
  const handOver = (
    payload: unknown = theirs(),
    headers: Headers = {},
  ): Promise<Response> => receive(payload, headers, { forwarder });
  const connect = (timeoutMs?: number): SlackEventForwarder =>
    createSlackEventForwarder({
      now: () => clock,
      timeoutMs,
      fetch: (input, init) => {
        expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
        const sent = new Request(input, init);
        forwarded.push(sent.clone());
        return staging(sent);
      },
    });

  beforeEach(() => {
    forwarded = [];
    staging = answer(200);
    forwarder = connect();
  });

  it('passes the exact signed bytes on, so staging can verify and record them, and keeps nothing here', async () => {
    const flag = jest.fn(on.flag);
    const installRead = jest.fn(done);
    Object.assign(on, { flag, installRead });
    const body = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...Buffer.from(JSON.stringify(theirs({ text: 'héllo ✋ 日本 🚀' }))),
    ]);
    const incoming = {
      cookie: 'session=sentinel',
      authorization: 'Bearer sentinel',
      'x-forwarded-for': '203.0.113.9',
      'x-slack-retry-num': '2',
      'x-slack-retry-reason': 'http_timeout',
    };
    expect((await handOver(body, incoming)).status).toBe(200);
    expect(forwarded[0].url).toBe(STAGING);
    expect(forwarded[0].method).toBe('POST');
    expect(Object.fromEntries(forwarded[0].headers)).toEqual({
      'content-type': 'application/json',
      'x-canopy-slack-forwarded': '1',
      'x-slack-request-timestamp': String(seconds()),
      'x-slack-retry-num': '2',
      'x-slack-retry-reason': 'http_timeout',
      'x-slack-signature': sign(body),
    });
    expect(Buffer.from(await forwarded[0].arrayBuffer())).toEqual(
      Buffer.from(body),
    );
    await handOver(theirs(), {
      'x-slack-retry-num': '123',
      'x-slack-retry-reason': 'Bad Reason!',
    });
    expect([...forwarded[1].headers.keys()].join()).not.toContain('retry');
    await handOver(
      envelope({ type: 'app_uninstalled' }, { team_id: TEAM_FWD }),
    );
    await handOver({ type: 'app_rate_limited', team_id: TEAM_FWD });
    expect(forwarded).toHaveLength(4);
    expect(installs.get(`${TEAM_FWD}/${APP}`)?.disabledAt).toBeNull();
    expect(rows).toEqual([]);
    expect(jobs).toEqual([]);
    expect(flag).not.toHaveBeenCalled();
    expect(installRead).not.toHaveBeenCalled();

    on = outside();
    staging = (sent) => {
      delete process.env.SLACK_EVENTS_FORWARD_TEAM_IDS;
      return receiveSlackEvent(sent, deps());
    };
    await handOver();
    expect(rows).toMatchObject([{ teamId: TEAM_FWD }]);
  });

  it('handles other workspaces and the URL check here, and never forwards in a loop', async () => {
    expect((await handOver(mention())).status).toBe(200);
    expect(rows).toHaveLength(1);
    const check = await handOver({
      type: 'url_verification',
      challenge: CHALLENGE,
      team_id: TEAM_FWD,
    });
    expect(await check.json()).toEqual({ challenge: CHALLENGE });
    for (const team_id of [undefined, 42, 'not-a-team'])
      expect((await handOver(theirs({}, { team_id }))).status).toBe(200);
    for (const marker of ['1', ''])
      expect(
        (await handOver(theirs(), { 'x-canopy-slack-forwarded': marker }))
          .status,
      ).toBe(200);
    process.env.SLACK_EVENTS_FORWARD_URL = 'http://staging-sentinel.test/';
    expect((await handOver()).status).toBe(200);
    expect(forwarded).toEqual([]);
    expect(rows).toHaveLength(1);
  });

  it.each<[string, () => Promise<Response>, number, number | undefined]>([
    ['accepts', answer(202), 200, 202],
    ['refuses', answer(401), 401, 401],
    ['fails', answer(500), 500, 500],
    ['redirects', answer(302), 503, 302],
    [
      'cannot be reached',
      () => Promise.reject(new TypeError('failed')),
      503,
      undefined,
    ],
  ])(
    'tells Slack so when staging %s, and nothing of what staging said',
    async (_what, reaction, status, logged) => {
      staging = reaction;
      const response = await handOver();
      expect(response.status).toBe(status);
      expect(lastOutcome()).toBe(
        status === 200
          ? 'forwarded'
          : `forward_failed:${status === 503 ? 'unreachable' : status}`,
      );
      expect(lastLogged('forwardStatus')).toBe(logged);
      expect(await response.text()).toBe('');
      expect(response.headers.has('set-cookie')).toBe(false);
    },
  );

  it('stops waiting for a staging that hangs', async () => {
    forwarder = connect(20);
    staging = (sent) =>
      new Promise((_resolve, reject) => {
        sent.signal.addEventListener('abort', () => reject(sent.signal.reason));
      });
    expect((await handOver()).status).toBe(503);
    expect(lastOutcome()).toBe('forward_failed:timeout');
  });

  it('stops asking Slack to retry once staging has failed for 10 minutes, until it recovers', async () => {
    const minute = 60_000;
    const after = async (ms: number, status: number): Promise<number> => {
      advance(ms);
      staging = answer(status);
      return (await handOver()).status;
    };
    expect(await after(0, 503)).toBe(503);
    expect(await after(minute, 200)).toBe(200);
    expect(await after(10 * minute, 401)).toBe(401);
    expect(await after(10 * minute - 1, 503)).toBe(503);
    expect(await after(1, 503)).toBe(200);
    expect(lastOutcome()).toBe('forward_dropped');
    expect(logs).toContainEqual([
      'Slack event forward breaker opened',
      { failingForMs: 10 * minute },
    ]);
    expect(await after(minute, 503)).toBe(200);
    expect(forwarded).toHaveLength(6);
    expect(await after(0, 200)).toBe(200);
    expect(await after(0, 503)).toBe(503);
  });

  it('forwards only to an exact https events URL, for valid workspace ids', () => {
    const config = (url: string | undefined, teams = TEAM_FWD) =>
      readSlackEventsForwardConfig({
        SLACK_EVENTS_FORWARD_TEAM_IDS: teams,
        SLACK_EVENTS_FORWARD_URL: url,
      });
    const events = 'https://a.example.test/agent/v1/slack/events';
    for (const url of [
      undefined,
      '',
      'not a url',
      events.replace('https', 'http'),
      `${events}?`,
      `${events}?x=1`,
      `${events}#x`,
      `${events}/`,
      'https://a.example.test/agent/v1/slack/other',
      events.replace('a.', 'u:p@a.'),
      events.replace('a.', 'u@a.'),
    ])
      expect([url, config(url)]).toEqual([url, null]);
    for (const path of ['/api/v1/slack/events', '/agent/v1/slack/events'])
      expect(
        config(
          ` https://H.example.test:443${path} `,
          ` ${TEAM_FWD} ,, ${TEAM_B},U0TESTUSR1,t0lower01`,
        ),
      ).toEqual({
        url: `https://h.example.test${path}`,
        teamIds: new Set([TEAM_FWD, TEAM_B]),
      });
    expect(config(STAGING, 'U0ONLYUSR1, ,')).toBeNull();
  });
});
