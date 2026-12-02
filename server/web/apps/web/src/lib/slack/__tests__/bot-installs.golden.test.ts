/**
 * Golden: the stored Slack bot install (CAN-7603) and its signed install
 * state (CAN-7689).
 *
 * Drives `/api/slack/install`'s and `/api/slack/callback`'s services
 * (`startSlackInstall`, `completeSlackInstall` and their response builders)
 * with a stubbed `oauth.v2.access` over an in-memory install store, and the
 * install service and the shared token getter (`getSlackBotToken`) directly.
 *
 * Install state: the start mints a fresh nonce into a host-only cookie on the
 * callback path and signs `state` with the callback URL and the page origin;
 * the callback refuses a forged, foreign-flow, other-host, expired,
 * future-dated, cookie-less or other-attempt state with no exchange and no
 * write, sends an install started inside Slack back through the start once,
 * returns to the signed origin only while it is trusted, and clears the
 * cookie on every response. The request glue (`install-http.ts`) is outside
 * this golden.
 *
 * Bot install: pins that
 * the bot and refresh tokens are kept only as ciphertext bound to their
 * workspace, a reinstall replaces them, a disable stops every later read, a
 * token past its expiry is refreshed before use, two processes asking at once
 * trigger one refresh and both get the new token, a refused refresh token
 * disables the install, responses with nothing to store still report
 * `installed`, a failed save reports `failed`, and no token reaches a redirect
 * or log line. The install keeps the workspace's name, cleaned (CAN-8455),
 * and a peek at the token (for reads that can skip a Slack call) never
 * refreshes or disables it. A workspace in `SLACK_EVENTS_FORWARD_TEAM_IDS` (CAN-7905)
 * stores nothing after the exchange, with or without a bot token, logs the
 * refusal, makes no further Slack call (nothing is revoked) and reports
 * `forwarded`, while other workspaces still install.
 * The Prisma adapter is outside jest's reach (the generated
 * client is mocked); the memory store's lock stands in for its row lock.
 */

import { inspect } from 'node:util';
import { signGitHubSetupState } from '@/lib/github/setup-state';
import {
  completeSlackInstall,
  slackInstallCallbackResponse,
  slackInstallStartResponse,
  slackInstallStartUrl,
  startSlackInstall,
  type SlackInstallCallbackResult,
  type SlackInstallStatus,
} from '@/lib/slack/app-install';
import {
  SLACK_INSTALL_STATE_COOKIE,
  createSlackInstallState,
  inspectSlackInstallState,
} from '@/lib/slack/install-state';
import {
  disableSlackBotInstall,
  type SlackBotInstallDisabledReason,
  type SlackBotInstallStore,
} from '@/lib/slack/bot-installs';
import { getSlackBotToken, peekSlackBotToken } from '@/lib/slack/bot-token';

const logs: { level: string; message: string; meta: unknown }[] = [];

jest.mock('@/lib/logger', () => {
  const make = (): Record<string, unknown> => {
    const record =
      (level: string) =>
      (message: string, meta?: unknown): void => {
        logs.push({ level, message, meta });
      };
    return {
      warn: record('warn'),
      info: record('info'),
      error: record('error'),
      debug: record('debug'),
      child: () => make(),
    };
  };
  return { loggerFor: () => make(), logger: make() };
});

// Made-up fixtures; never real Slack ids or tokens.
const TOKEN_A = 'xoxb-sentinel-token-aaaaaaaaaaaaaaaa';
const TOKEN_B = 'xoxb-sentinel-token-bbbbbbbbbbbbbbbb';
const REFRESH_A = 'xoxe-1-sentinel-refresh-aaaaaaaaaaaa';
const REFRESH_B = 'xoxe-1-sentinel-refresh-bbbbbbbbbbbb';
const SENTINELS = [TOKEN_A, TOKEN_B, REFRESH_A, REFRESH_B];
const CLIENT_SECRET = 'sentinel-client-secret-0000';
const TEAM_A = 'T0TESTAAAA';
const TEAM_B = 'T0TESTBBBB';
const APP = 'A0TEST0001';
const BOT_USER = 'U0TESTBOT1';
const ORIGIN = 'https://example.test';
const REDIRECT_URI = `${ORIGIN}/api/slack/callback`;
const SIGNING_SECRET = 'sentinel-signing-secret-0000000000000000';
const SAME_ORIGIN_ROUTING = {
  completionOrigin: ORIGIN,
  completionPath: '/api/slack/callback',
  frontendOrigin: ORIGIN,
};
const MINUTE_MS = 60_000;

interface Row {
  teamId: string;
  appId: string;
  botUserId: string;
  botTokenEnc: string | null;
  refreshTokenEnc: string | null;
  keyVersion: string | null;
  tokenExpiresAt: Date | null;
  scopes: readonly string[];
  installedAt: Date;
  disabledAt: Date | null;
  disabledReason: SlackBotInstallDisabledReason | null;
}

const disabledFields = (
  reason: SlackBotInstallDisabledReason,
  disabledAt: Date,
): Partial<Row> => ({
  botTokenEnc: null,
  refreshTokenEnc: null,
  keyVersion: null,
  tokenExpiresAt: null,
  disabledAt,
  disabledReason: reason,
});

/** Rows plus a per-row lock that serializes holders, like `FOR UPDATE`. */
function memoryStore(): SlackBotInstallStore & { rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  const locks = new Map<string, Promise<unknown>>();
  const key = (teamId: string, appId: string): string => `${teamId}/${appId}`;
  const disableRow = (
    rowKey: string,
    reason: SlackBotInstallDisabledReason,
    disabledAt: Date,
  ): void => {
    const row = rows.get(rowKey);
    if (row && row.disabledAt === null) {
      rows.set(rowKey, { ...row, ...disabledFields(reason, disabledAt) });
    }
  };
  return {
    rows,
    read: (teamId, appId) => {
      const row = rows.get(key(teamId, appId));
      return Promise.resolve(row ? { ...row } : null);
    },
    upsert: (record) => {
      rows.set(key(record.teamId, record.appId), {
        ...record,
        disabledAt: null,
        disabledReason: null,
      });
      return Promise.resolve();
    },
    disable: (teamId, appId, reason, disabledAt) => {
      disableRow(key(teamId, appId), reason, disabledAt);
      return Promise.resolve();
    },
    withRefreshLock: (teamId, appId, fn) => {
      const rowKey = key(teamId, appId);
      const previous = locks.get(rowKey) ?? Promise.resolve();
      const held = previous.then(() => {
        const row = rows.get(rowKey);
        return fn({
          row: row ? { ...row } : null,
          saveRefreshed: (tokens) => {
            const current = rows.get(rowKey);
            if (current && current.disabledAt === null) {
              rows.set(rowKey, { ...current, ...tokens });
            }
            return Promise.resolve();
          },
          disable: (reason, disabledAt) => {
            disableRow(rowKey, reason, disabledAt);
            return Promise.resolve();
          },
        });
      });
      locks.set(
        rowKey,
        held.catch(() => undefined),
      );
      return held;
    },
  };
}

function botResponse(overrides: Record<string, unknown> = {}): unknown {
  return {
    ok: true,
    app_id: APP,
    authed_user: { id: 'U0TESTUSR1', scope: 'users:read' },
    scope: 'app_mentions:read, chat:write,,reactions:write',
    token_type: 'bot',
    access_token: TOKEN_A,
    bot_user_id: BOT_USER,
    team: { id: TEAM_A, name: 'Test team' },
    enterprise: null,
    is_enterprise_install: false,
    ...overrides,
  };
}

let slackBody: unknown = botResponse();
let refreshBody: unknown;
let refreshGate: Promise<void> = Promise.resolve();
const refreshRequests: URLSearchParams[] = [];
const exchangeRequests: URLSearchParams[] = [];

function stubSlack(body: unknown): void {
  slackBody = body;
}

function refreshedResponse(): unknown {
  return {
    ok: true,
    app_id: APP,
    token_type: 'bot',
    access_token: TOKEN_B,
    refresh_token: REFRESH_B,
    expires_in: 43_200,
    team: { id: TEAM_A },
  };
}

/** `oauth.v2.access` stub: a refresh grant gets `refreshBody`, a code `slackBody`. */
async function slackOAuth(init: RequestInit | undefined): Promise<Response> {
  const params =
    init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
  if (params.get('grant_type') !== 'refresh_token') {
    exchangeRequests.push(params);
    return Response.json(slackBody, { status: 200 });
  }
  refreshRequests.push(params);
  await refreshGate;
  return Response.json(refreshBody, { status: 200 });
}

const ENV_KEYS = [
  'SECRET_ENCRYPTION_KEY_V1',
  'SECRET_ENCRYPTION_ACTIVE_VERSION',
  'SLACK_APP_INSTALL_URL',
  'SLACK_APP_CLIENT_SECRET',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_SECRETS',
  'BETTER_AUTH_URL',
  'BACKEND_API_URL_PREFIX',
  'BACKEND_API_URL_PREFIX_ENABLED',
  'NODE_ENV',
  'SLACK_EVENTS_FORWARD_TEAM_IDS',
] as const;
const savedEnv = new Map<string, string | undefined>();

/** Every state and nonce minted in a test; none may reach a log line. */
const issuedSecrets: string[] = [];

interface StartedInstall {
  readonly params: URLSearchParams;
  readonly state: string;
  readonly cookie: string;
}

/** Starts an install for this host and returns Slack's callback parameters. */
function startedInstall(
  now?: Date,
  routing = SAME_ORIGIN_ROUTING,
): StartedInstall {
  const start = startSlackInstall(
    now === undefined ? { routing } : { routing, now },
  );
  if (start === null) throw new Error('expected the install to start');
  const state = new URL(start.authorizeUrl).searchParams.get('state');
  if (state === null) throw new Error('expected a signed state');
  issuedSecrets.push(state, start.cookie.value);
  return {
    params: new URLSearchParams({ code: 'test-code', state }),
    state,
    cookie: start.cookie.value,
  };
}

function callback(
  params: URLSearchParams,
  stateCookie: string | null,
  store: SlackBotInstallStore,
  now?: Date,
): Promise<SlackInstallCallbackResult> {
  return completeSlackInstall(
    now === undefined
      ? { params, stateCookie, callbackUrl: REDIRECT_URI }
      : { params, stateCookie, callbackUrl: REDIRECT_URI, now },
    store,
  );
}

/** A full round trip through start and callback; returns the status. */
async function install(
  store: SlackBotInstallStore,
): Promise<SlackInstallStatus> {
  const started = startedInstall();
  const result = await callback(started.params, started.cookie, store);
  if (result.kind !== 'done') throw new Error('expected a finished install');
  return result.status;
}

function setEnv(name: string, value: string): void {
  Reflect.set(process.env, name, value);
}

beforeEach(() => {
  logs.length = 0;
  for (const name of ENV_KEYS) savedEnv.set(name, process.env[name]);
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 1).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
  process.env.SLACK_APP_INSTALL_URL =
    'https://slack.com/oauth/v2/authorize?client_id=0000.1111&scope=chat:write';
  process.env.SLACK_APP_CLIENT_SECRET = CLIENT_SECRET;
  process.env.BETTER_AUTH_SECRET = SIGNING_SECRET;
  delete process.env.BETTER_AUTH_SECRETS;
  delete process.env.BETTER_AUTH_URL;
  delete process.env.BACKEND_API_URL_PREFIX;
  delete process.env.BACKEND_API_URL_PREFIX_ENABLED;
  delete process.env.SLACK_EVENTS_FORWARD_TEAM_IDS;
  issuedSecrets.length = 0;
  stubSlack(botResponse());
  refreshBody = refreshedResponse();
  refreshGate = Promise.resolve();
  refreshRequests.length = 0;
  exchangeRequests.length = 0;
  // A fresh Response per call: a body can be read only once.
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((_url, init) => slackOAuth(init));
});

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else setEnv(name, value);
  }
  const recorded = inspect(logs, { depth: 8 });
  for (const sentinel of [
    ...SENTINELS,
    CLIENT_SECRET,
    SIGNING_SECRET,
    ...issuedSecrets,
  ]) {
    expect(recorded).not.toContain(sentinel);
  }
});

const hasErrorLog = (): boolean => logs.some((log) => log.level === 'error');

describe('stored Slack bot install', () => {
  it('saves the bot install encrypted and reads the token back', async () => {
    const store = memoryStore();
    await expect(install(store)).resolves.toBe('installed');

    const row = store.rows.get(`${TEAM_A}/${APP}`);
    expect(row?.botTokenEnc).toEqual(expect.any(String));
    expect(row?.botTokenEnc).not.toContain(TOKEN_A);
    expect(row?.keyVersion).toBe('v1');
    expect(row?.botUserId).toBe(BOT_USER);
    expect(row?.scopes).toEqual([
      'app_mentions:read',
      'chat:write',
      'reactions:write',
    ]);
    await expect(getSlackBotToken(TEAM_A, APP, { store })).resolves.toEqual({
      botToken: TOKEN_A,
      botUserId: BOT_USER,
      scopes: ['app_mentions:read', 'chat:write', 'reactions:write'],
    });
  });

  it('replaces the token on a reinstall', async () => {
    const store = memoryStore();
    await install(store);
    const first = store.rows.get(`${TEAM_A}/${APP}`)?.botTokenEnc;

    stubSlack(botResponse({ access_token: TOKEN_B }));
    await expect(install(store)).resolves.toBe('installed');

    expect(store.rows.get(`${TEAM_A}/${APP}`)?.botTokenEnc).not.toBe(first);
    await expect(getSlackBotToken(TEAM_A, APP, { store })).resolves.toEqual(
      expect.objectContaining({ botToken: TOKEN_B }),
    );
  });

  it("saves the workspace's name, cleaned, and none for a blank one", async () => {
    stubSlack(botResponse({ team: { id: TEAM_A, name: ' Test\u0007 team ' } }));
    const store = memoryStore();
    await install(store);
    expect(store.rows.get(`${TEAM_A}/${APP}`)).toEqual(
      expect.objectContaining({ teamName: 'Test team' }),
    );

    stubSlack(botResponse({ team: { id: TEAM_B, name: '  ' } }));
    await install(store);
    expect(store.rows.get(`${TEAM_B}/${APP}`)).toEqual(
      expect.objectContaining({ teamName: null }),
    );
  });

  it('stops every read after a disable, and a reinstall re-enables it', async () => {
    const store = memoryStore();
    await install(store);

    await disableSlackBotInstall(store, {
      teamId: TEAM_A,
      appId: APP,
      reason: 'app_uninstalled',
    });
    await expect(getSlackBotToken(TEAM_A, APP, { store })).resolves.toBeNull();
    const disabled = store.rows.get(`${TEAM_A}/${APP}`);
    expect(disabled).toEqual(
      expect.objectContaining({
        botTokenEnc: null,
        keyVersion: null,
        disabledAt: expect.any(Date),
        disabledReason: 'app_uninstalled',
      }),
    );

    await disableSlackBotInstall(store, {
      teamId: TEAM_A,
      appId: APP,
      reason: 'tokens_revoked',
    });
    expect(store.rows.get(`${TEAM_A}/${APP}`)?.disabledReason).toBe(
      'app_uninstalled',
    );
    await expect(
      disableSlackBotInstall(store, {
        teamId: TEAM_B,
        appId: APP,
        reason: 'app_uninstalled',
      }),
    ).resolves.toBeUndefined();
    expect(store.rows.has(`${TEAM_B}/${APP}`)).toBe(false);

    await install(store);
    await expect(getSlackBotToken(TEAM_A, APP, { store })).resolves.toEqual(
      expect.objectContaining({ botToken: TOKEN_A }),
    );
    expect(store.rows.get(`${TEAM_A}/${APP}`)).toEqual(
      expect.objectContaining({ disabledAt: null, disabledReason: null }),
    );
  });

  it('binds the ciphertext to its workspace', async () => {
    const store = memoryStore();
    await install(store);
    const rowA = store.rows.get(`${TEAM_A}/${APP}`);
    if (!rowA) throw new Error('expected a stored row for team A');
    store.rows.set(`${TEAM_B}/${APP}`, { ...rowA, teamId: TEAM_B });

    await expect(getSlackBotToken(TEAM_B, APP, { store })).rejects.toThrow();
  });

  it('keeps the token out of the redirect and every stored field', async () => {
    const store = memoryStore();
    const started = startedInstall();
    const result = await callback(started.params, started.cookie, store);
    const location = slackInstallCallbackResponse(result, {
      fallbackOrigin: ORIGIN,
      restartUrl: slackInstallStartUrl(new URL(ORIGIN), ORIGIN),
      callbackUrl: REDIRECT_URI,
    }).headers.get('location');

    expect(location).toBe(`${ORIGIN}/slack?status=installed`);
    expect(location).not.toContain(TOKEN_A);
    expect(inspect([...store.rows.values()], { depth: 8 })).not.toContain(
      TOKEN_A,
    );
  });

  it.each([
    [
      'a user-only response',
      {
        ok: true,
        app_id: APP,
        authed_user: {
          id: 'U0TESTUSR1',
          access_token: TOKEN_B,
          token_type: 'user',
        },
        team: { id: TEAM_A },
      },
    ],
    [
      'an Enterprise Grid org-wide install',
      botResponse({ team: null, is_enterprise_install: true }),
    ],
    [
      'a bot token with no team',
      (() => {
        const body = botResponse();
        return typeof body === 'object' && body !== null
          ? Object.fromEntries(
              Object.entries(body).filter(([name]) => name !== 'team'),
            )
          : body;
      })(),
    ],
  ])('reports installed and stores nothing for %s', async (_name, body) => {
    const store = memoryStore();
    stubSlack(body);
    await expect(install(store)).resolves.toBe('installed');
    expect(store.rows.size).toBe(0);
  });

  it('reports failed when encryption is not configured', async () => {
    const store = memoryStore();
    delete process.env.SECRET_ENCRYPTION_KEY_V1;
    await expect(install(store)).resolves.toBe('failed');
    expect(store.rows.size).toBe(0);
    expect(hasErrorLog()).toBe(true);
  });

  it('reports failed when the store rejects, without logging the envelope', async () => {
    const seen: string[] = [];
    const store: SlackBotInstallStore = {
      ...memoryStore(),
      upsert: (record) => {
        seen.push(record.botTokenEnc);
        return Promise.reject(
          new Error(`write failed for ${record.botTokenEnc}`),
        );
      },
    };
    await expect(install(store)).resolves.toBe('failed');
    expect(seen).toHaveLength(1);
    expect(inspect(logs, { depth: 8 })).not.toContain(seen[0]);
    expect(hasErrorLog()).toBe(true);
  });

  it.each([
    ['a lower-case team id', botResponse({ team: { id: 't0testaaaa' } })],
    [
      'a team id longer than 32',
      botResponse({ team: { id: `T${'0'.repeat(32)}` } }),
    ],
    ['a missing app id', botResponse({ app_id: undefined })],
    ['a missing bot user id', botResponse({ bot_user_id: undefined })],
    [
      'a refresh token with no expiry',
      botResponse({ refresh_token: REFRESH_A }),
    ],
    ['an expiry with no refresh token', botResponse({ expires_in: 43_200 })],
    [
      'a non-numeric expiry',
      botResponse({ refresh_token: REFRESH_A, expires_in: '43200' }),
    ],
  ])('reports failed and stores nothing for %s', async (_name, body) => {
    const store = memoryStore();
    stubSlack(body);
    await expect(install(store)).resolves.toBe('failed');
    expect(store.rows.size).toBe(0);
    expect(hasErrorLog()).toBe(true);
  });

  it('keeps the cancelled and rejected outcomes', async () => {
    const store = memoryStore();
    const started = startedInstall();
    await expect(
      callback(
        new URLSearchParams({ error: 'access_denied', state: started.state }),
        started.cookie,
        store,
      ),
    ).resolves.toEqual({
      kind: 'done',
      status: 'cancelled',
      frontendOrigin: ORIGIN,
    });

    stubSlack({ ok: false, error: 'invalid_code' });
    await expect(install(store)).resolves.toBe('failed');
    expect(store.rows.size).toBe(0);
  });
});

const HOUR_MS = 60 * 60_000;

/** Installs a rotating token for team A that expires 12 hours after install. */
async function installRotating(store: SlackBotInstallStore): Promise<Date> {
  stubSlack(botResponse({ refresh_token: REFRESH_A, expires_in: 43_200 }));
  await expect(install(store)).resolves.toBe('installed');
  const row = await store.read(TEAM_A, APP);
  if (row?.tokenExpiresAt == null) throw new Error('expected an expiry');
  return row.tokenExpiresAt;
}

describe('rotating Slack bot token', () => {
  it('stores the refresh token encrypted, with the expiry', async () => {
    const store = memoryStore();
    const before = Date.now();
    const expiresAt = await installRotating(store);

    const row = store.rows.get(`${TEAM_A}/${APP}`);
    expect(row?.refreshTokenEnc).toEqual(expect.any(String));
    expect(inspect(row, { depth: 8 })).not.toContain(REFRESH_A);
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 12 * HOUR_MS);
    await expect(getSlackBotToken(TEAM_A, APP, { store })).resolves.toEqual(
      expect.objectContaining({ botToken: TOKEN_A }),
    );
    expect(refreshRequests).toHaveLength(0);
  });

  it('refreshes a token past its expiry before use and saves the new pair', async () => {
    const store = memoryStore();
    const expiresAt = await installRotating(store);
    const later = new Date(expiresAt.getTime() + HOUR_MS);

    await expect(
      getSlackBotToken(TEAM_A, APP, { store, now: () => later }),
    ).resolves.toEqual({
      botToken: TOKEN_B,
      botUserId: BOT_USER,
      scopes: ['app_mentions:read', 'chat:write', 'reactions:write'],
    });
    expect(refreshRequests).toHaveLength(1);
    expect(Object.fromEntries(refreshRequests[0] ?? [])).toEqual({
      client_id: '0000.1111',
      client_secret: CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: REFRESH_A,
    });
    const row = store.rows.get(`${TEAM_A}/${APP}`);
    expect(row?.tokenExpiresAt).toEqual(
      new Date(later.getTime() + 12 * HOUR_MS),
    );
    expect(inspect(row, { depth: 8 })).not.toMatch(/sentinel/);

    // The new pair is stored: the next caller reuses it, and the next refresh
    // spends the new refresh token.
    await expect(
      getSlackBotToken(TEAM_A, APP, { store, now: () => later }),
    ).resolves.toEqual(expect.objectContaining({ botToken: TOKEN_B }));
    expect(refreshRequests).toHaveLength(1);
    await getSlackBotToken(TEAM_A, APP, {
      store,
      now: () => new Date(later.getTime() + 13 * HOUR_MS),
    });
    expect(refreshRequests[1]?.get('refresh_token')).toBe(REFRESH_B);
  });

  it('runs one refresh when two processes ask at once, and both get the new token', async () => {
    const store = memoryStore();
    const expiresAt = await installRotating(store);
    const later = (): Date => new Date(expiresAt.getTime() + HOUR_MS);
    // A second copy of the module has its own in-process state, as another
    // pod or the Slack worker would; only the store's lock is shared.
    let otherProcess: typeof getSlackBotToken | undefined;
    await jest.isolateModulesAsync(async () => {
      ({ getSlackBotToken: otherProcess } =
        await import('@/lib/slack/bot-token'));
    });
    if (otherProcess === undefined) throw new Error('expected a module copy');
    let release = (): void => undefined;
    refreshGate = new Promise((resolve) => {
      release = resolve;
    });

    const first = getSlackBotToken(TEAM_A, APP, { store, now: later });
    const second = otherProcess(TEAM_A, APP, { store, now: later });
    const sameProcess = getSlackBotToken(TEAM_A, APP, { store, now: later });
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();

    const tokens = await Promise.all([first, second, sameProcess]);
    expect(tokens.map((token) => token?.botToken)).toEqual([
      TOKEN_B,
      TOKEN_B,
      TOKEN_B,
    ]);
    expect(refreshRequests).toHaveLength(1);
  });

  it('disables the install when Slack refuses the refresh token', async () => {
    const store = memoryStore();
    const expiresAt = await installRotating(store);
    const later = (): Date => new Date(expiresAt.getTime() + HOUR_MS);
    refreshBody = { ok: false, error: 'invalid_refresh_token' };

    await expect(
      getSlackBotToken(TEAM_A, APP, { store, now: later }),
    ).resolves.toBeNull();
    expect(store.rows.get(`${TEAM_A}/${APP}`)).toEqual(
      expect.objectContaining({
        botTokenEnc: null,
        refreshTokenEnc: null,
        keyVersion: null,
        tokenExpiresAt: null,
        disabledAt: expect.any(Date),
        disabledReason: 'refresh_token_invalid',
      }),
    );
    await expect(
      getSlackBotToken(TEAM_A, APP, { store, now: later }),
    ).resolves.toBeNull();
    expect(refreshRequests).toHaveLength(1);
  });

  it('peeks at a valid token, and never refreshes or disables one due for refresh', async () => {
    const store = memoryStore();
    const expiresAt = await installRotating(store);
    await expect(peekSlackBotToken(TEAM_A, APP, { store })).resolves.toEqual(
      expect.objectContaining({ botToken: TOKEN_A }),
    );

    refreshBody = { ok: false, error: 'invalid_refresh_token' };
    const later = (): Date => new Date(expiresAt.getTime() + HOUR_MS);
    await expect(
      peekSlackBotToken(TEAM_A, APP, { store, now: later }),
    ).resolves.toBeNull();
    expect(refreshRequests).toHaveLength(0);
    expect(store.rows.get(`${TEAM_A}/${APP}`)).toEqual(
      expect.objectContaining({
        disabledAt: null,
        refreshTokenEnc: expect.any(String),
      }),
    );
  });
});

const CLEARED_COOKIE = `${SLACK_INSTALL_STATE_COOKIE}=; Path=/api/slack/callback; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;

function respond(result: SlackInstallCallbackResult): Response {
  return slackInstallCallbackResponse(result, {
    fallbackOrigin: 'https://fallback.test',
    restartUrl: slackInstallStartUrl(new URL(ORIGIN), 'https://fallback.test'),
    callbackUrl: REDIRECT_URI,
  });
}

/** The callback refused: nothing exchanged, nothing stored. */
function expectNothingDone(store: { rows: Map<string, Row> }): void {
  expect(exchangeRequests).toHaveLength(0);
  expect(store.rows.size).toBe(0);
}

function warnReasons(): unknown[] {
  return logs
    .filter((entry) => entry.level === 'warn')
    .map((entry) =>
      typeof entry.meta === 'object' && entry.meta !== null
        ? Reflect.get(entry.meta, 'reason')
        : undefined,
    );
}

function enableSplit(): void {
  setEnv('BACKEND_API_URL_PREFIX', 'https://api.example.test/agent');
  setEnv('BACKEND_API_URL_PREFIX_ENABLED', 'true');
}

describe('Slack install start', () => {
  it('mints a fresh nonce per start and signs the callback into state', () => {
    process.env.SLACK_APP_INSTALL_URL =
      'https://slack.com/oauth/v2/authorize?client_id=0000.1111&scope=chat:write&user_scope=users:read';
    const first = startSlackInstall({ routing: SAME_ORIGIN_ROUTING });
    const second = startSlackInstall({ routing: SAME_ORIGIN_ROUTING });
    if (first === null || second === null) throw new Error('expected starts');
    expect(first.cookie.value).not.toBe(second.cookie.value);

    const authorize = new URL(first.authorizeUrl);
    expect(authorize.origin + authorize.pathname).toBe(
      'https://slack.com/oauth/v2/authorize',
    );
    expect(authorize.searchParams.get('client_id')).toBe('0000.1111');
    expect(authorize.searchParams.get('scope')).toBe('chat:write');
    expect(authorize.searchParams.get('user_scope')).toBe('users:read');
    expect(authorize.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    const state = authorize.searchParams.get('state') ?? '';
    issuedSecrets.push(state, first.cookie.value, second.cookie.value);
    const inspected = inspectSlackInstallState(state, new Date());
    expect(inspected).toEqual({
      kind: 'verified',
      freshness: 'fresh',
      payload: expect.objectContaining({
        v: 1,
        kind: 'slack-install',
        frontendOrigin: ORIGIN,
        redirectUri: REDIRECT_URI,
      }),
    });
    // The raw nonce never enters the state.
    expect(state).not.toContain(first.cookie.value);
    expect(exchangeRequests).toHaveLength(0);
  });

  it('sets a host-only cookie on the callback path and redirects to Slack', () => {
    const start = startSlackInstall({ routing: SAME_ORIGIN_ROUTING });
    if (start === null) throw new Error('expected a start');
    issuedSecrets.push(start.cookie.value);
    const response = slackInstallStartResponse(start, `${ORIGIN}/slack`);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(start.authorizeUrl);
    expect(response.headers.get('set-cookie')).toBe(
      `${SLACK_INSTALL_STATE_COOKIE}=${start.cookie.value}; Path=/api/slack/callback; Max-Age=600; HttpOnly; SameSite=Lax; Secure`,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
  });

  it('scopes the cookie to the split callback path', () => {
    const start = startSlackInstall({
      routing: {
        completionOrigin: 'https://api.example.test',
        completionPath: '/agent/slack/callback',
        frontendOrigin: ORIGIN,
      },
    });
    if (start === null) throw new Error('expected a start');
    issuedSecrets.push(start.cookie.value);
    expect(start.cookie).toEqual(
      expect.objectContaining({
        path: '/agent/slack/callback',
        secure: true,
        maxAgeSeconds: 600,
      }),
    );
    expect(new URL(start.authorizeUrl).searchParams.get('redirect_uri')).toBe(
      'https://api.example.test/agent/slack/callback',
    );
  });

  it.each([
    ['no signing secret', () => delete process.env.BETTER_AUTH_SECRET],
    ['no install config', () => delete process.env.SLACK_APP_INSTALL_URL],
  ])('answers failed with no cookie when there is %s', (_name, unset) => {
    unset();
    const start = startSlackInstall({ routing: SAME_ORIGIN_ROUTING });
    expect(start).toBeNull();
    const response = slackInstallStartResponse(
      start,
      `${ORIGIN}/slack?status=failed`,
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/slack?status=failed`,
    );
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});

describe('Slack install lander link', () => {
  it('targets the same-origin start on the callback host', () => {
    const link = new URL(slackInstallStartUrl(new URL(ORIGIN), ORIGIN));
    expect(link.toString()).toBe(`${ORIGIN}/api/slack/install`);
    expect(link.host).toBe(
      new URL(
        SAME_ORIGIN_ROUTING.completionPath,
        SAME_ORIGIN_ROUTING.completionOrigin,
      ).host,
    );
  });

  it('targets the split start with the page origin as from', () => {
    enableSplit();
    const link = new URL(slackInstallStartUrl(new URL(ORIGIN), ORIGIN));
    expect(link.origin + link.pathname).toBe(
      'https://api.example.test/agent/slack/install',
    );
    expect(link.searchParams.get('from')).toBe(ORIGIN);
    const start = startSlackInstall({
      routing: {
        completionOrigin: 'https://api.example.test',
        completionPath: '/agent/slack/callback',
        frontendOrigin: ORIGIN,
      },
    });
    if (start === null) throw new Error('expected a start');
    issuedSecrets.push(start.cookie.value);
    const redirect = new URL(
      new URL(start.authorizeUrl).searchParams.get('redirect_uri') ?? '',
    );
    expect(link.host).toBe(redirect.host);
  });
});

describe('Slack install state', () => {
  const T0 = new Date('2026-11-24T12:00:00.000Z');
  const at = (offsetMs: number): Date => new Date(T0.getTime() + offsetMs);
  const minted = (): string => {
    const created = createSlackInstallState(
      { frontendOrigin: ORIGIN, redirectUri: REDIRECT_URI },
      T0,
    );
    if (created === null) throw new Error('expected a state');
    issuedSecrets.push(created.state, created.nonce);
    return created.state;
  };
  const freshness = (state: string, now: Date): unknown => {
    const inspected = inspectSlackInstallState(state, now);
    return inspected.kind === 'verified' ? inspected.freshness : inspected.kind;
  };

  it('is fresh for exactly ten minutes and up to thirty seconds ahead', () => {
    const state = minted();
    expect(freshness(state, at(10 * MINUTE_MS))).toBe('fresh');
    expect(freshness(state, at(10 * MINUTE_MS + 1))).toBe('expired');
    expect(freshness(state, at(-30_000))).toBe('fresh');
    expect(freshness(state, at(-30_001))).toBe('future');
  });

  it.each([
    ['an extra key', { extra: true }],
    ['a wrong version', { v: 2 }],
    ['a non-canonical frontend origin', { frontendOrigin: `${ORIGIN}/` }],
    ['a non-hex nonce hash', { nonceHash: 'z'.repeat(64) }],
  ])('treats a payload with %s as unverified', (_name, override) => {
    const state = signGitHubSetupState({
      v: 1,
      kind: 'slack-install',
      nonceHash: 'a'.repeat(64),
      frontendOrigin: ORIGIN,
      redirectUri: REDIRECT_URI,
      createdAt: T0.toISOString(),
      ...override,
    });
    expect(freshness(state ?? '', T0)).toBe('unverified');
  });
});

describe('Slack install callback refusals', () => {
  it.each([
    ['a forged state', () => 'e30.forged-signature'],
    [
      'a tampered state',
      () => {
        const [, signature] = startedInstall().state.split('.');
        const payload = Buffer.from(
          JSON.stringify({ v: 1, kind: 'slack-install' }),
        ).toString('base64url');
        return `${payload}.${signature ?? ''}`;
      },
    ],
    [
      'a GitHub setup state',
      () =>
        signGitHubSetupState({
          version: 1,
          orgExternalId: 'org',
          nonce: 'nonce',
          createdAt: new Date().toISOString(),
          origin: ORIGIN,
        }) ?? '',
    ],
  ])('refuses %s with no exchange', async (_name, makeState) => {
    const store = memoryStore();
    const started = startedInstall();
    const params = new URLSearchParams({
      code: 'test-code',
      state: makeState(),
    });
    await expect(callback(params, started.cookie, store)).resolves.toEqual({
      kind: 'done',
      status: 'failed',
      frontendOrigin: null,
    });
    expectNothingDone(store);
    expect(warnReasons()).toEqual(['state_unverified']);
  });

  it("refuses a state signed for another host's callback", async () => {
    const store = memoryStore();
    const started = startedInstall(undefined, {
      completionOrigin: 'https://other.test',
      completionPath: '/api/slack/callback',
      frontendOrigin: 'https://other.test',
    });
    await expect(
      callback(started.params, started.cookie, store),
    ).resolves.toEqual({
      kind: 'done',
      status: 'failed',
      frontendOrigin: null,
    });
    expectNothingDone(store);
    expect(warnReasons()).toEqual(['redirect_mismatch']);
  });

  it('refuses a missing cookie and a cookie from another attempt', async () => {
    const store = memoryStore();
    const started = startedInstall();
    const other = startedInstall();
    for (const cookie of [null, other.cookie, 'not-a-nonce']) {
      await expect(callback(started.params, cookie, store)).resolves.toEqual({
        kind: 'done',
        status: 'failed',
        frontendOrigin: ORIGIN,
      });
    }
    expectNothingDone(store);
    expect(warnReasons()).toEqual([
      'nonce_mismatch',
      'nonce_mismatch',
      'nonce_mismatch',
    ]);
  });

  it('shows expired for an attempt past its lifetime, with or without the cookie', async () => {
    const store = memoryStore();
    const started = startedInstall(new Date(Date.now() - 11 * MINUTE_MS));
    for (const cookie of [started.cookie, null]) {
      await expect(callback(started.params, cookie, store)).resolves.toEqual({
        kind: 'done',
        status: 'expired',
        frontendOrigin: ORIGIN,
      });
    }
    // A cancel after the lifetime is expired too: freshness is checked first.
    await expect(
      callback(
        new URLSearchParams({ error: 'access_denied', state: started.state }),
        started.cookie,
        store,
      ),
    ).resolves.toEqual(expect.objectContaining({ status: 'expired' }));
    expectNothingDone(store);
    expect(warnReasons()).toEqual([
      'state_expired',
      'state_expired',
      'state_expired',
    ]);
  });

  it('shows failed for a future-dated attempt', async () => {
    const store = memoryStore();
    const started = startedInstall(new Date(Date.now() + MINUTE_MS));
    await expect(
      callback(started.params, started.cookie, store),
    ).resolves.toEqual({
      kind: 'done',
      status: 'failed',
      frontendOrigin: ORIGIN,
    });
    expectNothingDone(store);
    expect(warnReasons()).toEqual(['state_future']);
  });

  it('refuses a replay without the cookie after a success', async () => {
    const store = memoryStore();
    const started = startedInstall();
    await expect(
      callback(started.params, started.cookie, store),
    ).resolves.toEqual(expect.objectContaining({ status: 'installed' }));
    expect(exchangeRequests).toHaveLength(1);
    expect(exchangeRequests[0]?.get('redirect_uri')).toBe(REDIRECT_URI);

    await expect(callback(started.params, null, store)).resolves.toEqual(
      expect.objectContaining({ status: 'failed' }),
    );
    expect(exchangeRequests).toHaveLength(1);
  });
});

describe('Slack-side installs (no state)', () => {
  it.each([
    ['no state', new URLSearchParams({ code: 'test-code' })],
    ['an empty state', new URLSearchParams({ code: 'test-code', state: '' })],
  ])('restarts through the start route for %s', async (_name, params) => {
    const store = memoryStore();
    const result = await callback(params, null, store);
    expect(result).toEqual({ kind: 'restart' });
    const response = respond(result);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/api/slack/install`,
    );
    expect(response.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
    expectNothingDone(store);
    expect(warnReasons()).toEqual([]);
  });

  it('restarts on the split callback host with the fallback origin as from', () => {
    enableSplit();
    const location = new URL(
      respond({ kind: 'restart' }).headers.get('location') ?? '',
    );
    expect(location.origin + location.pathname).toBe(
      'https://api.example.test/agent/slack/install',
    );
    expect(location.searchParams.get('from')).toBe('https://fallback.test');
  });

  it.each([
    ['access_denied', 'cancelled'],
    ['invalid_scope', 'failed'],
  ])('reports %s as %s without a second trip', async (error, status) => {
    const store = memoryStore();
    await expect(
      callback(new URLSearchParams({ error }), null, store),
    ).resolves.toEqual({ kind: 'done', status, frontendOrigin: null });
    expectNothingDone(store);
  });

  it('reports failed for a bare hit and for a return that already had our cookie', async () => {
    const store = memoryStore();
    const started = startedInstall();
    await expect(callback(new URLSearchParams(), null, store)).resolves.toEqual(
      { kind: 'done', status: 'failed', frontendOrigin: null },
    );
    await expect(
      callback(
        new URLSearchParams({ code: 'test-code' }),
        started.cookie,
        store,
      ),
    ).resolves.toEqual({
      kind: 'done',
      status: 'failed',
      frontendOrigin: null,
    });
    expectNothingDone(store);
    expect(warnReasons()).toEqual(['stateless_no_code', 'stateless_loop']);
  });
});

describe('Slack install return and cookie', () => {
  it('returns to the signed origin once the state verifies', async () => {
    const store = memoryStore();
    const started = startedInstall(undefined, {
      ...SAME_ORIGIN_ROUTING,
      frontendOrigin: 'https://page.example.test',
    });
    const response = respond(
      await callback(started.params, started.cookie, store),
    );
    expect(response.headers.get('location')).toBe(
      'https://page.example.test/slack?status=installed',
    );
  });

  it('returns an unverified state to the fallback origin', async () => {
    const store = memoryStore();
    const response = respond(
      await callback(
        new URLSearchParams({ code: 'test-code', state: 'e30.forged' }),
        null,
        store,
      ),
    );
    expect(response.headers.get('location')).toBe(
      'https://fallback.test/slack?status=failed',
    );
  });

  it('returns a signed origin that is no longer trusted to the fallback origin', async () => {
    setEnv('NODE_ENV', 'production');
    setEnv('BETTER_AUTH_URL', ORIGIN);
    const store = memoryStore();
    const started = startedInstall(undefined, {
      ...SAME_ORIGIN_ROUTING,
      frontendOrigin: 'https://untrusted.test',
    });
    const result = await callback(started.params, started.cookie, store);
    expect(result).toEqual({
      kind: 'done',
      status: 'installed',
      frontendOrigin: null,
    });
    expect(respond(result).headers.get('location')).toBe(
      'https://fallback.test/slack?status=installed',
    );
  });

  it('clears the cookie and carries no secret on every response', async () => {
    const store = memoryStore();
    const started = startedInstall();
    const results = [
      await callback(started.params, started.cookie, store),
      await callback(started.params, null, store),
      await callback(new URLSearchParams({ code: 'test-code' }), null, store),
      await callback(new URLSearchParams(), null, store),
    ];
    for (const result of results) {
      const response = respond(result);
      expect(response.status).toBe(303);
      expect(response.headers.get('set-cookie')).toBe(CLEARED_COOKIE);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      const location = response.headers.get('location') ?? '';
      for (const secret of [
        started.state,
        started.cookie,
        'test-code',
        TOKEN_A,
      ]) {
        expect(location).not.toContain(secret);
      }
    }
  });
});

describe('forwarded workspaces (CAN-7905)', () => {
  const TEAM_FWD = 'T0TESTFWD1';

  beforeEach(() => {
    setEnv('SLACK_EVENTS_FORWARD_TEAM_IDS', `${TEAM_FWD}, T0TESTFWD2`);
  });

  const refusals = (): unknown[] =>
    logs
      .filter((entry) => entry.message === 'Slack install refused')
      .map((entry) => entry.meta);

  it.each([
    ['with a bot token', botResponse({ team: { id: TEAM_FWD } })],
    [
      'without a bot token',
      botResponse({ team: { id: TEAM_FWD }, token_type: 'user' }),
    ],
  ])(
    'a forwarded team %s saves nothing and returns status=forwarded',
    async (_label, body) => {
      stubSlack(body);
      const store = memoryStore();
      const started = startedInstall();
      const result = await callback(started.params, started.cookie, store);
      expect(result).toEqual(
        expect.objectContaining({ kind: 'done', status: 'forwarded' }),
      );
      expect(store.rows.size).toBe(0);
      expect(respond(result).headers.get('location')).toBe(
        `${ORIGIN}/slack?status=forwarded`,
      );
      expect(refusals()).toEqual([
        { teamId: TEAM_FWD, reason: 'forwarded_workspace' },
      ]);
      expect(
        logs.find((entry) => entry.message === 'Slack install refused')?.level,
      ).toBe('warn');
      // The exchange is the only Slack call: nothing is revoked after it.
      expect(exchangeRequests).toHaveLength(1);
      expect(refreshRequests).toHaveLength(0);
      expect(jest.mocked(globalThis.fetch).mock.calls).toHaveLength(1);
    },
  );

  it('another team still installs with the list set', async () => {
    const store = memoryStore();
    await expect(install(store)).resolves.toBe('installed');
    expect(store.rows.has(`${TEAM_A}/${APP}`)).toBe(true);
    expect(refusals()).toEqual([]);
  });
});
