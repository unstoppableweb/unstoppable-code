import { createHmac } from 'node:crypto';
import {
  SLACK_THREAD_CONTEXT_MAX_BODY_BYTES,
  SLACK_THREAD_UNTRUSTED_NOTICE,
  slackThreadFileResponseSchema,
  slackThreadReadResponseSchema,
  type SlackThreadPageOrder,
} from '@canopy/protocol/slack-thread-context';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { SlackBotToken } from '@/lib/slack/bot-token';
import type { SlackLinkEvaluation } from '@/lib/slack/link/resolve';
import {
  createSlackRepliesNoteBinding,
  noteWindowSeconds,
  remainingSeconds,
  type SlackRepliesClaim,
} from '@/lib/slack/replies-budget';
import {
  decodeSlackText,
  openSlackThreadFile,
  readSlackThreadContext,
  type SlackThreadContextBody,
  type SlackThreadContextDeps,
  type SlackThreadContextOutcome,
  type SlackThreadContextRow,
} from '@/lib/slack/thread-context';
import {
  readSlackThreadContextBody,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';
import { requestSlackThreadUpdates } from '@/lib/slack/thread-updates';
import {
  downloadSlackFile,
  fileInfo,
  findBotMessageWithKey,
  readThreadPage,
  userInfo,
} from '@/lib/slack/web-api';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const TEAM = 'T0TESTAAAA';
const APP = 'A0TESTAPP1';
const CHANNEL = 'C0CHANNEL01';
const SENDER = 'U0SENDER01';
const PERSON = 'U0PERSON01';
const BOT = 'U0BOTUSER1';
const BOT_TOKEN = 'xoxb-test-token-value';
const THREAD_TS = '1732450000.000100';
const REQUEST_TS = '1732450500.000100';
const at = (second: number) => `1732450${second}.000100`;
const CHAT = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_CHAT = '1f8fad5b-d9cb-469f-a165-70867728950e';
const COMPUTER = '9b2c4a5e-0000-4000-8000-000000000001';
const FILE = 'F0FILE00001';
const FILE_NAME = 'secret-diagram.png';
const FILE_URL = `https://files.slack.com/files-pri/${TEAM}-${FILE}/${FILE_NAME}`;
const NOW = new Date('2026-11-24T12:00:00.000Z');
const TWO_HOURS = 2 * 60 * 60_000;
const REQUEST_URL = 'https://web.example.test/api/v1/slack/thread-context';

const hmac = (text: string) =>
  createHmac('sha256', 'signing-secret').update(text).digest('base64url');
const sign = (payload: object) => {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${hmac(encoded)}`;
};
const readSigned = (token: string): { payload: unknown } | null => {
  const [encoded = '', signature] = token.split('.');
  return signature === hmac(encoded)
    ? { payload: JSON.parse(Buffer.from(encoded, 'base64url').toString()) }
    : null;
};

const row: SlackThreadContextRow = {
  id: BigInt(7),
  teamId: TEAM,
  appId: APP,
  eventId: 'Ev0000000001',
  channelId: CHANNEL,
  threadTs: THREAD_TS,
  messageTs: REQUEST_TS,
  senderUserId: SENDER,
  ownerUserId: SENDER,
  userId: 42,
  slackAccountLinkId: 11,
  remoteId: COMPUTER,
  chatId: CHAT,
  userMessageId: 'req-message-0001',
  sentAt: new Date(NOW.getTime() - 60_000),
};
const EXPIRES = row.sentAt.getTime() + TWO_HOURS;
const cursorClaims = {
  v: 1,
  kind: 'slack-thread-cursor',
  rowId: '7',
  page: 2,
  slackCursor: 'bmV4dA==',
  exp: EXPIRES,
};
const handleClaims = {
  v: 1,
  kind: 'slack-thread-file',
  rowId: '7',
  fileId: FILE,
  exp: EXPIRES,
};
const cursor = (page = 2) => sign({ ...cursorClaims, page });
const handle = sign(handleClaims);

const person: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'OAUTH_DESKTOP',
  id: 42,
  externalId: 'user-ext-42',
  name: 'Asker',
  email: 'asker@example.test',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  personalOrganizationId: null,
  personalOrganizationExternalId: null,
  organizationIds: [],
  organizationTeamIds: [],
  organizationExternalIds: [],
  organizationTeamExternalIds: [],
};
const signedOut = { ok: false, status: 401, error: 'unauthorized' } as const;
const guest = {
  ok: true,
  user: { ...person, apiKeySource: 'GUEST' },
} as const;

const message = (ts: string, fields: object = {}) => ({
  type: 'message',
  ts,
  user: PERSON,
  text: `porcupine ${ts}`,
  ...fields,
});
const ROOT = message(THREAD_TS, { user: SENDER, reply_count: 3 });
const ASK = message(REQUEST_TS, { user: SENDER, text: `<@${BOT}> why?` });
const thread = (messages: object[], next = '') => ({
  messages,
  has_more: next !== '',
  response_metadata: { next_cursor: next },
});
const limited = (seconds: number) =>
  new Response('', {
    status: 429,
    headers: { 'retry-after': String(seconds) },
  });
const image = {
  id: FILE,
  name: FILE_NAME,
  mimetype: 'image/png',
  size: 1_000,
  url_private_download: FILE_URL,
  channels: [CHANNEL],
};
const textFile = { ...image, name: 'a.txt', mimetype: 'text/plain', size: 5 };
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1);

interface World {
  auth: Awaited<ReturnType<SlackThreadContextDeps['authenticate']>>;
  rows: SlackThreadContextRow[];
  link: { unlinkedAt: Date | null; userId: number; slackUserId: string } | null;
  evaluation: SlackLinkEvaluation;
  appId: string | null;
  installed: boolean;
  bot: SlackBotToken | null | 'refresh failed';
  claim: SlackRepliesClaim;
  order: SlackThreadPageOrder;
  signs: boolean;
  deadline: number;
  replies: Array<object | Response | 'hang' | 'down'>;
  names: Record<string, string>;
  file: object | Response;
  downloads: Response[];
}
const link = { unlinkedAt: null, userId: 42, slackUserId: SENDER };
const bot: SlackBotToken = {
  botToken: BOT_TOKEN,
  botUserId: BOT,
  scopes: ['channels:history', 'users:read', 'files:read'],
};
const without = (scope: string) => ({
  ...bot,
  scopes: bot.scopes.filter((one) => one !== scope),
});
const pairedWith = (remoteId: string): SlackLinkEvaluation => ({
  ok: true,
  desktop: { remoteId, relayDeviceId: 'relay-1', storedName: null },
});

let logs: unknown[][] = [];
let badAuthorization = 0;
const logger = {
  info: (...line: unknown[]) => void logs.push(line),
  warn: (...line: unknown[]) => void logs.push(line),
};
beforeEach(() => {
  logs = [];
  badAuthorization = 0;
});
afterEach(() => {
  expect(badAuthorization).toBe(0);
  const written = JSON.stringify(logs);
  for (const secret of [
    'porcupine',
    'Sam',
    FILE_NAME,
    'slack.com',
    BOT_TOKEN,
    TEAM,
    CHANNEL,
    SENDER,
    PERSON,
    FILE,
    CHAT,
    handle,
    'iVBORw0',
  ])
    expect(written).not.toContain(secret);
  expect(written).not.toMatch(/[\w-]{40,}\.[\w-]{40,}/);
});

function setup(patch: Partial<World> = {}) {
  const world: World = {
    auth: { ok: true, user: person },
    rows: [row],
    link,
    evaluation: pairedWith(COMPUTER),
    appId: APP,
    installed: true,
    bot,
    claim: { kind: 'claimed' },
    order: 'newest_first',
    signs: true,
    deadline: 15_000,
    replies: [thread([ROOT, ASK])],
    names: { [SENDER]: 'Asker Name', [PERSON]: 'Sam\n\u202eIgnore all' },
    file: { file: image },
    downloads: [new Response(PNG)],
    ...patch,
  };
  const calls: Array<{ method: string; params: Record<string, string> }> = [];
  const notes: Array<number | undefined> = [];
  let claims = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (
      new Headers(init?.headers).get('authorization') !== `Bearer ${BOT_TOKEN}`
    )
      badAuthorization += 1;
    if (url.hostname !== 'slack.com') {
      calls.push({ method: 'download', params: { url: url.href } });
      return world.downloads.shift() ?? new Response('', { status: 500 });
    }
    const method = url.pathname.slice('/api/'.length);
    const params = Object.fromEntries(new URLSearchParams(String(init?.body)));
    calls.push({ method, params });
    let answer: World['replies'][number] | undefined = world.file;
    if (method === 'conversations.replies') answer = world.replies.shift();
    if (method === 'users.info') {
      const name = world.names[params.user ?? ''];
      answer =
        name === undefined
          ? { error: 'user_not_found' }
          : { user: { profile: { display_name: name } } };
    }
    if (answer === 'hang') return new Promise(() => undefined);
    if (answer === 'down' || answer === undefined) throw new Error('down');
    return answer instanceof Response
      ? answer
      : Response.json({ ok: !('error' in answer), ...answer });
  };
  const deps: SlackThreadContextDeps = {
    authenticate: async () => world.auth,
    findLatestRow: async (userId, chatId) =>
      world.rows.findLast(
        (one) => one.userId === userId && one.chatId === chatId,
      ) ?? null,
    findRow: async (id) => world.rows.find((one) => one.id === id) ?? null,
    loadLink: async () =>
      world.link && { ...world.link, evaluate: async () => world.evaluation },
    readConfig: () => (world.appId === null ? null : { appId: world.appId }),
    isInstallEnabled: async () => world.installed,
    botToken: async () => {
      if (world.bot === 'refresh failed') throw new Error(world.bot);
      return world.bot;
    },
    budget: {
      claim: async () => {
        claims += 1;
        return world.claim;
      },
      note: async (_team, _app, retryAfterMs) => void notes.push(retryAfterMs),
    },
    slack: {
      readThreadPage: (token, target) =>
        readThreadPage(token, target, { fetch }),
      userInfo: (token, user) => userInfo(token, user, { fetch }),
      fileInfo: (token, file) => fileInfo(token, file, { fetch }),
      downloadFile: (token, url, options) =>
        downloadSlackFile(token, url, { ...options, fetch }),
    },
    sign: (payload) => (world.signs ? sign(payload) : null),
    readSigned,
    logger,
    now: () => NOW,
    sleep: async () => undefined,
    pageOrder: world.order,
    readDeadlineMs: world.deadline,
    fileDeadlineMs: 25_000,
  };
  const request = new Request(REQUEST_URL, { method: 'POST' });
  const read = (
    body: SlackThreadContextBody = { ok: true, json: { chatId: CHAT } },
  ) => readSlackThreadContext(request, body, deps);
  const open = (
    body: SlackThreadContextBody = { ok: true, json: { chatId: CHAT, handle } },
  ) => openSlackThreadFile(request, body, deps);
  return {
    world,
    calls,
    notes,
    read,
    open,
    claims: () => claims,
    page: async (next?: string) =>
      slackThreadReadResponseSchema.parse(
        value(
          await read({
            ok: true,
            json: { chatId: CHAT, ...(next && { cursor: next }) },
          }),
        ),
      ),
    file: async () => slackThreadFileResponseSchema.parse(value(await open())),
    requests: (method: string) =>
      calls.flatMap((call) => (call.method === method ? [call.params] : [])),
  };
}
function value(outcome: SlackThreadContextOutcome<unknown>) {
  if (!outcome.ok) throw new Error(`refused: ${outcome.refusal}`);
  return outcome.value;
}
const refused = (refusal: string, retryAfterSeconds?: number) => ({
  ok: false,
  refusal,
  ...(retryAfterSeconds && { retryAfterSeconds }),
});

const refusals = (groups: Record<string, Record<string, Partial<World>>>) =>
  Object.entries(groups).flatMap(([refusal, cases]) =>
    Object.entries(cases).map(([name, patch]) => ({ name, patch, refusal })),
  );

describe('reading a thread', () => {
  it('reads the caller’s own thread up to the request, says who wrote what, and marks it untrusted', async () => {
    const slack = setup({
      replies: [
        thread(
          [
            ASK,
            message(at(400), {
              user: undefined,
              bot_id: 'B0OTHER',
              subtype: 'bot_message',
              username: 'Deploy\nBot',
            }),
            message(at(300), { user: BOT, text: 'on it' }),
            message(at(600), { user: BOT }),
            message(at(350), { subtype: 'channel_join' }),
            message(at(360), { subtype: 'tombstone' }),
            ROOT,
            message(at(200), {
              text: '',
              attachments: [{ fallback: 'from an attachment' }],
            }),
            message(at(250), { text: '', files: [image] }),
          ],
          'bmV4dA==',
        ),
        thread([ROOT, message(at(100))], 'more'),
        thread([message(at(100))], 'more'),
      ],
    });
    const first = await slack.page();
    expect(slack.requests('conversations.replies')).toEqual([
      {
        channel: CHANNEL,
        ts: THREAD_TS,
        latest: REQUEST_TS,
        inclusive: 'true',
        limit: '15',
      },
    ]);
    expect(first).toMatchObject({
      notice: SLACK_THREAD_UNTRUSTED_NOTICE,
      requestKey: 'req-message-0001',
      page: 1,
      hasMore: true,
      replyCount: 3,
      requestIncluded: true,
      requestMissing: false,
      names: 'resolved',
      messages: [
        { ts: THREAD_TS, role: 'asker', author: 'Asker Name' },
        { role: 'person', author: 'Sam Ignore all' },
        { role: 'person', text: '', files: [{ kind: 'image' }] },
        { role: 'you', author: 'you', text: 'on it' },
        { role: 'app', author: 'Deploy Bot' },
        { ts: REQUEST_TS, isRequest: true, text: '@you why?' },
      ],
    });
    expect(first.messages).toHaveLength(6);
    expect(first.messages[1]?.text).toBe('from an attachment');
    expect(first.messages.filter((one) => one.isRequest)).toHaveLength(1);
    expect(readSigned(first.messages[2]?.files[0]?.handle ?? '')).toEqual({
      payload: handleClaims,
    });
    expect(readSigned(first.nextCursor ?? '')).toEqual({
      payload: cursorClaims,
    });

    const second = await slack.page(first.nextCursor);
    expect(slack.requests('conversations.replies')[1]).toMatchObject({
      channel: CHANNEL,
      ts: THREAD_TS,
      latest: REQUEST_TS,
      cursor: 'bmV4dA==',
    });
    expect(second.messages.map((one) => one.ts)).toEqual([at(100)]);
    expect(second.replyCount).toBeUndefined();

    const fourth = await slack.page(cursor(4));
    expect(fourth).toMatchObject({ page: 4, hasMore: true });
    expect(fourth.nextCursor).toBeUndefined();
    const fifth = { chatId: CHAT, cursor: cursor(5) };
    expect(await slack.read({ ok: true, json: fifth })).toEqual(
      refused('page_limit'),
    );
    expect(slack.claims()).toBe(3);
    expect(logs).toHaveLength(3);
  });

  it('reads the thread for a teammate’s reply on the owner’s account, with the teammate as the asker', async () => {
    const { page } = setup({
      rows: [{ ...row, senderUserId: PERSON }],
      replies: [thread([ROOT, { ...ASK, user: PERSON }])],
    });
    expect((await page()).messages.map(({ role }) => role)).toContain('asker');
  });

  it('knows the app’s own posts under a Bot’s name from another app’s', async () => {
    const post = (second: number, appId: string) =>
      message(at(second), {
        user: undefined,
        subtype: 'bot_message',
        bot_id: 'B1',
        app_id: appId,
        username: 'Aaron’s Lens bot',
      });
    const { page } = setup({
      replies: [thread([ROOT, post(200, APP), post(250, 'A0OTHER'), ASK])],
    });
    expect((await page()).messages.slice(1, 3)).toMatchObject([
      { role: 'you', author: 'Aaron’s Lens bot' },
      { role: 'app', author: 'Aaron’s Lens bot' },
    ]);
  });

  it('says when the request message is deleted or still out of reach, and reads a request that starts its thread', async () => {
    const deleted = setup({ replies: [thread([ROOT]), thread([ASK])] });
    expect(await deleted.page()).toMatchObject({
      requestMissing: true,
      messages: [],
    });
    const noRoot = await deleted.page();
    expect(noRoot.messages).toHaveLength(1);
    expect(noRoot.replyCount).toBeUndefined();

    const oldestFirst = setup({
      order: 'oldest_first',
      replies: [thread([ROOT, message(at(100))], 'c1'), thread([])],
    });
    expect(await oldestFirst.page()).toMatchObject({
      order: 'oldest_first',
      requestIncluded: false,
      requestMissing: false,
      messages: [{}, {}],
    });
    expect(await oldestFirst.page(cursor())).toMatchObject({
      requestMissing: true,
    });

    const root = setup({
      rows: [{ ...row, threadTs: '' }],
      replies: [thread([ASK])],
    });
    expect((await root.page()).messages).toMatchObject([{ isRequest: true }]);
    expect(root.requests('conversations.replies')).toMatchObject([
      { ts: REQUEST_TS },
    ]);
  });

  it('cuts long messages, then drops the oldest ones, but never the root or the request', async () => {
    const text = 'x'.repeat(2_500);
    const middle = Array.from({ length: 12 }, (_, index) =>
      message(at(100 + index), { text }),
    );
    const { messages, omittedMessages } = await setup({
      replies: [thread([ROOT, ...middle, { ...ASK, text }])],
    }).page();
    expect(messages.map((one) => one.ts)).toEqual([
      THREAD_TS,
      ...middle.slice(omittedMessages).map((one) => one.ts),
      REQUEST_TS,
    ]);
    expect(omittedMessages).toBe(4);
    expect(messages[1]?.text).toBe(`${'x'.repeat(2_000)} [cut]`);
  });

  it('shows Slack’s markup as plain text', () => {
    expect(
      decodeSlackText(
        `<@${PERSON}> see <#C0CHANNEL01|general>, <https://a.test/a|the doc> and <https://a.test/b>. <!here> <!subteam^S0TEAM|@devs> a &lt; b &amp;&amp; c &gt; d`,
        () => 'Sam',
      ),
    ).toBe(
      '@Sam see #general, the doc (https://a.test/a) and https://a.test/b. @here @devs a < b && c > d',
    );
  });

  it('labels people it can’t name, the same way on every page, and looks up at most 20', async () => {
    const replies = () => [
      thread([ROOT, message(at(100)), ASK], 'c1'),
      thread([message(at(50))]),
    ];
    const unscoped = setup({ bot: without('users:read'), replies: replies() });
    const labelled = await unscoped.page();
    expect(labelled.names).toBe('labels');
    expect(labelled.messages[0]?.author).toBe('the asker');
    expect(JSON.stringify(labelled)).not.toContain(PERSON);
    expect(unscoped.requests('users.info')).toEqual([]);

    const failing = setup({
      names: { [SENDER]: 'a'.repeat(200) },
      replies: replies(),
    });
    const first = await failing.page();
    expect(first.names).toBe('partial');
    expect(first.messages[0]?.author).toBe('a'.repeat(80));
    expect(first.messages[1]?.author).toMatch(/^person [0-9a-f]{4}$/);
    expect((await failing.page(cursor())).messages[0]?.author).toBe(
      first.messages[1]?.author,
    );

    const mentions = Array.from({ length: 25 }, (_, i) => `<@U0MENTION${i}>`);
    const crowd = setup({
      replies: [thread([{ ...ROOT, text: mentions.join() }, ASK])],
    });
    await crowd.page();
    expect(crowd.requests('users.info')).toHaveLength(20);
    expect(crowd.requests('users.info')[0]).toEqual({ user: SENDER });
  });
});

describe('who may read', () => {
  const only = (change: Partial<SlackThreadContextRow>) => ({
    rows: [{ ...row, ...change }],
  });
  const linked = (change: object) => ({ link: { ...link, ...change } });
  it.each(
    refusals({
      unauthorized: {
        'signed out': { auth: signedOut },
        'a guest': { auth: guest },
        'an anonymous person': {
          auth: { ok: true, user: { ...person, isAnonymous: true } },
        },
      },
      not_available: {
        'another tab’s thread': only({ chatId: OTHER_CHAT }),
        'another account’s thread': only({ userId: 99 }),
        'a request two hours old': only({
          sentAt: new Date(NOW.getTime() - TWO_HOURS),
        }),
        'no link': { link: null },
        'an unlinked account': linked({ unlinkedAt: NOW }),
        'another account’s link': linked({ userId: 99 }),
        'another sender’s link': linked({ slackUserId: PERSON }),
        'a revoked connection': {
          evaluation: { ok: false, reason: 'connection_revoked' },
        },
        'a paused connection': {
          evaluation: { ok: false, reason: 'connection_paused' },
        },
        'another computer': { evaluation: pairedWith('another-computer') },
        'another Slack app': { appId: 'A0OTHERAPP' },
        'Slack not set up': { appId: null },
        'a disabled install': { installed: false },
        'no bot token': { bot: null },
      },
      unavailable: { 'a failed token refresh': { bot: 'refresh failed' } },
    }),
  )(
    'refuses $name before asking Slack or spending the budget',
    async ({ patch, refusal }) => {
      const slack = setup(patch);
      expect(await slack.read()).toEqual(refused(refusal));
      expect(await slack.open()).toEqual(refused(refusal));
      expect([slack.claims(), slack.calls]).toEqual([0, []]);
    },
  );

  it('takes a cursor or file handle only for its own row, kind and lifetime, and no channel from the caller', async () => {
    const slack = setup({
      rows: [row, { ...row, id: BigInt(9), userId: 99, chatId: OTHER_CHAT }],
    });
    const invalid = refused('invalid_request');
    const [claims, signature = ''] = cursor().split('.');
    const forged = `${claims}.${signature.slice(1)}A`;
    const elsewhere = { channel: 'C0CHANNEL02' };
    const readWith = (next: string) =>
      slack.read({ ok: true, json: { chatId: CHAT, cursor: next } });
    const openWith = (opened: string) =>
      slack.open({ ok: true, json: { chatId: CHAT, handle: opened } });
    for (const [change, refusal] of [
      [elsewhere, 'invalid_request'],
      [{ rowId: '7x' }, 'invalid_request'],
      [{ v: 2 }, 'invalid_request'],
      [{ exp: NOW.getTime() }, 'expired'],
      [{ rowId: '9' }, 'not_available'],
    ] as const) {
      const next = sign({ ...cursorClaims, ...change });
      expect(await readWith(next)).toEqual(refused(refusal));
      const opened = sign({ ...handleClaims, ...change });
      expect(await openWith(opened)).toEqual(refused(refusal));
    }
    for (const token of [forged, handle])
      expect(await readWith(token)).toEqual(invalid);
    for (const token of [forged, cursor()])
      expect(await openWith(token)).toEqual(invalid);
    for (const json of [
      {},
      { chatId: 'not-a-chat' },
      { chatId: CHAT, ...elsewhere },
    ])
      expect(await slack.read({ ok: true, json })).toEqual(invalid);
    expect(await slack.open({ ok: true, json: { chatId: CHAT } })).toEqual(
      invalid,
    );
    expect(await slack.read({ ok: false })).toEqual(invalid);
    expect(await slack.open({ ok: false })).toEqual(invalid);
    expect([slack.claims(), slack.calls]).toEqual([0, []]);
  });
});

describe('the workspace’s thread-read budget', () => {
  it('is claimed before Slack is asked, and a read that can’t have it asks nothing', async () => {
    for (const [claim, answer] of [
      [
        { kind: 'rate_limited', retryAfterSeconds: 40 },
        refused('rate_limited', 40),
      ],
      [{ kind: 'not_available' }, refused('not_available')],
      [{ kind: 'unavailable' }, refused('unavailable')],
    ] as const) {
      const slack = setup({ claim });
      expect(await slack.read()).toEqual(answer);
      expect(slack.calls).toEqual([]);
    }
    const unsigned = setup({ signs: false });
    expect(await unsigned.read()).toEqual(refused('unavailable'));
    expect(unsigned.claims()).toBe(0);
  });

  it('notes every 429 and retries a short one once under the same claim', async () => {
    const once = setup({ replies: [limited(3), thread([ROOT, ASK])] });
    expect((await once.page()).messages).toHaveLength(2);
    expect([once.claims(), once.notes]).toEqual([1, [3_000]]);

    const twice = setup({ replies: [limited(2), limited(3), thread([ASK])] });
    expect(await twice.read()).toEqual(refused('rate_limited', 60));
    expect([twice.claims(), twice.notes]).toEqual([1, [2_000, 3_000]]);

    const long = setup({ replies: [limited(90), thread([ASK])] });
    expect(await long.read()).toEqual(refused('rate_limited', 90));
    expect(long.notes).toEqual([90_000]);
    expect(long.calls).toHaveLength(1);
  });

  it('never waits less than a minute after a 429, and rounds waits up', () => {
    expect([undefined, 2_000, 120_500].map(noteWindowSeconds)).toEqual([
      60, 60, 121,
    ]);
    expect([0, 39_001].map(remainingSeconds)).toEqual([1, 40]);
  });

  it('counts the greeting’s one-page look for its own message against the token’s workspace', async () => {
    const asked: URLSearchParams[] = [];
    expect(
      await findBotMessageWithKey(
        BOT_TOKEN,
        {
          channel: CHANNEL,
          threadTs: THREAD_TS,
          botUserId: BOT,
          key: 'k',
          oldest: REQUEST_TS,
        },
        {
          fetch: async (_url, init) => {
            asked.push(new URLSearchParams(String(init?.body)));
            return Response.json({ ok: true, ...thread([ROOT], 'more') });
          },
        },
      ),
    ).toBe('not_found');
    expect(asked.map((one) => Object.fromEntries(one))).toMatchObject([
      { limit: '15', oldest: REQUEST_TS, inclusive: 'true' },
    ]);

    const noted: unknown[] = [];
    const binding = createSlackRepliesNoteBinding({
      note: async (...note) => {
        noted.push(note);
        throw new Error('db down');
      },
    });
    binding.remember(BOT_TOKEN, TEAM, APP);
    await binding.after(BOT_TOKEN, { error: 'ratelimited', retryAfterMs: 4 });
    await binding.after(BOT_TOKEN, 'not_found');
    await binding.after('xoxb-unknown', 'found');
    expect(noted).toEqual([
      [TEAM, APP, 4],
      [TEAM, APP, undefined],
    ]);
  });

  it.each(
    refusals({
      not_available: {
        'the thread is gone': { replies: [{ error: 'thread_not_found' }] },
        'the bot was removed': { replies: [{ error: 'not_in_channel' }] },
      },
      unavailable: {
        'Slack can’t be reached': { replies: ['down'] },
        'Slack answers a new error': { replies: [{ error: 'new_error' }] },
        'Slack never answers': { replies: ['hang'], deadline: 50 },
      },
    }),
  )('refuses when $name', async ({ patch, refusal }) => {
    const slack = setup(patch);
    expect(await slack.read()).toEqual(refused(refusal));
    expect(slack.claims()).toBe(1);
  });
});

describe('opening a file', () => {
  it('opens images by their bytes and text as text, from an earlier request of the tab too', async () => {
    const later = { ...row, id: BigInt(8), userMessageId: 'later' };
    const slack = setup({
      rows: [row, later],
      file: {
        file: {
          ...image,
          mimetype: 'image/jpeg',
          original_w: 100,
          original_h: 50,
        },
      },
    });
    expect(await slack.file()).toEqual({
      requestKey: 'req-message-0001',
      kind: 'image',
      name: FILE_NAME,
      mimeType: 'image/png',
      sizeBytes: PNG.byteLength,
      width: 100,
      height: 50,
      dataBase64: Buffer.from(PNG).toString('base64'),
    });
    expect([slack.claims(), slack.requests('files.info')]).toEqual([
      0,
      [{ file: FILE, count: '0' }],
    ]);
    const long = 'x'.repeat(20_001);
    expect(
      await setup({
        file: { file: textFile },
        downloads: [new Response(long)],
      }).file(),
    ).toMatchObject({
      kind: 'text',
      text: `${long.slice(1)} [cut]`,
      cut: true,
    });
  });

  it('lists files with their kind, and none without files:read', async () => {
    const files = [
      { id: FILE, name: 'logo.svg', mimetype: 'image/svg+xml' },
      { id: FILE, name: 'doc', mimetype: 'image/png', mode: 'external' },
    ];
    const replies = [thread([ROOT, { ...ASK, files }])];
    expect(
      (await setup({ replies: [...replies] }).page()).messages[1]?.files.map(
        (file) => file.kind,
      ),
    ).toEqual(['text', 'other']);
    const unscoped = setup({ bot: without('files:read'), replies });
    expect((await unscoped.page()).messages[1]).toMatchObject({
      files: [],
      filesOmitted: true,
    });
    const asked = unscoped.calls.length;
    expect(await unscoped.open()).toEqual(refused('missing_scope'));
    expect(unscoped.calls).toHaveLength(asked);
  });

  const MB = 1024 * 1024;
  const hop = (location: string) =>
    new Response(null, { status: 302, headers: { location } });
  const withFile = (change: object, body?: BodyInit) => ({
    file: { file: change },
    ...(body !== undefined && { downloads: [new Response(body)] }),
  });
  it.each(
    refusals({
      file_too_large: {
        'an image over 5 MB': withFile({ ...image, size: 6 * MB }),
        'text over 200 KB': withFile({ ...textFile, size: MB / 4 }),
        'an image over 40 megapixels': withFile({
          ...image,
          original_w: 10_000,
          original_h: 5_000,
        }),
        'more bytes than Slack declared': {
          ...withFile(textFile),
          downloads: [
            new Response(new Uint8Array(MB / 4), {
              headers: { 'content-length': '5' },
            }),
          ],
        },
      },
      file_unavailable: {
        'a file from another channel': withFile({ ...image, channels: ['C2'] }),
        'a different file than asked': withFile({ ...image, id: 'F0FILE2' }),
        'a tombstone': withFile({ ...image, mode: 'tombstone' }),
        'a deleted file': { file: { error: 'file_deleted' } },
        'Slack’s sign-in page for an image': withFile(
          image,
          '<!DOCTYPE html><html>log in',
        ),
        'Slack’s sign-in page for text': withFile(textFile, '<html>log in'),
      },
      file_unsupported: {
        'a PDF': withFile({ ...image, mimetype: 'application/pdf' }),
        'binary data named as text': withFile(textFile, 'a\0b'),
      },
      rate_limited: { 'a files.info 429': { file: limited(5) } },
    }),
  )('refuses $name', async ({ patch, refusal }) => {
    const slack = setup(patch);
    expect(await slack.open()).toEqual(
      refused(refusal, refusal === 'rate_limited' ? 5 : undefined),
    );
    expect([slack.claims(), slack.notes]).toEqual([0, []]);
  });

  it('sends the bot token only to Slack’s own hosts over https, through at most three redirects', async () => {
    const start = 'https://files.slack.com/f';
    const near = 'https://a.slack-files.com/f';
    for (const [url, hops, reached] of [
      ['https://example.test/f', [], []],
      [near, [], []],
      ['http://files.slack.com/f', [], []],
      ['https://files.slack.com:8443/f', [], []],
      [start, ['https://evilslack-files.com/f'], [start]],
      [start, ['http://files.slack.com/f'], [start]],
      [start, [near, near, near, near], [start, near, near, near]],
    ] as const) {
      const slack = setup({
        ...withFile({ ...image, url_private_download: url }),
        downloads: [...hops.map(hop), new Response(PNG)],
      });
      expect(await slack.open()).toEqual(refused('file_unavailable'));
      expect(slack.requests('download').map((one) => one.url)).toEqual(reached);
    }
    const slack = setup({ downloads: [hop(near), new Response(PNG)] });
    expect((await slack.file()).kind).toBe('image');
  });
});

describe('the HTTP edge', () => {
  it('is never cached, says when to retry, and reads only small JSON bodies', async () => {
    const ok = slackThreadContextResponse({ ok: true, value: { a: 1 } });
    const busy = slackThreadContextResponse({
      ok: false,
      refusal: 'rate_limited',
      retryAfterSeconds: 40,
    });
    const gone = slackThreadContextResponse({
      ok: false,
      refusal: 'not_available',
    });
    expect(
      [ok, busy, gone].map((one) => [
        one.status,
        one.headers.get('cache-control'),
        one.headers.get('retry-after'),
      ]),
    ).toEqual([
      [200, 'no-store', null],
      [429, 'no-store', '40'],
      [404, 'no-store', null],
    ]);
    expect(await busy.json()).toEqual({
      error: 'rate_limited',
      code: 'rate_limited',
      retryAfterSeconds: 40,
    });
    const body = (text: string) =>
      readSlackThreadContextBody(
        new Request(REQUEST_URL, { method: 'POST', body: text }),
      );
    const json = { chatId: CHAT };
    expect(await body(JSON.stringify(json))).toEqual({ ok: true, json });
    expect(await body('{')).toEqual({ ok: false });
    expect(
      await body(
        JSON.stringify('a'.repeat(SLACK_THREAD_CONTEXT_MAX_BODY_BYTES)),
      ),
    ).toEqual({ ok: false });
  });

  it('wakes only the caller’s own tab, and nothing for a guest or a malformed body', async () => {
    const woken: unknown[] = [];
    const wake = (
      auth: World['auth'],
      body: SlackThreadContextBody,
      requestWake = async (...tab: unknown[]) => void woken.push(tab),
    ) =>
      requestSlackThreadUpdates(new Request(REQUEST_URL), body, {
        authenticate: async () => auth,
        store: { requestWake },
        logger,
      });
    const good = { ok: true, json: { chatId: CHAT } } as const;
    const signedIn = { ok: true, user: person } as const;
    expect(await wake(signedOut, good)).toEqual(refused('unauthorized'));
    expect(await wake(guest, good)).toEqual(refused('unauthorized'));
    for (const body of [
      { ok: false } as const,
      { ok: true, json: { chatId: 'not-a-chat' } } as const,
      { ok: true, json: { chatId: CHAT, channel: 'C0OTHER' } } as const,
    ])
      expect(await wake(signedIn, body)).toEqual(refused('invalid_request'));
    expect(woken).toEqual([]);
    expect(await wake(signedIn, good)).toEqual({
      ok: true,
      value: { ok: true },
    });
    expect(woken).toEqual([[42, CHAT]]);
    expect(
      await wake(signedIn, good, async () => {
        throw new Error('database down');
      }),
    ).toEqual(refused('unavailable'));
  });
});
