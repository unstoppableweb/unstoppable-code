/**
 * Golden: Slack thread context (CAN-7749).
 *
 * Drives the two services behind `/api/v1/slack/thread-context{,/file}`
 * (`readSlackThreadContext`, `openSlackThreadFile`) with fake deps and parses
 * every answer with the shared protocol schema. Pins that:
 * - every read is pinned to the caller's own tab row: channel, `ts` and
 *   `latest` come from the row, never from a cursor, and another account's
 *   chat, a guest, a stale row, an unlinked or failing link, a different
 *   computer or a disabled install answer `not_available`;
 * - each refusal decided without Slack makes no Slack call and no claim;
 * - cursors and handles are signed, kind-checked, strictly shaped, pinned to
 *   their row, and expire with it;
 * - paging (15 a page, 4 pages, the thread's first message once, oldest to
 *   newest inside a page, both page orders behind the constant), the request
 *   message, text decoding and caps, names and their labels, file listing
 *   and scopes, the file open's guards, and the download's host guards;
 * - the shared budget: a held claim answers `rate_limited` with no Slack
 *   call, a 429 is noted and retried once only when short, `note` never
 *   shortens the wait and never fails its caller, and the greeting dedupe
 *   reads one page of 15;
 * - the HTTP helpers answer `no-store` everywhere and `Retry-After` on
 *   `rate_limited`;
 * - the thread-updates wake (`/api/v1/slack/thread-updates`, slack work
 *   tracking) refuses a guest or a missing key and a malformed body, wakes
 *   only the caller's own tab, answers `{ ok: true }` when nothing matched,
 *   and `unavailable` when the store fails;
 * - no log line carries text, names, file names, bytes, cursors, handles,
 *   URLs or Slack ids.
 * The Prisma adapters are outside jest's reach (the generated client is
 * mocked); the fakes stand in for them.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';
import {
  SLACK_THREAD_CONTEXT_MAX_BODY_BYTES,
  SLACK_THREAD_UNTRUSTED_NOTICE,
  slackThreadContextRefusalResponseSchema,
  slackThreadFileResponseSchema,
  slackThreadReadResponseSchema,
  type SlackThreadContextRefusal,
  type SlackThreadPageOrder,
} from '@canopy/protocol/slack-thread-context';
import { slackThreadUpdatesResponseSchema } from '@canopy/protocol/slack-thread-context';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  requestSlackThreadUpdates,
  type SlackThreadUpdatesDeps,
} from '@/lib/slack/thread-updates';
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
  sanitizeSlackName,
  type SlackThreadContextDeps,
  type SlackThreadContextOutcome,
  type SlackThreadContextRow,
} from '@/lib/slack/thread-context';
import {
  readSlackThreadContextBody,
  slackThreadContextRefusalResponse,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';
import {
  downloadSlackFile,
  findBotMessageWithKey,
  isSlackFileHost,
  type SlackApiResult,
  type SlackFileDownloadResult,
  type SlackThreadPageResult,
} from '@/lib/slack/web-api';

// The services take their stores as deps; the Prisma client is never used.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

// Made-up fixtures; never real Slack ids or secrets.
const TEAM = 'T0TESTAAAA';
const APP = 'A0TESTAPP1';
const CHANNEL = 'C0CHANNEL01';
const OTHER_CHANNEL = 'C0CHANNEL02';
const SENDER = 'U0SENDER01';
const PERSON = 'U0PERSON01';
const PERSON_2 = 'U0PERSON02';
const BOT = 'U0BOTUSER1';
const BOT_TOKEN = 'xoxb-test-token-value';
const THREAD_TS = '1732450000.000100';
const REQUEST_TS = '1732450500.000100';
const CHAT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_CHAT_ID = '1f8fad5b-d9cb-469f-a165-70867728950e';
const REMOTE_ID = '9b2c4a5e-0000-4000-8000-000000000001';
const USER_ID = 42;
const FILE_ID = 'F0FILE00001';
const SECRET = 'test-signing-secret';
const NOW = new Date('2026-11-24T12:00:00.000Z');
const SECRET_TEXT = 'the secret plan lives here';
const SECRET_NAME = 'Sam Secretname';
const SECRET_FILE_NAME = 'secret-diagram.png';
const FILE_URL = `https://files.slack.com/files-pri/${TEAM}-${FILE_ID}/${SECRET_FILE_NAME}`;

// --- signer ---------------------------------------------------------------

function hmac(encoded: string): string {
  return createHmac('sha256', SECRET).update(encoded).digest('base64url');
}

function sign(payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${hmac(encoded)}`;
}

function readSigned(token: string): { payload: unknown } | null {
  const [encoded, signature, extra] = token.split('.');
  if (!encoded || !signature || extra !== undefined) return null;
  const expected = Buffer.from(hmac(encoded));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    );
    return { payload };
  } catch {
    return null;
  }
}

function decodePayload(token: string): Record<string, unknown> {
  const read = readSigned(token);
  const payload = read?.payload;
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('not a signed token');
  }
  return Object.fromEntries(Object.entries(payload));
}

// --- fixtures -------------------------------------------------------------

function rowFixture(
  overrides: Partial<SlackThreadContextRow> = {},
): SlackThreadContextRow {
  return {
    id: BigInt(7),
    teamId: TEAM,
    appId: APP,
    eventId: 'Ev0000000001',
    channelId: CHANNEL,
    threadTs: THREAD_TS,
    messageTs: REQUEST_TS,
    senderUserId: SENDER,
    userId: USER_ID,
    slackAccountLinkId: 11,
    remoteId: REMOTE_ID,
    chatId: CHAT_ID,
    userMessageId: 'req-message-0001',
    sentAt: new Date(NOW.getTime() - 60_000),
    ...overrides,
  };
}

function apiUser(
  overrides: Partial<CurrentCanopyApiUser> = {},
): CurrentCanopyApiUser {
  return {
    apiKeyId: 1,
    apiKeySource: 'OAUTH_DESKTOP',
    id: USER_ID,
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
    ...overrides,
  };
}

function message(
  ts: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'message',
    ts,
    user: PERSON,
    text: `message ${ts}`,
    ...fields,
  };
}

const ROOT = message(THREAD_TS, {
  user: SENDER,
  text: 'root message',
  reply_count: 3,
  thread_ts: THREAD_TS,
});
const REQUEST = message(REQUEST_TS, {
  user: SENDER,
  text: `<@${BOT}> what does this say?`,
  thread_ts: THREAD_TS,
});

function page(
  messages: Record<string, unknown>[],
  hasMore = false,
  nextCursor = '',
): SlackThreadPageResult {
  return { ok: true, messages, hasMore, nextCursor };
}

// --- harness --------------------------------------------------------------

interface Harness {
  deps: SlackThreadContextDeps;
  rows: SlackThreadContextRow[];
  calls: { method: string; args: unknown }[];
  claims: number;
  notes: (number | undefined)[];
  logs: { message: string; fields: Record<string, unknown> }[];
  set(patch: Partial<HarnessState>): void;
}

interface HarnessState {
  auth: Awaited<ReturnType<SlackThreadContextDeps['authenticate']>>;
  link: {
    unlinkedAt: Date | null;
    userId: number;
    slackUserId: string;
  } | null;
  evaluation: SlackLinkEvaluation;
  config: { appId: string } | null;
  installEnabled: boolean;
  bot: SlackBotToken | null | 'throw';
  claim: SlackRepliesClaim[];
  pages: SlackThreadPageResult[];
  users: Record<string, SlackApiResult>;
  fileInfo: SlackApiResult;
  download: SlackFileDownloadResult;
  pageOrder: SlackThreadPageOrder;
  now: Date;
  signerOff: boolean;
  noteThrows: boolean;
  readDeadlineMs: number;
}

const ALL_SCOPES = [
  'app_mentions:read',
  'chat:write',
  'channels:history',
  'groups:history',
  'users:read',
  'files:read',
];

function okEvaluation(remoteId = REMOTE_ID): SlackLinkEvaluation {
  return {
    ok: true,
    desktop: { remoteId, relayDeviceId: 'relay-1', storedName: null },
  };
}

function userInfoOk(name: string): SlackApiResult {
  return {
    ok: true,
    body: { ok: true, user: { profile: { display_name: name } } },
  };
}

function harness(): Harness {
  const state: HarnessState = {
    auth: { ok: true, user: apiUser() },
    link: { unlinkedAt: null, userId: USER_ID, slackUserId: SENDER },
    evaluation: okEvaluation(),
    config: { appId: APP },
    installEnabled: true,
    bot: { botToken: BOT_TOKEN, botUserId: BOT, scopes: ALL_SCOPES },
    claim: [],
    pages: [],
    users: {
      [SENDER]: userInfoOk('Asker Name'),
      [PERSON]: userInfoOk(SECRET_NAME),
      [PERSON_2]: userInfoOk('Second Person'),
    },
    fileInfo: { ok: false, error: 'file_not_found' },
    download: { ok: false, error: 'http_error' },
    pageOrder: 'newest_first',
    now: NOW,
    signerOff: false,
    noteThrows: false,
    readDeadlineMs: 15_000,
  };
  const h: Harness = {
    rows: [rowFixture()],
    calls: [],
    claims: 0,
    notes: [],
    logs: [],
    set: (patch) => Object.assign(state, patch),
    deps: {
      authenticate: async () => state.auth,
      findLatestRow: async (userId, chatId) => {
        const matching = h.rows
          .filter((row) => row.userId === userId && row.chatId === chatId)
          .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime());
        return matching[0] ?? null;
      },
      findRow: async (id) => h.rows.find((row) => row.id === id) ?? null,
      loadLink: async () =>
        state.link === null
          ? null
          : { ...state.link, evaluate: async () => state.evaluation },
      readConfig: () => state.config,
      isInstallEnabled: async () => state.installEnabled,
      botToken: async () => {
        if (state.bot === 'throw') throw new Error('refresh failed');
        return state.bot;
      },
      budget: {
        claim: async () => {
          h.claims += 1;
          return state.claim.shift() ?? { kind: 'claimed' };
        },
        note: async (_teamId, _appId, retryAfterMs) => {
          h.notes.push(retryAfterMs);
        },
      },
      slack: {
        readThreadPage: async (token, target) => {
          h.calls.push({
            method: 'conversations.replies',
            args: { token, ...target },
          });
          return state.pages.shift() ?? page([]);
        },
        userInfo: async (token, user) => {
          h.calls.push({ method: 'users.info', args: { token, user } });
          return state.users[user] ?? { ok: false, error: 'user_not_found' };
        },
        fileInfo: async (token, file) => {
          h.calls.push({ method: 'files.info', args: { token, file } });
          return state.fileInfo;
        },
        downloadFile: async (token, url, options) => {
          h.calls.push({
            method: 'download',
            args: { token, url, maxBytes: options.maxBytes },
          });
          return state.download;
        },
      },
      sign: (payload) => (state.signerOff ? null : sign(payload)),
      readSigned,
      logger: {
        info: (msg, fields = {}) => h.logs.push({ message: msg, fields }),
        warn: (msg, fields = {}) => h.logs.push({ message: msg, fields }),
      },
      now: () => state.now,
      sleep: async () => undefined,
      get pageOrder() {
        return state.pageOrder;
      },
      get readDeadlineMs() {
        return state.readDeadlineMs;
      },
      fileDeadlineMs: 25_000,
    },
  };
  return h;
}

const REQUEST_OBJECT = new Request(
  'https://web.example.test/api/v1/slack/thread-context',
  {
    method: 'POST',
  },
);

function body(json: unknown): { ok: true; json: unknown } {
  return { ok: true, json };
}

async function read(
  h: Harness,
  json: unknown = { chatId: CHAT_ID },
): Promise<SlackThreadContextOutcome<unknown>> {
  return readSlackThreadContext(REQUEST_OBJECT, body(json), h.deps);
}

async function open(
  h: Harness,
  json: unknown,
): Promise<SlackThreadContextOutcome<unknown>> {
  return openSlackThreadFile(REQUEST_OBJECT, body(json), h.deps);
}

function okRead(outcome: SlackThreadContextOutcome<unknown>) {
  if (!outcome.ok) throw new Error(`refused: ${outcome.refusal}`);
  return slackThreadReadResponseSchema.parse(outcome.value);
}

function refusalOf(
  outcome: SlackThreadContextOutcome<unknown>,
): SlackThreadContextRefusal | 'ok' {
  return outcome.ok ? 'ok' : outcome.refusal;
}

function slackCalls(h: Harness): string[] {
  return h.calls.map((call) => call.method);
}

function handleFor(fileId = FILE_ID, row = rowFixture()): string {
  return sign({
    v: 1,
    kind: 'slack-thread-file',
    rowId: row.id.toString(),
    fileId,
    exp: row.sentAt.getTime() + 2 * 60 * 60_000,
  });
}

function cursorFor(pageIndex: number, row = rowFixture()): string {
  return sign({
    v: 1,
    kind: 'slack-thread-cursor',
    rowId: row.id.toString(),
    page: pageIndex,
    slackCursor: 'bmV4dF90czoxNzMyNDUwMTAw',
    exp: row.sentAt.getTime() + 2 * 60 * 60_000,
  });
}

// --- tests ----------------------------------------------------------------

describe('thread only', () => {
  it('reads the row’s channel and thread, bounded by the request message', async () => {
    const h = harness();
    h.set({ pages: [page([ROOT, REQUEST])] });
    const result = okRead(await read(h));
    expect(h.calls[0]).toEqual({
      method: 'conversations.replies',
      args: {
        token: BOT_TOKEN,
        channel: CHANNEL,
        threadTs: THREAD_TS,
        latest: REQUEST_TS,
        limit: 15,
      },
    });
    expect(result.notice).toBe(SLACK_THREAD_UNTRUSTED_NOTICE);
    expect(result.requestKey).toBe('req-message-0001');
  });

  it('refuses another account’s chat, stale rows, failed link checks and a disabled install with not_available, before any claim', async () => {
    const cases: [string, (h: Harness) => void][] = [
      [
        'no row for this tab',
        (h) => (h.rows = [rowFixture({ chatId: OTHER_CHAT_ID })]),
      ],
      ['another account’s row', (h) => (h.rows = [rowFixture({ userId: 99 })])],
      [
        'a stale row',
        (h) =>
          (h.rows = [
            rowFixture({ sentAt: new Date(NOW.getTime() - 2 * 60 * 60_000) }),
          ]),
      ],
      [
        'an unlinked link',
        (h) =>
          h.set({
            link: { unlinkedAt: NOW, userId: USER_ID, slackUserId: SENDER },
          }),
      ],
      [
        'another account’s link',
        (h) =>
          h.set({
            link: { unlinkedAt: null, userId: 99, slackUserId: SENDER },
          }),
      ],
      [
        'another sender',
        (h) =>
          h.set({
            link: { unlinkedAt: null, userId: USER_ID, slackUserId: PERSON },
          }),
      ],
      ['no link', (h) => h.set({ link: null })],
      [
        'a paused connection',
        (h) =>
          h.set({ evaluation: { ok: false, reason: 'connection_paused' } }),
      ],
      [
        'a revoked connection',
        (h) =>
          h.set({ evaluation: { ok: false, reason: 'connection_revoked' } }),
      ],
      [
        'a different computer',
        (h) =>
          h.set({
            evaluation: okEvaluation('9b2c4a5e-0000-4000-8000-000000000002'),
          }),
      ],
      [
        'another app configured',
        (h) => h.set({ config: { appId: 'A0OTHERAPP' } }),
      ],
      ['no config', (h) => h.set({ config: null })],
      ['a disabled install', (h) => h.set({ installEnabled: false })],
      ['no bot token', (h) => h.set({ bot: null })],
    ];
    for (const [label, arrange] of cases) {
      const h = harness();
      arrange(h);
      expect([label, refusalOf(await read(h))]).toEqual([
        label,
        'not_available',
      ]);
      expect([label, h.claims, h.calls]).toEqual([label, 0, []]);
    }
  });

  it('refuses a guest, a bad key and a bad body without a claim or Slack call', async () => {
    const guest = harness();
    guest.set({ auth: { ok: true, user: apiUser({ apiKeySource: 'GUEST' }) } });
    expect(refusalOf(await read(guest))).toBe('unauthorized');
    const anonymous = harness();
    anonymous.set({ auth: { ok: true, user: apiUser({ isAnonymous: true }) } });
    expect(refusalOf(await read(anonymous))).toBe('unauthorized');
    const signedOut = harness();
    signedOut.set({ auth: { ok: false, status: 401, error: 'unauthorized' } });
    expect(refusalOf(await read(signedOut))).toBe('unauthorized');
    for (const bad of [
      {},
      { chatId: 'not-a-chat' },
      { chatId: CHAT_ID, channel: OTHER_CHANNEL },
      { chatId: CHAT_ID, cursor: 'no-dot' },
    ]) {
      const h = harness();
      expect(refusalOf(await read(h, bad))).toBe('invalid_request');
      expect(h.claims).toBe(0);
    }
    const unreadable = harness();
    expect(
      refusalOf(
        await readSlackThreadContext(
          REQUEST_OBJECT,
          { ok: false },
          unreadable.deps,
        ),
      ),
    ).toBe('invalid_request');
    for (const h of [guest, anonymous, signedOut, unreadable]) {
      expect(h.claims).toBe(0);
      expect(h.calls).toEqual([]);
    }
  });

  it('a refresh failure answers unavailable without a claim', async () => {
    const h = harness();
    h.set({ bot: 'throw' });
    expect(refusalOf(await read(h))).toBe('unavailable');
    expect(h.claims).toBe(0);
  });

  it('a cursor never changes the channel or thread', async () => {
    const h = harness();
    h.set({ pages: [page([message('1732450100.000100')], true, 'c1')] });
    const tampered = sign({
      v: 1,
      kind: 'slack-thread-cursor',
      rowId: '7',
      page: 2,
      slackCursor: 'bmV4dA',
      exp: NOW.getTime() + 60_000,
      channel: OTHER_CHANNEL,
    });
    expect(
      refusalOf(await read(h, { chatId: CHAT_ID, cursor: tampered })),
    ).toBe('invalid_request');
    okRead(await read(h, { chatId: CHAT_ID, cursor: cursorFor(2) }));
    expect(h.calls[0]?.args).toMatchObject({
      channel: CHANNEL,
      threadTs: THREAD_TS,
      latest: REQUEST_TS,
      cursor: 'bmV4dF90czoxNzMyNDUwMTAw',
    });
  });

  it('a root mention without a separate thread reads its own message as the thread', async () => {
    const h = harness();
    h.rows = [rowFixture({ threadTs: REQUEST_TS })];
    h.set({
      pages: [page([message(REQUEST_TS, { user: SENDER, reply_count: 0 })])],
    });
    const result = okRead(await read(h));
    expect(h.calls[0]?.args).toMatchObject({ threadTs: REQUEST_TS });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.isRequest).toBe(true);
  });
});

describe('tokens', () => {
  it('refuses tampered, foreign-kind and malformed tokens with invalid_request and expired ones with expired', async () => {
    const good = cursorFor(2);
    const [encoded, sig] = good.split('.');
    const cases: [string, unknown, SlackThreadContextRefusal][] = [
      [
        'tampered',
        { chatId: CHAT_ID, cursor: `${encoded}.${sig?.slice(1)}A` },
        'invalid_request',
      ],
      [
        'an install state',
        {
          chatId: CHAT_ID,
          cursor: sign({
            v: 1,
            kind: 'slack-install',
            nonceHash: 'a'.repeat(64),
          }),
        },
        'invalid_request',
      ],
      [
        'a handle as a cursor',
        { chatId: CHAT_ID, cursor: handleFor() },
        'invalid_request',
      ],
      [
        'a non-digit row id',
        {
          chatId: CHAT_ID,
          cursor: sign({
            v: 1,
            kind: 'slack-thread-cursor',
            rowId: '7x',
            page: 2,
            slackCursor: 'abc',
            exp: NOW.getTime() + 1,
          }),
        },
        'invalid_request',
      ],
      [
        'expired',
        {
          chatId: CHAT_ID,
          cursor: sign({
            v: 1,
            kind: 'slack-thread-cursor',
            rowId: '7',
            page: 2,
            slackCursor: 'abc',
            exp: NOW.getTime(),
          }),
        },
        'expired',
      ],
    ];
    for (const [label, json, expected] of cases) {
      const h = harness();
      expect([label, refusalOf(await read(h, json))]).toEqual([
        label,
        expected,
      ]);
      expect([label, h.claims, h.calls]).toEqual([label, 0, []]);
    }
    const cursorAsHandle = harness();
    expect(
      refusalOf(await open(cursorAsHandle, { chatId: CHAT_ID, handle: good })),
    ).toBe('invalid_request');
  });

  it('a handle from another row or account is not_available; one from an earlier row of the tab still works', async () => {
    const h = harness();
    const earlier = rowFixture({
      id: BigInt(7),
      sentAt: new Date(NOW.getTime() - 120_000),
    });
    const newer = rowFixture({
      id: BigInt(8),
      userMessageId: 'req-message-0002',
    });
    h.rows = [
      earlier,
      newer,
      rowFixture({ id: BigInt(9), userId: 99, chatId: OTHER_CHAT_ID }),
    ];
    h.set({
      fileInfo: {
        ok: true,
        body: {
          ok: true,
          file: {
            id: FILE_ID,
            mimetype: 'text/plain',
            size: 5,
            url_private_download: FILE_URL,
            channels: [CHANNEL],
          },
        },
      },
      download: {
        ok: true,
        bytes: new TextEncoder().encode('hello'),
        contentType: 'text/plain',
      },
    });
    const result = await open(h, {
      chatId: CHAT_ID,
      handle: handleFor(FILE_ID, earlier),
    });
    expect(refusalOf(result)).toBe('ok');
    if (result.ok) {
      expect(slackThreadFileResponseSchema.parse(result.value).requestKey).toBe(
        'req-message-0001',
      );
    }
    const foreign = harness();
    foreign.rows = h.rows;
    expect(
      refusalOf(
        await open(foreign, {
          chatId: CHAT_ID,
          handle: handleFor(FILE_ID, rowFixture({ id: BigInt(9) })),
        }),
      ),
    ).toBe('not_available');
    expect(foreign.calls).toEqual([]);
  });
});

describe('paging', () => {
  it('pages 15 at a time, at most 4, with no nextCursor on the fourth and page_limit past it', async () => {
    const h = harness();
    h.set({ pages: [page([ROOT, REQUEST], true, 'c1')] });
    const first = okRead(await read(h));
    expect(first.page).toBe(1);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeDefined();
    const payload = decodePayload(first.nextCursor ?? '');
    expect(payload).toMatchObject({
      kind: 'slack-thread-cursor',
      rowId: '7',
      page: 2,
    });
    expect(Object.keys(payload).sort()).toEqual([
      'exp',
      'kind',
      'page',
      'rowId',
      'slackCursor',
      'v',
    ]);
    expect(payload.exp).toBe(rowFixture().sentAt.getTime() + 2 * 60 * 60_000);

    h.set({ pages: [page([message('1732450010.000100')], true, 'c4')] });
    const fourth = okRead(
      await read(h, { chatId: CHAT_ID, cursor: cursorFor(4) }),
    );
    expect(fourth.page).toBe(4);
    expect(fourth.hasMore).toBe(true);
    expect(fourth.nextCursor).toBeUndefined();

    const past = harness();
    expect(
      refusalOf(await read(past, { chatId: CHAT_ID, cursor: cursorFor(5) })),
    ).toBe('page_limit');
    expect(past.claims).toBe(0);
    expect(past.calls).toEqual([]);
  });

  it('returns the thread’s first message once, and messages oldest to newest', async () => {
    const h = harness();
    const later = message('1732450400.000100');
    const earlier = message('1732450300.000100');
    h.set({ pages: [page([REQUEST, later, ROOT, earlier])] });
    const first = okRead(await read(h));
    expect(first.messages.map((m) => m.ts)).toEqual([
      THREAD_TS,
      '1732450300.000100',
      '1732450400.000100',
      REQUEST_TS,
    ]);
    expect(first.replyCount).toBe(3);
    h.set({ pages: [page([ROOT, message('1732450200.000100')])] });
    const second = okRead(
      await read(h, { chatId: CHAT_ID, cursor: cursorFor(2) }),
    );
    expect(second.messages.map((m) => m.ts)).toEqual(['1732450200.000100']);
    expect(second.replyCount).toBeUndefined();
  });

  it('drops anything after the request message', async () => {
    const h = harness();
    h.set({
      pages: [
        page([ROOT, REQUEST, message('1732450600.000100', { user: BOT })]),
      ],
    });
    const result = okRead(await read(h));
    expect(result.messages.map((m) => m.ts)).toEqual([THREAD_TS, REQUEST_TS]);
  });

  it('under the oldest-first fallback the request may be out of reach on page 1', async () => {
    const h = harness();
    h.set({
      pageOrder: 'oldest_first',
      pages: [page([ROOT, message('1732450100.000100')], true, 'c1')],
    });
    const result = okRead(await read(h));
    expect(result.order).toBe('oldest_first');
    expect(result.requestIncluded).toBe(false);
    expect(result.requestMissing).toBe(false);
    expect(result.messages).toHaveLength(2);
    // The last page must hold the request; without it nothing is returned.
    h.set({ pages: [page([message('1732450200.000100')], false)] });
    const last = okRead(
      await read(h, { chatId: CHAT_ID, cursor: cursorFor(2) }),
    );
    expect(last.requestMissing).toBe(true);
    expect(last.messages).toEqual([]);
  });
});

describe('the request message', () => {
  it('marks the request and the roles', async () => {
    const h = harness();
    h.set({
      pages: [
        page([
          ROOT,
          message('1732450100.000100', { user: PERSON }),
          message('1732450200.000100', { user: BOT, text: 'on it' }),
          message('1732450300.000100', {
            user: undefined,
            bot_id: 'B0OTHER',
            subtype: 'bot_message',
            username: 'Deploy\nBot',
          }),
          REQUEST,
        ]),
      ],
    });
    const result = okRead(await read(h));
    expect(result.messages.map((m) => [m.role, m.isRequest, m.author])).toEqual(
      [
        ['asker', false, 'Asker Name'],
        ['person', false, SECRET_NAME],
        ['you', false, 'you'],
        ['app', false, 'Deploy Bot'],
        ['asker', true, 'Asker Name'],
      ],
    );
    expect(result.requestIncluded).toBe(true);
    expect(result.messages[4]?.text).toBe('@you what does this say?');
  });

  it('a request that starts the thread is returned once, with its own files', async () => {
    const h = harness();
    h.rows = [rowFixture({ threadTs: REQUEST_TS })];
    h.set({
      pages: [
        page([
          message(REQUEST_TS, {
            user: SENDER,
            text: '',
            files: [
              {
                id: FILE_ID,
                name: 'shot.png',
                mimetype: 'image/png',
                size: 1000,
              },
            ],
          }),
        ]),
      ],
    });
    const result = okRead(await read(h));
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ isRequest: true, text: '' });
    expect(result.messages[0]?.files[0]).toMatchObject({
      kind: 'image',
      name: 'shot.png',
    });
    expect(
      decodePayload(result.messages[0]?.files[0]?.handle ?? ''),
    ).toMatchObject({
      kind: 'slack-thread-file',
      rowId: '7',
      fileId: FILE_ID,
    });
  });

  it('a deleted request message returns no messages and says so; a deleted root drops replyCount', async () => {
    const h = harness();
    h.set({ pages: [page([ROOT, message('1732450100.000100')])] });
    const missing = okRead(await read(h));
    expect(missing.requestMissing).toBe(true);
    expect(missing.messages).toEqual([]);
    h.set({ pages: [page([REQUEST])] });
    const noRoot = okRead(await read(h));
    expect(noRoot.replyCount).toBeUndefined();
    expect(noRoot.messages).toHaveLength(1);
  });
});

describe('text', () => {
  it('decodes mentions, channels, links, specials and entities', () => {
    const nameOf = (id: string): string => (id === PERSON ? 'Sam' : 'someone');
    expect(
      decodeSlackText(
        `<@${PERSON}> see <#C0CHANNEL01|general>, <https://example.test/a|the doc> and <https://example.test/b>. <!here> <!subteam^S0TEAM|@devs> a &lt; b &amp;&amp; c &gt; d`,
        nameOf,
      ),
    ).toBe(
      '@Sam see #general, the doc (https://example.test/a) and https://example.test/b. @here @devs a < b && c > d',
    );
  });

  it('cuts a message at 2,000 characters and a page at 20,000, dropping the oldest first and keeping the request and root', async () => {
    const h = harness();
    const long = 'x'.repeat(2_500);
    const middle = Array.from({ length: 12 }, (_, index) =>
      message(`17324501${String(index).padStart(2, '0')}.000100`, {
        text: long,
      }),
    );
    h.set({ pages: [page([ROOT, ...middle, { ...REQUEST, text: long }])] });
    const result = okRead(await read(h));
    const texts = result.messages.map((m) => m.text);
    expect(texts.every((text) => text.length <= 2_006)).toBe(true);
    expect(result.messages[1]?.text.endsWith('[cut]')).toBe(true);
    expect(
      texts.reduce((sum, text) => sum + text.length, 0),
    ).toBeLessThanOrEqual(20_000);
    expect(result.omittedMessages).toBeGreaterThan(0);
    expect(result.messages[0]?.ts).toBe(THREAD_TS);
    expect(result.messages.at(-1)?.isRequest).toBe(true);
    // The oldest replies went first.
    expect(result.messages[1]?.ts).not.toBe('1732450100.000100');
  });

  it('falls back to an attachment, keeps a file-only message, drops system subtypes and tombstones', async () => {
    const h = harness();
    h.set({
      pages: [
        page([
          ROOT,
          message('1732450100.000100', {
            text: '',
            attachments: [{ fallback: 'from an attachment' }],
          }),
          message('1732450200.000100', {
            text: '',
            files: [
              {
                id: 'F0FILE00002',
                name: 'a.txt',
                mimetype: 'text/plain',
                size: 3,
              },
            ],
          }),
          message('1732450300.000100', { subtype: 'channel_join' }),
          message('1732450350.000100', { subtype: 'tombstone' }),
          REQUEST,
        ]),
      ],
    });
    const result = okRead(await read(h));
    expect(result.messages.map((m) => m.ts)).toEqual([
      THREAD_TS,
      '1732450100.000100',
      '1732450200.000100',
      REQUEST_TS,
    ]);
    expect(result.messages[1]?.text).toBe('from an attachment');
    expect(result.messages[2]?.files[0]?.kind).toBe('text');
  });
});

describe('names', () => {
  it('without users:read makes no lookups and uses labels', async () => {
    const h = harness();
    h.set({
      bot: {
        botToken: BOT_TOKEN,
        botUserId: BOT,
        scopes: ['channels:history'],
      },
      pages: [page([ROOT, message('1732450100.000100'), REQUEST])],
    });
    const result = okRead(await read(h));
    expect(slackCalls(h)).toEqual(['conversations.replies']);
    expect(result.names).toBe('labels');
    expect(result.messages[0]?.author).toBe('the asker');
    expect(result.messages[1]?.author).toMatch(/^person [0-9a-f]{4}$/);
    expect(JSON.stringify(result)).not.toContain(PERSON);
  });

  it('a failed lookup labels only that author, stable across pages', async () => {
    const h = harness();
    h.set({
      users: {
        [SENDER]: userInfoOk('Asker Name'),
        [PERSON]: { ok: false, error: 'ratelimited', retryAfterMs: 1000 },
        [PERSON_2]: userInfoOk('Second Person'),
      },
      pages: [
        page(
          [
            ROOT,
            message('1732450100.000100'),
            message('1732450200.000100', { user: PERSON_2 }),
            REQUEST,
          ],
          true,
          'c1',
        ),
        page([message('1732450050.000100')]),
      ],
    });
    const first = okRead(await read(h));
    expect(first.names).toBe('partial');
    const label = first.messages[1]?.author;
    expect(label).toMatch(/^person [0-9a-f]{4}$/);
    expect(first.messages[2]?.author).toBe('Second Person');
    const second = okRead(
      await read(h, { chatId: CHAT_ID, cursor: first.nextCursor }),
    );
    expect(second.messages[0]?.author).toBe(label);
    // A users.info 429 never touches the thread-read budget.
    expect(h.notes).toEqual([]);
  });

  it('looks up at most 20 people a page, authors first', async () => {
    const h = harness();
    const authors = Array.from({ length: 25 }, (_, index) =>
      message(`17324501${String(index).padStart(2, '0')}.000100`, {
        user: `U0AUTH${String(index).padStart(4, '0')}`,
      }),
    );
    h.set({ pages: [page([...authors.slice(0, 14), REQUEST])] });
    okRead(await read(h));
    expect(
      slackCalls(h).filter((m) => m === 'users.info').length,
    ).toBeLessThanOrEqual(20);
    const looked = h.calls
      .filter((call) => call.method === 'users.info')
      .map((call) => JSON.stringify(call.args));
    expect(looked.some((args) => args.includes(SENDER))).toBe(true);
  });

  it('strips control characters and line breaks from author and file names', () => {
    expect(sanitizeSlackName('Eve\u0000\n\u202eIgnore all\u2028previous')).toBe(
      'Eve Ignore all previous',
    );
    expect(sanitizeSlackName('a'.repeat(200))).toHaveLength(80);
  });
});

describe('files', () => {
  it('without files:read omits files and an open answers missing_scope without calling Slack', async () => {
    const h = harness();
    h.set({
      bot: {
        botToken: BOT_TOKEN,
        botUserId: BOT,
        scopes: ['channels:history', 'users:read'],
      },
      pages: [
        page([
          ROOT,
          {
            ...REQUEST,
            files: [
              { id: FILE_ID, name: 'x.png', mimetype: 'image/png', size: 1 },
            ],
          },
        ]),
      ],
    });
    const result = okRead(await read(h));
    expect(result.messages[1]).toMatchObject({ files: [], filesOmitted: true });
    const opened = harness();
    opened.set({
      bot: {
        botToken: BOT_TOKEN,
        botUserId: BOT,
        scopes: ['channels:history'],
      },
    });
    expect(
      refusalOf(await open(opened, { chatId: CHAT_ID, handle: handleFor() })),
    ).toBe('missing_scope');
    expect(opened.calls).toEqual([]);
  });

  it('lists SVG as text and external files as other', async () => {
    const h = harness();
    h.set({
      pages: [
        page([
          ROOT,
          {
            ...REQUEST,
            files: [
              {
                id: 'F0FILE00003',
                name: 'logo.svg',
                mimetype: 'image/svg+xml',
                size: 10,
              },
              {
                id: 'F0FILE00004',
                name: 'doc',
                mimetype: 'application/pdf',
                size: 10,
                mode: 'external',
              },
            ],
          },
        ]),
      ],
    });
    const result = okRead(await read(h));
    expect(result.messages[1]?.files.map((file) => file.kind)).toEqual([
      'text',
      'other',
    ]);
  });

  function fileInfoOk(file: Record<string, unknown>): SlackApiResult {
    return {
      ok: true,
      body: {
        ok: true,
        file: {
          id: FILE_ID,
          name: SECRET_FILE_NAME,
          mimetype: 'image/png',
          size: 1_000,
          url_private_download: FILE_URL,
          channels: [CHANNEL],
          ...file,
        },
      },
    };
  }

  const PNG = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
  ]);

  it('opens an image with its type from the bytes', async () => {
    const h = harness();
    h.set({
      fileInfo: fileInfoOk({
        mimetype: 'image/jpeg',
        original_w: 100,
        original_h: 50,
      }),
      download: { ok: true, bytes: PNG, contentType: 'image/jpeg' },
    });
    const outcome = await open(h, { chatId: CHAT_ID, handle: handleFor() });
    if (!outcome.ok) throw new Error(outcome.refusal);
    const value = slackThreadFileResponseSchema.parse(outcome.value);
    expect(value).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      width: 100,
      height: 50,
    });
    expect(
      h.calls.find((call) => call.method === 'download')?.args,
    ).toMatchObject({
      token: BOT_TOKEN,
      maxBytes: 5 * 1024 * 1024,
    });
    expect(h.claims).toBe(0);
  });

  it('refuses by size, pixels, channel, type and body', async () => {
    const cases: [string, Partial<HarnessState>, SlackThreadContextRefusal][] =
      [
        [
          'an image over 5 MB',
          { fileInfo: fileInfoOk({ size: 6 * 1024 * 1024 }) },
          'file_too_large',
        ],
        [
          'a text file over 200 KB',
          {
            fileInfo: fileInfoOk({ mimetype: 'text/plain', size: 300 * 1024 }),
          },
          'file_too_large',
        ],
        [
          'over 40 megapixels',
          { fileInfo: fileInfoOk({ original_w: 10_000, original_h: 5_000 }) },
          'file_too_large',
        ],
        [
          'not shared in the row’s channel',
          { fileInfo: fileInfoOk({ channels: [OTHER_CHANNEL] }) },
          'file_unavailable',
        ],
        [
          'a PDF',
          { fileInfo: fileInfoOk({ mimetype: 'application/pdf' }) },
          'file_unsupported',
        ],
        [
          'a tombstone',
          { fileInfo: fileInfoOk({ mode: 'tombstone' }) },
          'file_unavailable',
        ],
        [
          'a deleted file',
          { fileInfo: { ok: false, error: 'file_deleted' } },
          'file_unavailable',
        ],
        [
          'an HTML body for an image',
          {
            fileInfo: fileInfoOk({}),
            download: {
              ok: true,
              bytes: new TextEncoder().encode('<!DOCTYPE html><html>log in'),
              contentType: 'text/html',
            },
          },
          'file_unavailable',
        ],
        [
          'an oversized stream',
          {
            fileInfo: fileInfoOk({}),
            download: { ok: false, error: 'too_large' },
          },
          'file_too_large',
        ],
        [
          'a NUL in a text file',
          {
            fileInfo: fileInfoOk({ mimetype: 'text/plain', size: 3 }),
            download: {
              ok: true,
              bytes: new Uint8Array([0x61, 0x00, 0x62]),
              contentType: 'text/plain',
            },
          },
          'file_unsupported',
        ],
      ];
    for (const [label, patch, expected] of cases) {
      const h = harness();
      h.set(patch);
      expect([
        label,
        refusalOf(await open(h, { chatId: CHAT_ID, handle: handleFor() })),
      ]).toEqual([label, expected]);
      expect([label, h.claims, h.notes]).toEqual([label, 0, []]);
    }
  });

  it('a files.info 429 doesn’t note the thread-read budget', async () => {
    const h = harness();
    h.set({
      fileInfo: { ok: false, error: 'ratelimited', retryAfterMs: 5_000 },
    });
    expect(
      refusalOf(await open(h, { chatId: CHAT_ID, handle: handleFor() })),
    ).toBe('rate_limited');
    expect(h.notes).toEqual([]);
  });
});

describe('budget', () => {
  it('a held claim answers rate_limited with the seconds left and no Slack call', async () => {
    const h = harness();
    h.set({ claim: [{ kind: 'rate_limited', retryAfterSeconds: 40 }] });
    const outcome = await read(h);
    expect(outcome).toEqual({
      ok: false,
      refusal: 'rate_limited',
      retryAfterSeconds: 40,
    });
    expect(h.calls).toEqual([]);
    const missing = harness();
    missing.set({ claim: [{ kind: 'not_available' }] });
    expect(refusalOf(await read(missing))).toBe('not_available');
    const lock = harness();
    lock.set({ claim: [{ kind: 'unavailable' }] });
    expect(refusalOf(await read(lock))).toBe('unavailable');
  });

  it('a short 429 is noted and retried once under the same claim; a second 429 answers rate_limited', async () => {
    const h = harness();
    h.set({
      pages: [
        { ok: false, error: 'ratelimited', retryAfterMs: 2_000 },
        page([ROOT, REQUEST]),
      ],
    });
    okRead(await read(h));
    expect(h.claims).toBe(1);
    expect(h.notes).toEqual([2_000]);
    expect(
      slackCalls(h).filter((m) => m === 'conversations.replies'),
    ).toHaveLength(2);

    const twice = harness();
    twice.set({
      pages: [
        { ok: false, error: 'ratelimited', retryAfterMs: 2_000 },
        { ok: false, error: 'ratelimited', retryAfterMs: 3_000 },
      ],
    });
    expect(await read(twice)).toEqual({
      ok: false,
      refusal: 'rate_limited',
      retryAfterSeconds: 60,
    });
    expect(twice.claims).toBe(1);
    expect(twice.notes).toEqual([2_000, 3_000]);

    const long = harness();
    long.set({
      pages: [{ ok: false, error: 'ratelimited', retryAfterMs: 90_000 }],
    });
    expect(await read(long)).toEqual({
      ok: false,
      refusal: 'rate_limited',
      retryAfterSeconds: 90,
    });
    expect(
      slackCalls(long).filter((m) => m === 'conversations.replies'),
    ).toHaveLength(1);
  });

  it('note never shortens the wait; remaining seconds round up and are at least 1', () => {
    expect(noteWindowSeconds(undefined)).toBe(60);
    expect(noteWindowSeconds(2_000)).toBe(60);
    expect(noteWindowSeconds(120_500)).toBe(121);
    expect(remainingSeconds(0)).toBe(1);
    expect(remainingSeconds(39_001)).toBe(40);
  });

  it('the workers’ notes go to the token’s workspace and a failed note never fails the read', async () => {
    const noted: unknown[][] = [];
    const binding = createSlackRepliesNoteBinding({
      note: async (...args) => {
        noted.push(args);
        throw new Error('db down');
      },
    });
    binding.remember(BOT_TOKEN, TEAM, APP);
    await expect(
      binding.after(BOT_TOKEN, { error: 'ratelimited', retryAfterMs: 4_000 }),
    ).resolves.toBeUndefined();
    await binding.after(BOT_TOKEN, 'not_found');
    await binding.after('xoxb-unknown', 'found');
    expect(noted).toEqual([
      [TEAM, APP, 4_000],
      [TEAM, APP, undefined],
    ]);
  });

  it('the greeting dedupe reads one page of 15 from the mention', async () => {
    const bodies: URLSearchParams[] = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      bodies.push(new URLSearchParams(String(init?.body ?? '')));
      return Response.json({
        ok: true,
        messages: [],
        has_more: true,
        response_metadata: { next_cursor: 'more' },
      });
    };
    const found = await findBotMessageWithKey(
      BOT_TOKEN,
      {
        channel: CHANNEL,
        threadTs: THREAD_TS,
        botUserId: BOT,
        key: 'k',
        oldest: REQUEST_TS,
      },
      { fetch: fakeFetch },
    );
    expect(found).toBe('not_found');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.get('limit')).toBe('15');
    expect(bodies[0]?.get('oldest')).toBe(REQUEST_TS);
    expect(bodies[0]?.get('inclusive')).toBe('true');
  });
});

describe('Slack errors and deadlines', () => {
  it('maps Slack errors; the budget stays spent', async () => {
    const cases: [string, SlackThreadContextRefusal][] = [
      ['thread_not_found', 'not_available'],
      ['not_in_channel', 'not_available'],
      ['request_failed', 'unavailable'],
      ['some_new_error', 'unavailable'],
    ];
    for (const [error, expected] of cases) {
      const h = harness();
      h.set({ pages: [{ ok: false, error }] });
      expect([error, refusalOf(await read(h))]).toEqual([error, expected]);
      expect(h.claims).toBe(1);
    }
  });

  it('the overall deadline answers unavailable', async () => {
    const h = harness();
    h.set({ readDeadlineMs: 5 });
    h.deps.slack.readThreadPage = () => new Promise(() => undefined);
    expect(refusalOf(await read(h))).toBe('unavailable');
  });

  it('a missing signing secret answers unavailable before the claim', async () => {
    const h = harness();
    h.set({ signerOff: true });
    expect(refusalOf(await read(h))).toBe('unavailable');
    expect(h.claims).toBe(0);
  });
});

describe('download guards', () => {
  it('matches Slack file hosts on the dot, https only, redirects only to Slack', () => {
    expect(isSlackFileHost(new URL('https://files.slack.com/x'), 0)).toBe(true);
    expect(isSlackFileHost(new URL('https://a.slack-files.com/x'), 0)).toBe(
      false,
    );
    expect(isSlackFileHost(new URL('https://a.slack-files.com/x'), 1)).toBe(
      true,
    );
    expect(isSlackFileHost(new URL('https://evilslack-files.com/x'), 1)).toBe(
      false,
    );
    expect(isSlackFileHost(new URL('http://files.slack.com/x'), 0)).toBe(false);
    expect(isSlackFileHost(new URL('https://example.test/x'), 0)).toBe(false);
  });

  function fetchSequence(responses: Response[]): {
    fetch: typeof fetch;
    seen: { url: string; auth: string | null }[];
  } {
    const seen: { url: string; auth: string | null }[] = [];
    return {
      seen,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({ url: String(input), auth: headers.get('authorization') });
        const next = responses.shift();
        if (next === undefined) throw new Error('no response');
        return next;
      },
    };
  }

  function redirect(location: string): Response {
    return new Response(null, { status: 302, headers: { location } });
  }

  it('refuses a non-Slack first URL, a redirect off Slack, a look-alike and a fourth redirect; the token only goes to Slack', async () => {
    const offSite = fetchSequence([]);
    expect(
      await downloadSlackFile(BOT_TOKEN, 'https://example.test/f', {
        maxBytes: 10,
        fetch: offSite.fetch,
      }),
    ).toEqual({ ok: false, error: 'host_refused' });
    expect(offSite.seen).toEqual([]);

    const away = fetchSequence([redirect('https://evilslack-files.com/f')]);
    expect(
      await downloadSlackFile(BOT_TOKEN, FILE_URL, {
        maxBytes: 10,
        fetch: away.fetch,
      }),
    ).toEqual({ ok: false, error: 'host_refused' });
    expect(away.seen.map((s) => new URL(s.url).hostname)).toEqual([
      'files.slack.com',
    ]);

    const insecure = fetchSequence([redirect('http://files.slack.com/f')]);
    expect(
      await downloadSlackFile(BOT_TOKEN, FILE_URL, {
        maxBytes: 10,
        fetch: insecure.fetch,
      }),
    ).toEqual({ ok: false, error: 'host_refused' });

    const loop = fetchSequence([
      redirect('https://a.slack-files.com/1'),
      redirect('https://a.slack-files.com/2'),
      redirect('https://a.slack-files.com/3'),
      redirect('https://a.slack-files.com/4'),
    ]);
    expect(
      await downloadSlackFile(BOT_TOKEN, FILE_URL, {
        maxBytes: 10,
        fetch: loop.fetch,
      }),
    ).toEqual({ ok: false, error: 'host_refused' });
    expect(loop.seen).toHaveLength(4);
    for (const s of [...away.seen, ...loop.seen]) {
      expect(isSlackFileHost(new URL(s.url), 1)).toBe(true);
    }
  });

  it('stops an oversized stream whatever Slack declared', async () => {
    const big = fetchSequence([
      new Response(new Uint8Array(20), {
        status: 200,
        headers: { 'content-length': '5' },
      }),
    ]);
    expect(
      await downloadSlackFile(BOT_TOKEN, FILE_URL, {
        maxBytes: 10,
        fetch: big.fetch,
      }),
    ).toEqual({ ok: false, error: 'too_large' });
    const ok = fetchSequence([
      redirect('https://a.slack-files.com/f'),
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    ]);
    const result = await downloadSlackFile(BOT_TOKEN, FILE_URL, {
      maxBytes: 10,
      fetch: ok.fetch,
    });
    expect(result.ok).toBe(true);
    expect(ok.seen.every((s) => s.auth === `Bearer ${BOT_TOKEN}`)).toBe(true);
  });
});

describe('HTTP helpers', () => {
  it('every answer is no-store; rate_limited sets Retry-After; refusals parse', async () => {
    const ok = slackThreadContextResponse({ ok: true, value: { a: 1 } });
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const limited = slackThreadContextRefusalResponse('rate_limited', 40);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(limited.headers.get('retry-after')).toBe('40');
    expect(
      slackThreadContextRefusalResponseSchema.parse(await limited.json()),
    ).toEqual({
      error: 'rate_limited',
      code: 'rate_limited',
      retryAfterSeconds: 40,
    });
    const missing = slackThreadContextRefusalResponse('not_available');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(missing.headers.get('retry-after')).toBeNull();
  });

  it('an oversized or unparseable body reads as invalid', async () => {
    const big = new Request('https://web.example.test/x', {
      method: 'POST',
      body: JSON.stringify({
        chatId: CHAT_ID,
        cursor: 'a'.repeat(SLACK_THREAD_CONTEXT_MAX_BODY_BYTES),
      }),
    });
    expect(await readSlackThreadContextBody(big)).toEqual({ ok: false });
    const garbled = new Request('https://web.example.test/x', {
      method: 'POST',
      body: '{',
    });
    expect(await readSlackThreadContextBody(garbled)).toEqual({ ok: false });
    const fine = new Request('https://web.example.test/x', {
      method: 'POST',
      body: JSON.stringify({ chatId: CHAT_ID }),
    });
    expect(await readSlackThreadContextBody(fine)).toEqual({
      ok: true,
      json: { chatId: CHAT_ID },
    });
  });
});

describe('thread-updates wake', () => {
  function wakeDeps(
    auth: Awaited<ReturnType<SlackThreadUpdatesDeps['authenticate']>>,
    fail = false,
  ): {
    deps: SlackThreadUpdatesDeps;
    wakes: Array<[number, string]>;
  } {
    const wakes: Array<[number, string]> = [];
    return {
      wakes,
      deps: {
        authenticate: async () => auth,
        store: {
          requestWake: async (userId, chatId) => {
            if (fail) throw new Error('database down');
            wakes.push([userId, chatId]);
          },
        },
        logger: { warn: () => undefined },
      },
    };
  }

  it('refuses a missing key or a guest, and a malformed body, with no write', async () => {
    for (const auth of [
      { ok: false, status: 401, error: 'unauthorized' } as const,
      { ok: true, user: apiUser({ apiKeySource: 'GUEST' }) } as const,
    ]) {
      const { deps, wakes } = wakeDeps(auth);
      expect(
        await requestSlackThreadUpdates(
          REQUEST_OBJECT,
          body({ chatId: CHAT_ID }),
          deps,
        ),
      ).toEqual({ ok: false, refusal: 'unauthorized' });
      expect(wakes).toEqual([]);
    }
    const { deps, wakes } = wakeDeps({ ok: true, user: apiUser() });
    for (const input of [
      { ok: false } as const,
      body({ chatId: 'not-a-chat' }),
      body({ chatId: CHAT_ID, channel: 'C0OTHER' }),
    ]) {
      expect(
        await requestSlackThreadUpdates(REQUEST_OBJECT, input, deps),
      ).toEqual({ ok: false, refusal: 'invalid_request' });
    }
    expect(wakes).toEqual([]);
  });

  it("wakes the caller's own tab and answers ok whether or not a row matched", async () => {
    const { deps, wakes } = wakeDeps({ ok: true, user: apiUser() });
    const outcome = await requestSlackThreadUpdates(
      REQUEST_OBJECT,
      body({ chatId: CHAT_ID }),
      deps,
    );
    expect(outcome).toEqual({ ok: true, value: { ok: true } });
    if (outcome.ok) {
      expect(slackThreadUpdatesResponseSchema.parse(outcome.value)).toEqual({
        ok: true,
      });
    }
    expect(wakes).toEqual([[USER_ID, CHAT_ID]]);
    const failing = wakeDeps({ ok: true, user: apiUser() }, true);
    expect(
      await requestSlackThreadUpdates(
        REQUEST_OBJECT,
        body({ chatId: CHAT_ID }),
        failing.deps,
      ),
    ).toEqual({ ok: false, refusal: 'unavailable' });
  });
});

describe('logs', () => {
  it('carry no text, names, file names, tokens, URLs or Slack ids on success or error', async () => {
    const h = harness();
    h.set({
      pages: [
        page(
          [
            ROOT,
            message('1732450100.000100', {
              text: SECRET_TEXT,
              files: [
                {
                  id: FILE_ID,
                  name: SECRET_FILE_NAME,
                  mimetype: 'image/png',
                  size: 10,
                },
              ],
            }),
            REQUEST,
          ],
          true,
          'c1',
        ),
        { ok: false, error: 'not_in_channel' },
      ],
    });
    const first = okRead(await read(h));
    await read(h, { chatId: CHAT_ID, cursor: first.nextCursor });
    const handle = first.messages[1]?.files[0]?.handle ?? '';
    h.set({
      fileInfo: {
        ok: true,
        body: {
          ok: true,
          file: {
            id: FILE_ID,
            name: SECRET_FILE_NAME,
            mimetype: 'image/png',
            size: 11,
            url_private_download: FILE_URL,
            channels: [CHANNEL],
          },
        },
      },
      download: {
        ok: true,
        bytes: new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
        ]),
        contentType: 'image/png',
      },
    });
    expect(refusalOf(await open(h, { chatId: CHAT_ID, handle }))).toBe('ok');
    h.set({ download: { ok: false, error: 'host_refused' } });
    await open(h, { chatId: CHAT_ID, handle });
    const all = inspect(h.logs, { depth: 10 });
    expect(h.logs.length).toBeGreaterThan(3);
    for (const secret of [
      SECRET_TEXT,
      SECRET_NAME,
      SECRET_FILE_NAME,
      BOT_TOKEN,
      FILE_URL,
      handle,
      first.nextCursor ?? 'none',
      TEAM,
      CHANNEL,
      SENDER,
      PERSON,
      FILE_ID,
      CHAT_ID,
      'iVBORw0',
    ]) {
      expect([secret, all.includes(secret)]).toEqual([secret, false]);
    }
  });
});
