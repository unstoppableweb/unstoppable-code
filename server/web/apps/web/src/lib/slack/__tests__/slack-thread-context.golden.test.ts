import { createHmac, timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';
import {
  SLACK_THREAD_UNTRUSTED_NOTICE,
  slackThreadContextRefusalResponseSchema,
  slackThreadFileResponseSchema,
  slackThreadReadResponseSchema,
  type SlackThreadContextRefusal,
} from '@canopy/protocol/slack-thread-context';
import { slackThreadUpdatesResponseSchema } from '@canopy/protocol/slack-thread-context';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  requestSlackThreadUpdates,
  type SlackThreadUpdatesDeps,
} from '@/lib/slack/thread-updates';
import type { SlackBotToken } from '@/lib/slack/bot-token';
import type { SlackLinkEvaluation } from '@/lib/slack/link/resolve';
import { type SlackRepliesClaim } from '@/lib/slack/replies-budget';
import {
  openSlackThreadFile,
  readSlackThreadContext,
  type SlackThreadContextDeps,
  type SlackThreadContextOutcome,
  type SlackThreadContextRow,
} from '@/lib/slack/thread-context';
import {
  slackThreadContextRefusalResponse,
  slackThreadContextResponse,
} from '@/lib/slack/thread-context-http';
import {
  downloadSlackFile,
  isSlackFileHost,
  type SlackApiResult,
  type SlackFileDownloadResult,
  type SlackThreadPageResult,
} from '@/lib/slack/web-api';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const TEAM = 'T0TESTAAAA';
const APP = 'A0TESTAPP1';
const CHANNEL = 'C0CHANNEL01';
const OTHER_CHANNEL = 'C0CHANNEL02';
const SENDER = 'U0SENDER01';
const PERSON = 'U0PERSON01';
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
  bot: SlackBotToken | null;
  claim: SlackRepliesClaim[];
  pages: SlackThreadPageResult[];
  users: Record<string, SlackApiResult>;
  fileInfo: SlackApiResult;
  download: SlackFileDownloadResult;
  signerOff: boolean;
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
    },
    fileInfo: { ok: false, error: 'file_not_found' },
    download: { ok: false, error: 'http_error' },
    signerOff: false,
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
      botToken: async () => state.bot,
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
      now: () => NOW,
      sleep: async () => undefined,
      pageOrder: 'newest_first',
      readDeadlineMs: 15_000,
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
});

describe('files', () => {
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
});

describe('Slack errors and deadlines', () => {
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
