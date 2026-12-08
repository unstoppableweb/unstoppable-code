/**
 * Golden: Sign in with Slack account links (CAN-7606).
 *
 * Drives the link start service (`startSlackLink`) and the callback service
 * (`completeSlackLink`) behind `/api/v1/slack/link/{start,callback}` over an
 * in-memory link store, with a stubbed `openid.connect.token` and a local
 * JWKS signed by a key generated here. Pins that:
 * - start takes exactly one of `remoteId` or `intent`, refuses before any
 *   write when the gate or config is off, redeems an intent once, pins the
 *   callback URL and scopes the state cookie to its pathname (split and
 *   same-origin), asks Slack for `openid` only, and caps pending attempts;
 * - the callback links only for the attempt's own cookie and browser
 *   session, consumes the attempt once, and answers each outcome
 *   (`linked`, `cancelled`, `not_installed`, `failed`, `expired`,
 *   `unavailable`) for its cause, including a forged, replayed or foreign
 *   state, a wrong nonce, audience, issuer, signature or algorithm, a token
 *   endpoint failure, a claim that isn't a Slack id, a missing install, an
 *   unpaired computer, the gate off and a disabled client;
 * - a workspace in `SLACK_EVENTS_FORWARD_TEAM_IDS` (CAN-7905) is refused as
 *   `forwarded_workspace` before the install check, creates no link or
 *   connection, returns to the attempt's origin (the route turns the outcome
 *   into `?slack=forwarded_workspace`) and cannot be replayed, while another
 *   workspace still links;
 * - the link transaction locks the Slack user key before the account+team
 *   key, supersedes the active links on either key (another account's
 *   included) and revokes their connections, and rolls everything back as
 *   `failed` when the connection store refuses;
 * - Change computer (`moveAccountSlackLink`) moves only the caller's own
 *   active link, only to the caller's own paired computer, under the
 *   connection lock, replacing the connection's policy with the new
 *   computer's; it refuses a paused link and rolls back as not found when
 *   the link was ended or its connection revoked, and a connect intent
 *   (`mintAccountSlackLinkIntent`) mints only for the caller's own paired
 *   computer; their routes refuse a signed-out caller (401) and answer
 *   404 with Slack not offered, before any write, take the link from the
 *   path (never the body) and answer 404 for another account's link;
 * - the desktop hand-off (`/slack/connect?intent=…`) answers 303 only to
 *   Slack's own sign-in with the state cookie, returns a spent or foreign
 *   intent to the normal section, a refusal as its `?slack=` outcome, and a
 *   request that can't start here to Integrations with the intent unspent;
 * - the Slack connection's policy validates, expands to no tool and reaches
 *   no organization, managed host or other computer;
 * - no code, token, id_token, state, nonce or intent reaches a log line or
 *   the redirect.
 * The Prisma adapter is outside jest's reach (the generated client is
 * mocked); the memory store stands in for it, including the connection
 * policy replace, which has its own goldens.
 */

import { inspect } from 'node:util';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWK,
} from 'jose';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { slackHandoffResponse } from '@/lib/slack/link/handoff';
import {
  expandPolicyTools,
  validateConnectionPolicy,
} from '@/lib/oauth-server/connection-policy';
import type { GitHubCloudInstallRouting } from '@/lib/github/cloud-install-state';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import type { NewSlackLinkAttempt } from '@/lib/slack/link/attempts';
import { buildSlackConnectionPolicy } from '@/lib/slack/link/connection-policy';
import {
  completeSlackLink,
  type SlackLinkCallbackDeps,
  type SlackLinkOutcome,
} from '@/lib/slack/link/link-service';
import type {
  SlackLinkCommitInput,
  SlackLinkComputer,
  SlackLinkStore,
  SlackLinkTx,
} from '@/lib/slack/link/link-store';
import { moveAccountSlackLink } from '@/lib/slack/link/move';
import type { SlackOidcDeps } from '@/lib/slack/link/oidc';
import { mintAccountSlackLinkIntent } from '@/lib/slack/link/settings';
import {
  handleSlackLinkIntent,
  handleSlackLinkMove,
} from '@/lib/slack/link/settings-routes';
import {
  parseSlackLinkStartBody,
  startSlackLink,
  type SlackLinkStartDeps,
  type SlackLinkStartResult,
} from '@/lib/slack/link/start';
import { hashLinkSecret } from '@/lib/slack/link/tokens';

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

// Every write here goes through the memory store; nothing reaches Prisma.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The settings module's read side (computers, presence, admission); the
// intent mint under test never calls them.
jest.mock('@/lib/external-agents/computers', () => ({}));
jest.mock('@/lib/device-relay/hosted-token', () => ({}));
jest.mock('@/lib/mcp-server/remotes/direct/admission-user', () => ({}));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({}));

// The settings routes: a session and the Slack offer the case sets, and
// the move and intent services over the case's memory store when a route
// calls them without deps.
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: async () => mockSession,
}));
jest.mock('@/lib/slack/link/offered', () => ({
  slackOffered: async () => mockSlackOffered,
}));
jest.mock('@/lib/slack/link/move', () => {
  const actual = jest.requireActual<typeof import('@/lib/slack/link/move')>(
    '@/lib/slack/link/move',
  );
  return {
    ...actual,
    moveAccountSlackLink: (
      userId: number,
      linkId: string,
      remoteId: string,
      deps?: import('@/lib/slack/link/move').SlackLinkMoveDeps,
    ) =>
      actual.moveAccountSlackLink(
        userId,
        linkId,
        remoteId,
        deps ?? mockRouteMoveDeps(),
      ),
  };
});
jest.mock('@/lib/slack/link/settings', () => {
  const actual = jest.requireActual<typeof import('@/lib/slack/link/settings')>(
    '@/lib/slack/link/settings',
  );
  return {
    ...actual,
    mintAccountSlackLinkIntent: (
      userId: number,
      remoteId: string,
      deps?: Parameters<typeof actual.mintAccountSlackLinkIntent>[2],
    ) =>
      actual.mintAccountSlackLinkIntent(
        userId,
        remoteId,
        deps ?? mockRouteMintDeps(),
      ),
  };
});

jest.mock('@/lib/oauth-server/connections', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@/lib/oauth-server/connections',
  ),
  replaceConnectionPolicy: (_tx: unknown, input: PolicyReplaceInput) =>
    mockReplaceConnectionPolicy(input),
}));

// Made-up fixtures; never real Slack ids or secrets.
const CLIENT_ID = '1111111111.2222222222';
const CLIENT_SECRET = 'sentinel-client-secret-0000';
const APP = 'A0TESTAPP1';
const TEAM_A = 'T0TESTAAAA';
const TEAM_B = 'T0TESTBBBB';
const SLACK_USER = 'U0TESTUSR1';
const ENTERPRISE = 'E0TESTENT1';
const CODE = 'sentinel-auth-code-0000000000';
const ACCESS_TOKEN = 'xoxp-sentinel-access-token-0000';
const USER_ID = 7;
const OTHER_USER_ID = 8;
const USER_EXTERNAL_ID = 'user-ext-0007';
const SESSION_ID = '501';
const FRONTEND = 'https://app.example.test';
const SAME_ORIGIN_ROUTING: GitHubCloudInstallRouting = {
  completionOrigin: FRONTEND,
  completionPath: '/api/v1/slack/link/callback',
  frontendOrigin: FRONTEND,
};
const SPLIT_ROUTING: GitHubCloudInstallRouting = {
  completionOrigin: 'https://api.example.test',
  completionPath: '/agent/v1/slack/link/callback',
  frontendOrigin: FRONTEND,
};
const COMPUTER: SlackLinkComputer = {
  agentRemoteIdentityId: 41,
  remoteId: '00000000-0000-4000-8000-000000000041',
  paired: true,
};
const OTHER_COMPUTER: SlackLinkComputer = {
  agentRemoteIdentityId: 42,
  remoteId: '00000000-0000-4000-8000-000000000042',
  paired: false,
};
const NOW = new Date('2026-11-23T12:00:00.000Z');
const IDENTITY = {
  brand: 'canopy' as const,
  origin: FRONTEND,
  issuer: { brand: 'canopy' as const, issuerUrl: `${FRONTEND}/oauth` },
  resources: {
    account: `${FRONTEND}/mcp/account`,
    tasks: `${FRONTEND}/mcp/tasks`,
  },
};

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

interface AttemptRow extends NewSlackLinkAttempt {
  id: number;
  consumedAt: Date | null;
}

interface LinkRow {
  id: number;
  userId: number;
  installTeamId: string;
  userTeamId: string;
  slackUserId: string;
  enterpriseId: string | null;
  appId: string;
  teamName: string;
  agentRemoteIdentityId: number;
  agentConnectionId: number;
  unlinkedAt: Date | null;
  unlinkReason: string | null;
}

interface ConnectionRow {
  id: number;
  externalId: string;
  userId: number;
  status: 'ACTIVE' | 'PAUSED' | 'REVOKED' | 'EXPIRED';
  clientName: string;
  server: 'tasks';
  policy: unknown;
  resourceUrl: string;
  redirectUri: string;
}

interface IntentRow {
  tokenHash: string;
  userId: number;
  agentRemoteIdentityId: number;
  expiresAt: Date;
  consumedAt: Date | null;
}

interface State {
  attempts: AttemptRow[];
  links: LinkRow[];
  connections: ConnectionRow[];
  intents: IntentRow[];
  installs: Map<string, boolean>;
  client: { id: number; isEnabled: boolean } | null;
}

class MemoryLinkStore implements SlackLinkStore {
  state: State = {
    attempts: [],
    links: [],
    connections: [],
    intents: [],
    installs: new Map([[`${TEAM_A}:${APP}`, true]]),
    client: null,
  };
  computers = new Map<number, SlackLinkComputer[]>([
    [USER_ID, [COMPUTER, OTHER_COMPUTER]],
  ]);
  locks: string[] = [];
  refuseConnection: string | null = null;
  ensureCalls = 0;
  private nextId = 100;

  private id(): number {
    this.nextId += 1;
    return this.nextId;
  }

  async createAttempt(
    attempt: NewSlackLinkAttempt,
    now: Date,
  ): Promise<{ ok: true } | { ok: false; reason: 'too_many_attempts' }> {
    this.state.attempts = this.state.attempts.filter(
      (row) =>
        row.userId !== attempt.userId ||
        (row.expiresAt > now &&
          row.consumedAt === null &&
          row.sessionId !== attempt.sessionId),
    );
    const pending = this.state.attempts.filter(
      (row) => row.userId === attempt.userId,
    ).length;
    if (pending >= 5) return { ok: false, reason: 'too_many_attempts' };
    this.state.attempts.push({ ...attempt, id: this.id(), consumedAt: null });
    return { ok: true };
  }

  async findAttempt(stateHash: string): Promise<AttemptRow | null> {
    const row = this.state.attempts.find((a) => a.stateHash === stateHash);
    return row ? { ...row } : null;
  }

  async consumeAttempt(id: number, now: Date): Promise<boolean> {
    const row = this.state.attempts.find((a) => a.id === id);
    if (!row || row.consumedAt !== null || row.expiresAt <= now) return false;
    row.consumedAt = now;
    return true;
  }

  async redeemIntent(
    userId: number,
    intent: string,
    now: Date,
  ): Promise<{ ok: true; agentRemoteIdentityId: number } | { ok: false }> {
    const row = this.state.intents.find(
      (i) =>
        i.tokenHash === hashLinkSecret(intent) &&
        i.userId === userId &&
        i.consumedAt === null &&
        i.expiresAt > now,
    );
    if (!row) return { ok: false };
    row.consumedAt = now;
    return { ok: true, agentRemoteIdentityId: row.agentRemoteIdentityId };
  }

  async findComputer(
    userId: number,
    lookup: { remoteId: string } | { agentRemoteIdentityId: number },
  ): Promise<SlackLinkComputer | null> {
    const own = this.computers.get(userId) ?? [];
    return (
      own.find((computer) =>
        'remoteId' in lookup
          ? computer.remoteId === lookup.remoteId
          : computer.agentRemoteIdentityId === lookup.agentRemoteIdentityId,
      ) ?? null
    );
  }

  async isInstallEnabled(teamId: string, appId: string): Promise<boolean> {
    return this.state.installs.get(`${teamId}:${appId}`) === true;
  }

  async ensureFirstPartyClient(): Promise<void> {
    this.ensureCalls += 1;
    this.state.client ??= { id: 9, isEnabled: true };
  }

  async transaction<T>(fn: (tx: SlackLinkTx) => Promise<T>): Promise<T> {
    const snapshot = structuredClone({
      links: this.state.links,
      connections: this.state.connections,
    });
    try {
      return await fn(this.tx());
    } catch (error) {
      this.state.links = snapshot.links;
      this.state.connections = snapshot.connections;
      throw error;
    }
  }

  private tx(): SlackLinkTx {
    return {
      lockSlackUser: async (appId, userTeamId, slackUserId) => {
        this.locks.push(`slack-user:${appId}:${userTeamId}:${slackUserId}`);
      },
      lockAccountTeam: async (userId, installTeamId) => {
        this.locks.push(`account-team:${userId}:${installTeamId}`);
      },
      readFirstPartyClient: async () =>
        this.state.client ? { ...this.state.client } : null,
      findActiveLinks: async (keys) =>
        this.state.links
          .filter(
            (link) =>
              link.unlinkedAt === null &&
              ((link.appId === keys.appId &&
                link.userTeamId === keys.userTeamId &&
                link.slackUserId === keys.slackUserId) ||
                (link.userId === keys.userId &&
                  link.installTeamId === keys.installTeamId)),
          )
          .map((link) => ({ id: link.id })),
      supersede: async (linkId, now) => {
        const link = this.state.links.find((l) => l.id === linkId);
        if (!link || link.unlinkedAt !== null) return;
        link.unlinkedAt = now;
        link.unlinkReason = 'superseded';
        const connection = this.state.connections.find(
          (c) => c.id === link.agentConnectionId,
        );
        if (connection) connection.status = 'REVOKED';
      },
      createConnection: async ({ commit }) => {
        if (this.refuseConnection !== null) {
          return { ok: false, error: this.refuseConnection };
        }
        const id = this.id();
        const externalId = `conn-${id}`;
        this.state.connections.push({
          id,
          externalId,
          userId: commit.userId,
          status: 'ACTIVE',
          clientName: 'Slack',
          server: 'tasks',
          policy: commit.connection.policy,
          resourceUrl: commit.connection.resourceUrl,
          redirectUri: commit.connection.redirectUri,
        });
        return { ok: true, id, externalId };
      },
      createLink: async ({ agentConnectionId, commit }) => {
        this.state.links.push(
          linkRowFrom(this.id(), agentConnectionId, commit),
        );
        return { externalId: linkExternalIdFor(agentConnectionId) };
      },
    };
  }

  /** POLICY_CHANGED events the policy replace stand-in records. */
  events: { agentConnectionId: number; eventType: 'POLICY_CHANGED' }[] = [];
  /** Runs inside the connection lock, as a concurrent writer would. */
  onConnectionLock: (() => void) | null = null;
  /** The policy replace stand-in throws as an organization refusal would. */
  refuseInclusion = false;

  /** Move's transaction over the memory rows; a throw rolls it back. */
  async oauthTransaction<T>(fn: (tx: OAuthDb) => Promise<T>): Promise<T> {
    const snapshot = structuredClone({
      links: this.state.links,
      connections: this.state.connections,
      events: this.events,
    });
    try {
      return await fn(this.oauthTx());
    } catch (error) {
      this.state.links = snapshot.links;
      this.state.connections = snapshot.connections;
      this.events = snapshot.events;
      throw error;
    }
  }

  private oauthTx(): OAuthDb {
    const tx = {
      // lockAndLoadAgentConnection: SELECT … FOR UPDATE, then the row.
      $queryRaw: async (sql: { values: unknown[] }) => {
        const id = sql.values[0];
        this.locks.push(`connection:${String(id)}`);
        this.onConnectionLock?.();
        return this.state.connections.some((c) => c.id === id) ? [{ id }] : [];
      },
      agentConnection: {
        findUnique: async ({ where }: { where: { id: number } }) => {
          const row = this.state.connections.find((c) => c.id === where.id);
          return row ? { ...row } : null;
        },
      },
      channelAccountLink: {
        findFirst: async ({
          where,
        }: {
          where: {
            channel: 'slack';
            externalId: string;
            userId: number;
            unlinkedAt: null;
          };
        }) => {
          const link = this.state.links.find(
            (l) =>
              where.channel === 'slack' &&
              linkExternalId(l) === where.externalId &&
              l.userId === where.userId &&
              l.unlinkedAt === null,
          );
          return link
            ? { id: link.id, agentConnectionId: link.agentConnectionId }
            : null;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { id: number; channel: 'slack'; unlinkedAt: null };
          data: { agentRemoteIdentityId: number };
        }) => {
          const link = this.state.links.find(
            (l) =>
              where.channel === 'slack' &&
              l.id === where.id &&
              l.unlinkedAt === null,
          );
          if (!link) return { count: 0 };
          link.agentRemoteIdentityId = data.agentRemoteIdentityId;
          return { count: 1 };
        },
      },
    };
    return tx as unknown as OAuthDb;
  }

  seedLink(row: Omit<LinkRow, 'id' | 'agentConnectionId'>): LinkRow {
    const connectionId = this.id();
    this.state.connections.push({
      id: connectionId,
      externalId: `conn-${connectionId}`,
      userId: row.userId,
      status: 'ACTIVE',
      clientName: 'Slack',
      server: 'tasks',
      policy: null,
      resourceUrl: IDENTITY.resources.tasks,
      redirectUri: '',
    });
    const link: LinkRow = {
      ...row,
      id: this.id(),
      agentConnectionId: connectionId,
    };
    this.state.links.push(link);
    return link;
  }
}

/** The external id `createLink` answers with: UUID-shaped, as routes check. */
function linkExternalIdFor(agentConnectionId: number): string {
  return `00000000-0000-4000-8000-${String(agentConnectionId).padStart(12, '0')}`;
}

function linkExternalId(link: LinkRow): string {
  return linkExternalIdFor(link.agentConnectionId);
}

interface PolicyReplaceInput {
  readonly connection: { readonly id: number; readonly status: string };
  readonly policy: unknown;
}

/** The store the policy replace stand-in writes to, set per move. */
let policyStore: MemoryLinkStore | null = null;

/** What the mocked session and Slack offer answer the routes. */
const SIGNED_IN = { ok: true as const, user: { id: USER_ID } };
let mockSession:
  | typeof SIGNED_IN
  | { readonly ok: false; readonly response: Response } = SIGNED_IN;
let mockSlackOffered = true;
/** The memory store a route's service call uses, and its intent mint. */
let mockRouteStore: MemoryLinkStore | null = null;
const mintedIntent = {
  ok: true as const,
  intent: 'sentinel-intent-0000',
  expiresAt: NOW,
};
const mockRouteMint = jest.fn(async () => mintedIntent);

function routeStore(): MemoryLinkStore {
  if (!mockRouteStore) throw new Error('route case has no store');
  return mockRouteStore;
}

function mockRouteMoveDeps(): import('@/lib/slack/link/move').SlackLinkMoveDeps {
  const store = routeStore();
  policyStore = store;
  return {
    store,
    transaction: store.oauthTransaction.bind(store),
    catalog: MCP_POLICY_CATALOG,
    now: () => NOW,
  };
}

function mockRouteMintDeps(): {
  store: MemoryLinkStore;
  mint: typeof mockRouteMint;
} {
  return { store: routeStore(), mint: mockRouteMint };
}

/**
 * The policy replace over the memory rows: like `replaceConnectionPolicy`,
 * it refuses a revoked or expired connection, else writes the policy and
 * records POLICY_CHANGED.
 */
async function mockReplaceConnectionPolicy(
  input: PolicyReplaceInput,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const { status, id } = input.connection;
  if (status === 'REVOKED' || status === 'EXPIRED')
    return { ok: false, error: 'failed_precondition' };
  if (policyStore?.refuseInclusion === true) {
    const { OrganizationInclusionRefusal } = jest.requireActual<
      typeof import('@/lib/oauth-server/connections')
    >('@/lib/oauth-server/connections');
    throw new OrganizationInclusionRefusal();
  }
  const row = policyStore?.state.connections.find((c) => c.id === id);
  if (!policyStore || !row) return { ok: false, error: 'not_found' };
  row.policy = input.policy;
  policyStore.events.push({
    agentConnectionId: id,
    eventType: 'POLICY_CHANGED',
  });
  return { ok: true, value: input.connection };
}

function linkRowFrom(
  id: number,
  agentConnectionId: number,
  commit: SlackLinkCommitInput,
): LinkRow {
  return {
    id,
    userId: commit.userId,
    installTeamId: commit.installTeamId,
    userTeamId: commit.userTeamId,
    slackUserId: commit.slackUserId,
    enterpriseId: commit.enterpriseId,
    appId: commit.appId,
    teamName: commit.teamName,
    agentRemoteIdentityId: commit.computer.agentRemoteIdentityId,
    agentConnectionId,
    unlinkedAt: null,
    unlinkReason: null,
  };
}

// ---------------------------------------------------------------------------
// Slack stubs
// ---------------------------------------------------------------------------

interface Keys {
  privateKey: CryptoKey;
  jwks: { keys: JWK[] };
}

async function makeKeys(alg: 'RS256' = 'RS256'): Promise<Keys> {
  const pair = await generateKeyPair(alg, { extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  return {
    privateKey: pair.privateKey,
    jwks: { keys: [{ ...jwk, kid: 'test-key', alg, use: 'sig' }] },
  };
}

let slackKeys: Keys;
let strangerKeys: Keys;

beforeAll(async () => {
  slackKeys = await makeKeys();
  strangerKeys = await makeKeys();
});

interface TokenOptions {
  nonce?: string;
  audience?: string;
  issuer?: string;
  keys?: Keys;
  teamId?: string;
  userId?: string;
  enterpriseId?: string;
  teamName?: string;
  expiresAt?: Date;
}

async function idToken(options: TokenOptions): Promise<string> {
  const claims: Record<string, unknown> = {
    'https://slack.com/team_id': options.teamId ?? TEAM_A,
    'https://slack.com/user_id': options.userId ?? SLACK_USER,
    'https://slack.com/team_name': options.teamName ?? '  Example\u0007 Team  ',
    ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
    ...(options.enterpriseId === undefined
      ? {}
      : { 'https://slack.com/enterprise_id': options.enterpriseId }),
  };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(options.issuer ?? 'https://slack.com')
    .setAudience(options.audience ?? CLIENT_ID)
    .setSubject(SLACK_USER)
    .setIssuedAt(Math.floor(NOW.getTime() / 1000) - 5)
    .setExpirationTime(
      Math.floor(
        (options.expiresAt ?? new Date(NOW.getTime() + 300_000)).getTime() /
          1000,
      ),
    )
    .sign((options.keys ?? slackKeys).privateKey);
}

type TokenReply =
  | { kind: 'token'; options?: TokenOptions; raw?: string }
  | { kind: 'rejected' }
  | { kind: 'http'; status: number }
  | { kind: 'throw' };

interface SlackStub {
  deps: SlackOidcDeps;
  requests: URLSearchParams[];
}

function slackStub(
  reply: (nonce: string) => Promise<TokenReply> | TokenReply,
  nonce: () => string,
): SlackStub {
  const requests: URLSearchParams[] = [];
  const fetchStub = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      expect(String(input)).toBe('https://slack.com/api/openid.connect.token');
      const body = init?.body;
      requests.push(
        new URLSearchParams(typeof body === 'string' ? body : String(body)),
      );
      const answer = await reply(nonce());
      switch (answer.kind) {
        case 'throw':
          throw new Error('timeout');
        case 'http':
          return new Response('{}', { status: answer.status });
        case 'rejected':
          return Response.json({ ok: false, error: 'invalid_code' });
        case 'token':
          return Response.json({
            ok: true,
            access_token: ACCESS_TOKEN,
            token_type: 'Bearer',
            id_token:
              answer.raw ??
              (await idToken({ nonce: nonce(), ...answer.options })),
          });
      }
    },
  );
  return {
    deps: { fetch: fetchStub, jwks: createLocalJWKSet(slackKeys.jwks) },
    requests,
  };
}

// ---------------------------------------------------------------------------
// Flow helpers
// ---------------------------------------------------------------------------

const config = (): {
  clientId: string;
  clientSecret: string;
  appId: string;
} => ({
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  appId: APP,
});

function startDeps(
  store: MemoryLinkStore,
  overrides: Partial<SlackLinkStartDeps> = {},
): SlackLinkStartDeps {
  return {
    store,
    config,
    gateEnabled: async () => true,
    brandLinkable: (brand) => brand === 'canopy',
    ...overrides,
  };
}

interface Started {
  state: string;
  nonce: string;
  cookie: string;
  result: Extract<SlackLinkStartResult, { ok: true }>;
}

async function start(
  store: MemoryLinkStore,
  options: {
    routing?: GitHubCloudInstallRouting;
    sessionId?: string;
    now?: Date;
  } = {},
): Promise<Started> {
  const result = await startSlackLink(
    {
      userId: USER_ID,
      sessionId: options.sessionId ?? SESSION_ID,
      body: { remoteId: COMPUTER.remoteId },
      routing: options.routing ?? SAME_ORIGIN_ROUTING,
      brand: 'canopy',
      now: options.now ?? NOW,
    },
    startDeps(store),
  );
  if (!result.ok) throw new Error(`start refused: ${result.reason}`);
  const url = new URL(result.authorizeUrl);
  const state = url.searchParams.get('state') ?? '';
  const nonce = url.searchParams.get('nonce') ?? '';
  return { state, nonce, cookie: result.cookie.value, result };
}

interface CallbackOptions {
  params?: Record<string, string>;
  cookie?: string | null;
  session?: { userId: number; sessionId: string } | null;
  reply?: TokenReply;
  deps?: Partial<SlackLinkCallbackDeps>;
  now?: Date;
}

async function callback(
  store: MemoryLinkStore,
  started: Started,
  options: CallbackOptions = {},
): Promise<{
  outcome: SlackLinkOutcome;
  stub: SlackStub;
  clear: boolean;
  origin: string | null;
}> {
  const stub = slackStub(
    () => options.reply ?? { kind: 'token' },
    () => started.nonce,
  );
  const params = new URLSearchParams(
    options.params ?? { code: CODE, state: started.state },
  );
  const session =
    options.session === undefined
      ? { userId: USER_ID, sessionId: SESSION_ID }
      : options.session;
  const result = await completeSlackLink(
    {
      params,
      stateCookie:
        options.cookie === undefined ? started.cookie : options.cookie,
      session:
        session === null
          ? null
          : { ...session, userExternalId: USER_EXTERNAL_ID },
      now: options.now ?? new Date(NOW.getTime() + 30_000),
    },
    {
      store,
      oidc: stub.deps,
      config,
      gateEnabled: async () => true,
      forwardedTeamIds: () => new Set<string>(),
      identityFor: (brand) => (brand === 'canopy' ? IDENTITY : null),
      catalog: MCP_POLICY_CATALOG,
      ...options.deps,
    },
  );
  return {
    outcome: result.outcome,
    stub,
    clear: result.clearCookie !== null,
    origin: result.frontendOrigin,
  };
}

function activeLinks(store: MemoryLinkStore): LinkRow[] {
  return store.state.links.filter((link) => link.unlinkedAt === null);
}

beforeEach(() => {
  logs.length = 0;
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

describe('start', () => {
  it('takes exactly one of remoteId or intent', () => {
    expect(parseSlackLinkStartBody({ remoteId: 'r' })).toEqual({
      remoteId: 'r',
    });
    expect(parseSlackLinkStartBody({ intent: 'i' })).toEqual({ intent: 'i' });
    expect(parseSlackLinkStartBody({ remoteId: 'r', intent: 'i' })).toBeNull();
    expect(parseSlackLinkStartBody({})).toBeNull();
    expect(parseSlackLinkStartBody(null)).toBeNull();
    expect(parseSlackLinkStartBody({ remoteId: 5 })).toBeNull();
  });

  it('asks Slack for openid only with the pinned callback and stores hashes only', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const url = new URL(started.result.authorizeUrl);
    expect(url.origin + url.pathname).toBe(
      'https://slack.com/openid/connect/authorize',
    );
    expect(url.searchParams.get('scope')).toBe('openid');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(
      `${FRONTEND}/api/v1/slack/link/callback`,
    );
    expect(started.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started.cookie).toBe(started.state);
    expect(started.result.cookie.path).toBe('/api/v1/slack/link/callback');
    expect(started.result.cookie.secure).toBe(true);
    const [row] = store.state.attempts;
    expect(row.stateHash).toBe(hashLinkSecret(started.state));
    expect(row.nonceHash).toBe(hashLinkSecret(started.nonce));
    expect(inspect(store.state.attempts, { depth: 5 })).not.toContain(
      started.state,
    );
    expect(inspect(store.state.attempts, { depth: 5 })).not.toContain(
      started.nonce,
    );
    expect(row.frontendOrigin).toBe(FRONTEND);
    expect(row.agentRemoteIdentityId).toBe(COMPUTER.agentRemoteIdentityId);
  });

  it('scopes the cookie to the split callback pathname', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store, { routing: SPLIT_ROUTING });
    expect(store.state.attempts[0].redirectUri).toBe(
      'https://api.example.test/agent/v1/slack/link/callback',
    );
    expect(started.result.cookie.path).toBe('/agent/v1/slack/link/callback');
  });

  it('refuses before any write when the gate, config or brand is off', async () => {
    for (const overrides of [
      { gateEnabled: async () => false },
      { config: () => null },
      { brandLinkable: () => false },
    ] satisfies Partial<SlackLinkStartDeps>[]) {
      const store = new MemoryLinkStore();
      store.state.intents.push({
        tokenHash: hashLinkSecret('i'.repeat(43)),
        userId: USER_ID,
        agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
        expiresAt: new Date(NOW.getTime() + 60_000),
        consumedAt: null,
      });
      const result = await startSlackLink(
        {
          userId: USER_ID,
          sessionId: SESSION_ID,
          body: { intent: 'i'.repeat(43) },
          routing: SAME_ORIGIN_ROUTING,
          brand: 'canopy',
          now: NOW,
        },
        startDeps(store, overrides),
      );
      expect(result).toEqual({ ok: false, reason: 'unavailable' });
      expect(store.state.attempts).toHaveLength(0);
      expect(store.state.intents[0].consumedAt).toBeNull();
    }
  });

  it('refuses a computer that is not paired or not the account’s', async () => {
    const store = new MemoryLinkStore();
    for (const remoteId of [OTHER_COMPUTER.remoteId, 'someone-elses']) {
      const result = await startSlackLink(
        {
          userId: USER_ID,
          sessionId: SESSION_ID,
          body: { remoteId },
          routing: SAME_ORIGIN_ROUTING,
          brand: 'canopy',
          now: NOW,
        },
        startDeps(store),
      );
      expect(result).toEqual({ ok: false, reason: 'computer_not_paired' });
    }
    expect(store.state.attempts).toHaveLength(0);
  });

  it('redeems an intent once, for its own account only', async () => {
    const store = new MemoryLinkStore();
    const intent = 'k'.repeat(43);
    store.state.intents.push({
      tokenHash: hashLinkSecret(intent),
      userId: USER_ID,
      agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
      expiresAt: new Date(NOW.getTime() + 60_000),
      consumedAt: null,
    });
    const run = (userId: number): Promise<SlackLinkStartResult> =>
      startSlackLink(
        {
          userId,
          sessionId: SESSION_ID,
          body: { intent },
          routing: SAME_ORIGIN_ROUTING,
          brand: 'canopy',
          now: NOW,
        },
        startDeps(store),
      );
    expect(await run(OTHER_USER_ID)).toEqual({
      ok: false,
      reason: 'intent_invalid',
    });
    const first = await run(USER_ID);
    expect(first.ok && first.remoteId).toBe(COMPUTER.remoteId);
    expect(await run(USER_ID)).toEqual({ ok: false, reason: 'intent_invalid' });
  });

  it('names the intent’s computer when it is no longer paired', async () => {
    const store = new MemoryLinkStore();
    const intent = 'm'.repeat(43);
    store.state.intents.push({
      tokenHash: hashLinkSecret(intent),
      userId: USER_ID,
      agentRemoteIdentityId: OTHER_COMPUTER.agentRemoteIdentityId,
      expiresAt: new Date(NOW.getTime() + 60_000),
      consumedAt: null,
    });
    const result = await startSlackLink(
      {
        userId: USER_ID,
        sessionId: SESSION_ID,
        body: { intent },
        routing: SAME_ORIGIN_ROUTING,
        brand: 'canopy',
        now: NOW,
      },
      startDeps(store),
    );
    expect(result).toEqual({
      ok: false,
      reason: 'computer_not_paired',
      remoteId: OTHER_COMPUTER.remoteId,
    });
    expect(store.state.intents[0].consumedAt).not.toBeNull();
  });

  it('replaces the same session’s attempt and caps other sessions at five', async () => {
    const store = new MemoryLinkStore();
    const first = await start(store);
    await start(store);
    expect(store.state.attempts).toHaveLength(1);
    expect((await callback(store, first)).outcome).toBe('failed');
    for (const session of ['b', 'c', 'd', 'e']) {
      await start(store, { sessionId: session });
    }
    expect(store.state.attempts).toHaveLength(5);
    const capped = await startSlackLink(
      {
        userId: USER_ID,
        sessionId: 'f',
        body: { remoteId: COMPUTER.remoteId },
        routing: SAME_ORIGIN_ROUTING,
        brand: 'canopy',
        now: NOW,
      },
      startDeps(store),
    );
    expect(capped).toEqual({ ok: false, reason: 'too_many_attempts' });
  });
});

// ---------------------------------------------------------------------------
// Callback
// ---------------------------------------------------------------------------

describe('callback', () => {
  it('links the verified Slack user to the account and computer', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const { outcome, stub, clear, origin } = await callback(store, started);
    expect(outcome).toBe('linked');
    expect(clear).toBe(true);
    expect(origin).toBe(FRONTEND);
    expect(store.ensureCalls).toBe(1);
    expect(stub.requests[0].get('redirect_uri')).toBe(
      `${FRONTEND}/api/v1/slack/link/callback`,
    );
    expect(stub.requests[0].get('code')).toBe(CODE);
    expect(store.locks).toEqual([
      `slack-user:${APP}:${TEAM_A}:${SLACK_USER}`,
      `account-team:${USER_ID}:${TEAM_A}`,
    ]);
    const [link] = activeLinks(store);
    expect(link).toMatchObject({
      userId: USER_ID,
      installTeamId: TEAM_A,
      userTeamId: TEAM_A,
      slackUserId: SLACK_USER,
      enterpriseId: null,
      appId: APP,
      teamName: 'Example Team',
      agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
    });
    const [connection] = store.state.connections;
    expect(connection).toMatchObject({
      userId: USER_ID,
      status: 'ACTIVE',
      clientName: 'Slack',
      server: 'tasks',
      resourceUrl: IDENTITY.resources.tasks,
      redirectUri: `${FRONTEND}/api/v1/slack/link/callback`,
    });
    expect(store.state.attempts[0].consumedAt).not.toBeNull();
  });

  it('keeps the enterprise id the token carries', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const { outcome } = await callback(store, started, {
      reply: { kind: 'token', options: { enterpriseId: ENTERPRISE } },
    });
    expect(outcome).toBe('linked');
    expect(activeLinks(store)[0].enterpriseId).toBe(ENTERPRISE);
  });

  it('answers cancelled for access_denied and consumes the attempt', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const { outcome, stub } = await callback(store, started, {
      params: { error: 'access_denied', state: started.state },
    });
    expect(outcome).toBe('cancelled');
    expect(stub.requests).toHaveLength(0);
    expect(store.state.attempts[0].consumedAt).not.toBeNull();
  });

  it('consumes nothing for access_denied without the matching cookie', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const { outcome, clear } = await callback(store, started, {
      params: { error: 'access_denied', state: started.state },
      cookie: 'x'.repeat(43),
    });
    expect(outcome).toBe('failed');
    expect(clear).toBe(false);
    expect(store.state.attempts[0].consumedAt).toBeNull();
  });

  it.each<[string, CallbackOptions | ((s: Started) => CallbackOptions)]>([
    [
      'a forged state',
      (s) => ({
        params: { code: CODE, state: 'f'.repeat(43) },
        cookie: s.cookie,
      }),
    ],
    ['a malformed state', { params: { code: CODE, state: 'short' } }],
    ['a missing cookie', { cookie: null }],
    [
      'another account’s session',
      { session: { userId: OTHER_USER_ID, sessionId: SESSION_ID } },
    ],
    [
      'another browser session',
      { session: { userId: USER_ID, sessionId: '999' } },
    ],
    ['no session', { session: null }],
  ])('refuses %s without consuming the attempt', async (_label, options) => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const resolved = typeof options === 'function' ? options(started) : options;
    const { outcome, stub } = await callback(store, started, resolved);
    expect(outcome).toBe('failed');
    expect(stub.requests).toHaveLength(0);
    expect(store.state.attempts[0].consumedAt).toBeNull();
    expect(activeLinks(store)).toHaveLength(0);
  });

  it('refuses a replayed state', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    expect((await callback(store, started)).outcome).toBe('linked');
    const replay = await callback(store, started);
    expect(replay.outcome).toBe('failed');
    expect(replay.stub.requests).toHaveLength(0);
    expect(store.state.connections).toHaveLength(1);
  });

  it('answers expired for a known attempt past its ten minutes', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const { outcome, origin } = await callback(store, started, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000 + 1),
    });
    expect(outcome).toBe('expired');
    expect(origin).toBe(FRONTEND);
    expect(store.state.attempts[0].consumedAt).toBeNull();
  });

  it.each<[string, TokenReply | ((s: Started) => Promise<TokenReply>)]>([
    ['a token endpoint timeout', { kind: 'throw' }],
    ['a non-200 token response', { kind: 'http', status: 500 }],
    ['an ok:false token response', { kind: 'rejected' }],
    ['a wrong nonce', { kind: 'token', options: { nonce: 'n'.repeat(43) } }],
    [
      'a wrong audience',
      { kind: 'token', options: { audience: 'someone-else' } },
    ],
    [
      'a wrong issuer',
      { kind: 'token', options: { issuer: 'https://slack.example' } },
    ],
    [
      'a bad signature',
      async () => ({ kind: 'token', options: { keys: strangerKeys } }),
    ],
    [
      'an expired token',
      {
        kind: 'token',
        options: { expiresAt: new Date(NOW.getTime() - 60_000) },
      },
    ],
    [
      'a team id that is not a Slack id',
      { kind: 'token', options: { teamId: 't-lower' } },
    ],
    [
      'a user id that is not a Slack id',
      { kind: 'token', options: { userId: 'U:1' } },
    ],
    [
      'an HS256 token',
      async (s) => ({
        kind: 'token',
        raw: await new SignJWT({
          nonce: s.nonce,
          'https://slack.com/team_id': TEAM_A,
          'https://slack.com/user_id': SLACK_USER,
        })
          .setProtectedHeader({ alg: 'HS256', kid: 'test-key' })
          .setIssuer('https://slack.com')
          .setAudience(CLIENT_ID)
          .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 300)
          .sign(new TextEncoder().encode(CLIENT_SECRET)),
      }),
    ],
  ])('answers failed for %s', async (_label, reply) => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    const resolved = typeof reply === 'function' ? await reply(started) : reply;
    const { outcome, clear } = await callback(store, started, {
      reply: resolved,
    });
    expect(outcome).toBe('failed');
    expect(clear).toBe(true);
    expect(activeLinks(store)).toHaveLength(0);
    expect(store.state.connections).toHaveLength(0);
  });

  it('answers not_installed when the workspace has no enabled install', async () => {
    for (const installed of [undefined, false]) {
      const store = new MemoryLinkStore();
      store.state.installs.delete(`${TEAM_A}:${APP}`);
      if (installed === false)
        store.state.installs.set(`${TEAM_A}:${APP}`, false);
      const started = await start(store);
      const { outcome } = await callback(store, started);
      expect(outcome).toBe('not_installed');
      expect(activeLinks(store)).toHaveLength(0);
    }
  });

  describe('forwarded workspaces (CAN-7905)', () => {
    const forwarded = (teamIds: readonly string[]) => ({
      deps: {
        forwardedTeamIds: () => new Set(teamIds),
      } satisfies Partial<SlackLinkCallbackDeps>,
    });

    it('refuses a forwarded team before the install check and creates nothing', async () => {
      const store = new MemoryLinkStore();
      let installChecks = 0;
      const isInstallEnabled = store.isInstallEnabled.bind(store);
      store.isInstallEnabled = async (teamId, appId) => {
        installChecks += 1;
        return isInstallEnabled(teamId, appId);
      };
      const started = await start(store);
      const result = await callback(store, started, forwarded([TEAM_A]));
      expect(result.outcome).toBe('forwarded_workspace');
      expect(result.clear).toBe(true);
      expect(installChecks).toBe(0);
      expect(store.ensureCalls).toBe(0);
      expect(activeLinks(store)).toHaveLength(0);
      expect(store.state.connections).toHaveLength(0);
      expect(
        logs.some(
          (entry) =>
            entry.message === 'Slack link refused' &&
            typeof entry.meta === 'object' &&
            entry.meta !== null &&
            Reflect.get(entry.meta, 'reason') === 'forwarded_workspace' &&
            Reflect.get(entry.meta, 'teamId') === TEAM_A,
        ),
      ).toBe(true);
      expect(result.origin).toBe(FRONTEND);

      // The attempt was consumed: a replay is refused before any exchange.
      const replay = await callback(store, started, forwarded([TEAM_A]));
      expect(replay.outcome).toBe('failed');
      expect(replay.stub.requests).toHaveLength(0);
    });

    it('another team still links with the list set', async () => {
      const store = new MemoryLinkStore();
      const started = await start(store);
      const { outcome } = await callback(
        store,
        started,
        forwarded(['T0TESTFWD1']),
      );
      expect(outcome).toBe('linked');
      expect(activeLinks(store)).toHaveLength(1);
    });
  });

  it('answers failed when the computer is no longer paired', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    store.computers.set(USER_ID, [{ ...COMPUTER, paired: false }]);
    expect((await callback(store, started)).outcome).toBe('failed');
    expect(activeLinks(store)).toHaveLength(0);
  });

  it.each<[string, Partial<SlackLinkCallbackDeps>]>([
    ['the gate is off', { gateEnabled: async () => false }],
    ['the config is gone', { config: () => null }],
    ['the brand has no server identity', { identityFor: () => null }],
  ])('answers unavailable when %s', async (_label, deps) => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    expect((await callback(store, started, { deps })).outcome).toBe(
      'unavailable',
    );
    expect(activeLinks(store)).toHaveLength(0);
  });

  it('answers unavailable when the Slack client is disabled', async () => {
    const store = new MemoryLinkStore();
    store.state.client = { id: 9, isEnabled: false };
    const started = await start(store);
    expect((await callback(store, started)).outcome).toBe('unavailable');
    expect(store.state.client).toEqual({ id: 9, isEnabled: false });
    expect(store.state.connections).toHaveLength(0);
  });

  it('supersedes the Slack user’s link on another account and revokes it', async () => {
    const store = new MemoryLinkStore();
    const old = store.seedLink({
      userId: OTHER_USER_ID,
      installTeamId: TEAM_A,
      userTeamId: TEAM_A,
      slackUserId: SLACK_USER,
      enterpriseId: null,
      appId: APP,
      teamName: 'Example',
      agentRemoteIdentityId: 99,
      unlinkedAt: null,
      unlinkReason: null,
    });
    const started = await start(store);
    expect((await callback(store, started)).outcome).toBe('linked');
    expect(old.unlinkReason).toBe('superseded');
    expect(
      store.state.connections.find((c) => c.id === old.agentConnectionId)
        ?.status,
    ).toBe('REVOKED');
    expect(activeLinks(store).map((l) => l.userId)).toEqual([USER_ID]);
  });

  it('supersedes the account’s link for the same workspace', async () => {
    const store = new MemoryLinkStore();
    const old = store.seedLink({
      userId: USER_ID,
      installTeamId: TEAM_A,
      userTeamId: TEAM_A,
      slackUserId: 'U0TESTOLD1',
      enterpriseId: null,
      appId: APP,
      teamName: 'Example',
      agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
      unlinkedAt: null,
      unlinkReason: null,
    });
    const otherWorkspace = store.seedLink({
      userId: USER_ID,
      installTeamId: TEAM_B,
      userTeamId: TEAM_B,
      slackUserId: 'U0TESTOTH1',
      enterpriseId: null,
      appId: APP,
      teamName: 'Other',
      agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
      unlinkedAt: null,
      unlinkReason: null,
    });
    const started = await start(store);
    expect((await callback(store, started)).outcome).toBe('linked');
    expect(old.unlinkReason).toBe('superseded');
    expect(otherWorkspace.unlinkedAt).toBeNull();
    expect(activeLinks(store)).toHaveLength(2);
  });

  it('rolls the supersede back as failed when the connection is refused', async () => {
    const store = new MemoryLinkStore();
    store.seedLink({
      userId: OTHER_USER_ID,
      installTeamId: TEAM_A,
      userTeamId: TEAM_A,
      slackUserId: SLACK_USER,
      enterpriseId: null,
      appId: APP,
      teamName: 'Example',
      agentRemoteIdentityId: 99,
      unlinkedAt: null,
      unlinkReason: null,
    });
    store.refuseConnection = 'invalid_policy';
    const started = await start(store);
    expect((await callback(store, started)).outcome).toBe('failed');
    expect(activeLinks(store)).toHaveLength(1);
    expect(store.state.connections.every((c) => c.status === 'ACTIVE')).toBe(
      true,
    );
  });

  it('never logs or redirects with a secret', async () => {
    const store = new MemoryLinkStore();
    const started = await start(store);
    await callback(store, started);
    const second = await start(store, { sessionId: 'other' });
    await callback(store, second, {
      reply: { kind: 'rejected' },
      session: { userId: USER_ID, sessionId: 'other' },
    });
    const logged = inspect(logs, { depth: 8 });
    for (const secret of [
      CODE,
      ACCESS_TOKEN,
      CLIENT_SECRET,
      started.state,
      started.nonce,
      second.state,
      second.nonce,
      'eyJ',
    ]) {
      expect(logged).not.toContain(secret);
    }
    expect(logged).toContain(SLACK_USER);
  });
});

// ---------------------------------------------------------------------------
// Another computer: account.slack.link.{move,intent}
// ---------------------------------------------------------------------------

describe('Another computer', () => {
  const SPARE_COMPUTER: SlackLinkComputer = {
    agentRemoteIdentityId: 43,
    remoteId: '00000000-0000-4000-8000-000000000043',
    paired: true,
  };
  const FOREIGN_COMPUTER: SlackLinkComputer = {
    agentRemoteIdentityId: 44,
    remoteId: '00000000-0000-4000-8000-000000000044',
    paired: true,
  };

  function setup(
    overrides: Partial<Omit<LinkRow, 'id' | 'agentConnectionId'>> = {},
  ): { store: MemoryLinkStore; link: LinkRow; connection: ConnectionRow } {
    const store = new MemoryLinkStore();
    store.computers.set(USER_ID, [COMPUTER, OTHER_COMPUTER, SPARE_COMPUTER]);
    store.computers.set(OTHER_USER_ID, [FOREIGN_COMPUTER]);
    const link = store.seedLink({
      userId: USER_ID,
      installTeamId: TEAM_A,
      userTeamId: TEAM_A,
      slackUserId: SLACK_USER,
      enterpriseId: null,
      appId: APP,
      teamName: 'Example',
      agentRemoteIdentityId: COMPUTER.agentRemoteIdentityId,
      unlinkedAt: null,
      unlinkReason: null,
      ...overrides,
    });
    const connection = store.state.connections.find(
      (c) => c.id === link.agentConnectionId,
    );
    if (!connection) throw new Error('seeded link has no connection');
    return { store, link, connection };
  }

  function move(
    store: MemoryLinkStore,
    link: LinkRow,
    remoteId: string,
    userId = USER_ID,
  ): ReturnType<typeof moveAccountSlackLink> {
    policyStore = store;
    return moveAccountSlackLink(userId, linkExternalId(link), remoteId, {
      store,
      transaction: store.oauthTransaction.bind(store),
      catalog: MCP_POLICY_CATALOG,
      now: () => NOW,
    });
  }

  const rows = (store: MemoryLinkStore): unknown =>
    structuredClone({
      links: store.state.links,
      connections: store.state.connections,
      events: store.events,
    });

  beforeEach(() => {
    logs.length = 0;
  });

  it('moves the caller’s link to their other computer under the connection lock', async () => {
    const { store, link } = setup();
    await expect(move(store, link, SPARE_COMPUTER.remoteId)).resolves.toEqual({
      ok: true,
    });
    expect(
      store.state.links.find((l) => l.id === link.id)?.agentRemoteIdentityId,
    ).toBe(SPARE_COMPUTER.agentRemoteIdentityId);
    expect(
      store.state.connections.find((c) => c.id === link.agentConnectionId)
        ?.policy,
    ).toEqual(
      buildSlackConnectionPolicy(SPARE_COMPUTER.remoteId, MCP_POLICY_CATALOG),
    );
    expect(store.events).toEqual([
      {
        agentConnectionId: link.agentConnectionId,
        eventType: 'POLICY_CHANGED',
      },
    ]);
    expect(store.locks).toEqual([`connection:${link.agentConnectionId}`]);
  });

  it.each([
    ['another account’s', FOREIGN_COMPUTER],
    ['an unpaired', OTHER_COMPUTER],
  ])(
    'refuses %s computer before any lock or write',
    async (_label, computer) => {
      const { store, link } = setup();
      const before = rows(store);
      await expect(move(store, link, computer.remoteId)).resolves.toEqual({
        ok: false,
        reason: 'computer_not_paired',
      });
      expect(rows(store)).toEqual(before);
      expect(store.locks).toEqual([]);
    },
  );

  it('answers not found for another account’s link and changes nothing', async () => {
    const { store, link } = setup({
      userId: OTHER_USER_ID,
      agentRemoteIdentityId: FOREIGN_COMPUTER.agentRemoteIdentityId,
    });
    const before = rows(store);
    await expect(move(store, link, SPARE_COMPUTER.remoteId)).resolves.toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(rows(store)).toEqual(before);
  });

  it('answers not found for an ended link and changes nothing', async () => {
    const { store, link } = setup({
      unlinkedAt: NOW,
      unlinkReason: 'superseded',
    });
    const before = rows(store);
    await expect(move(store, link, SPARE_COMPUTER.remoteId)).resolves.toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(rows(store)).toEqual(before);
  });

  it('leaves a paused link where it is', async () => {
    const { store, link, connection } = setup();
    connection.status = 'PAUSED';
    const before = rows(store);
    await expect(move(store, link, SPARE_COMPUTER.remoteId)).resolves.toEqual({
      ok: false,
      reason: 'failed',
    });
    expect(rows(store)).toEqual(before);
    expect(logs).toContainEqual({
      level: 'warn',
      message: 'slack.link.move_failed',
      meta: { reason: 'paused' },
    });
  });

  it('rolls back as not found when the connection was revoked', async () => {
    const { store, link, connection } = setup();
    connection.status = 'REVOKED';
    const before = rows(store);
    await expect(move(store, link, SPARE_COMPUTER.remoteId)).resolves.toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(rows(store)).toEqual(before);
  });

  it('answers failed, not a thrown error, when policy staging refuses', async () => {
    const { store, link } = setup();
    store.refuseInclusion = true;
    const before = rows(store);
    await expect(move(store, link, SPARE_COMPUTER.remoteId)).resolves.toEqual({
      ok: false,
      reason: 'failed',
    });
    expect(rows(store)).toEqual(before);
  });

  it('rolls the policy back when the link ends during the move', async () => {
    const { store, link, connection } = setup();
    const policyBefore = structuredClone(connection.policy);
    store.onConnectionLock = () => {
      const row = store.state.links.find((l) => l.id === link.id);
      if (row) row.unlinkedAt = NOW;
    };
    await expect(move(store, link, SPARE_COMPUTER.remoteId)).resolves.toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(
      store.state.connections.find((c) => c.id === link.agentConnectionId)
        ?.policy,
    ).toEqual(policyBefore);
    expect(store.events).toEqual([]);
  });

  it('mints a connect intent only for the caller’s own paired computer', async () => {
    const { store } = setup();
    const mint = jest.fn(async () => ({
      ok: true as const,
      intent: 'sentinel-intent-0000',
      expiresAt: NOW,
    }));
    for (const computer of [FOREIGN_COMPUTER, OTHER_COMPUTER]) {
      await expect(
        mintAccountSlackLinkIntent(USER_ID, computer.remoteId, { store, mint }),
      ).resolves.toEqual({ ok: false, reason: 'computer_not_paired' });
    }
    expect(mint).not.toHaveBeenCalled();
    await expect(
      mintAccountSlackLinkIntent(USER_ID, SPARE_COMPUTER.remoteId, {
        store,
        mint,
      }),
    ).resolves.toEqual({ ok: true, intent: 'sentinel-intent-0000' });
    expect(mint).toHaveBeenCalledWith(expect.anything(), {
      userId: USER_ID,
      agentRemoteIdentityId: SPARE_COMPUTER.agentRemoteIdentityId,
    });
  });

  describe('routes', () => {
    const jsonRequest = (method: string, body: unknown): Request =>
      new Request(`${FRONTEND}/api/v1/settings/slack-links`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    beforeEach(() => {
      mockSession = SIGNED_IN;
      mockSlackOffered = true;
      mockRouteStore = null;
      mockRouteMint.mockReset().mockImplementation(async () => mintedIntent);
    });

    it('answers 401 signed out and 404 with Slack not offered, before any write', async () => {
      const { store, link } = setup();
      mockRouteStore = store;
      const before = rows(store);
      mockSession = {
        ok: false,
        response: Response.json({ error: 'Unauthorized' }, { status: 401 }),
      };
      const signedOut = await handleSlackLinkMove(
        jsonRequest('PATCH', { remoteId: SPARE_COMPUTER.remoteId }),
        linkExternalId(link),
      );
      expect(signedOut.status).toBe(401);
      mockSession = SIGNED_IN;
      mockSlackOffered = false;
      const off = await handleSlackLinkMove(
        jsonRequest('PATCH', { remoteId: SPARE_COMPUTER.remoteId }),
        linkExternalId(link),
      );
      expect(off.status).toBe(404);
      const offIntent = await handleSlackLinkIntent(
        jsonRequest('POST', { remoteId: SPARE_COMPUTER.remoteId }),
      );
      expect(offIntent.status).toBe(404);
      expect(rows(store)).toEqual(before);
      expect(store.locks).toEqual([]);
      expect(mockRouteMint).not.toHaveBeenCalled();
    });

    it('moves the link the path names and answers 404 for another account’s link', async () => {
      const { store, link } = setup();
      mockRouteStore = store;
      const foreign = store.seedLink({
        userId: OTHER_USER_ID,
        installTeamId: TEAM_B,
        userTeamId: TEAM_B,
        slackUserId: 'U0TESTUSR2',
        enterpriseId: null,
        appId: APP,
        teamName: 'Other',
        agentRemoteIdentityId: FOREIGN_COMPUTER.agentRemoteIdentityId,
        unlinkedAt: null,
        unlinkReason: null,
      });
      const notFound = await handleSlackLinkMove(
        jsonRequest('PATCH', { remoteId: SPARE_COMPUTER.remoteId }),
        linkExternalId(foreign),
      );
      expect(notFound.status).toBe(404);
      const notUuid = await handleSlackLinkMove(
        jsonRequest('PATCH', { remoteId: SPARE_COMPUTER.remoteId }),
        'not-a-link-id',
      );
      expect(notUuid.status).toBe(404);
      // A body naming the foreign link can't redirect the move.
      const moved = await handleSlackLinkMove(
        jsonRequest('PATCH', {
          remoteId: SPARE_COMPUTER.remoteId,
          linkId: linkExternalId(foreign),
        }),
        linkExternalId(link),
      );
      expect(moved.status).toBe(200);
      expect(moved.headers.get('cache-control')).toBe('private, no-store');
      await expect(moved.json()).resolves.toEqual({ ok: true });
      expect(
        store.state.links.find((l) => l.id === link.id)?.agentRemoteIdentityId,
      ).toBe(SPARE_COMPUTER.agentRemoteIdentityId);
      expect(
        store.state.links.find((l) => l.id === foreign.id)
          ?.agentRemoteIdentityId,
      ).toBe(FOREIGN_COMPUTER.agentRemoteIdentityId);
    });

    it('mints an intent only for the caller’s own paired computer', async () => {
      const { store } = setup();
      mockRouteStore = store;
      const foreign = await handleSlackLinkIntent(
        jsonRequest('POST', { remoteId: FOREIGN_COMPUTER.remoteId }),
      );
      expect(foreign.status).toBe(200);
      await expect(foreign.json()).resolves.toEqual({
        ok: false,
        reason: 'computer_not_paired',
      });
      expect(mockRouteMint).not.toHaveBeenCalled();
      const own = await handleSlackLinkIntent(
        jsonRequest('POST', { remoteId: SPARE_COMPUTER.remoteId }),
      );
      await expect(own.json()).resolves.toEqual({
        ok: true,
        intent: 'sentinel-intent-0000',
      });
      expect(mockRouteMint).toHaveBeenCalledWith(expect.anything(), {
        userId: USER_ID,
        agentRemoteIdentityId: SPARE_COMPUTER.agentRemoteIdentityId,
      });
    });
  });
});

// ---------------------------------------------------------------------------
// The desktop hand-off: /slack/connect?intent=…
// ---------------------------------------------------------------------------

describe('desktop hand-off', () => {
  const ORIGIN = new URL('https://app.test');
  const COOKIE = {
    name: 'canopy_slack_link_state',
    value: 'STATE',
    path: '/api/v1/slack/link/callback',
    maxAgeSeconds: 600,
    secure: true,
  };
  const location = (response: Response): string | null =>
    response.headers.get('location');

  it('goes straight to Slack with the state cookie, and nowhere else', () => {
    const started = slackHandoffResponse(
      {
        kind: 'started',
        authorizeUrl: 'https://slack.com/openid/connect/authorize?scope=openid',
        cookie: COOKIE,
      },
      ORIGIN,
      'INTENT',
    );
    expect(started.status).toBe(303);
    expect(location(started)).toBe(
      'https://slack.com/openid/connect/authorize?scope=openid',
    );
    expect(started.headers.get('set-cookie')).toContain(
      'canopy_slack_link_state=STATE; Path=/api/v1/slack/link/callback',
    );
    expect(started.headers.get('cache-control')).toBe('no-store');
    expect(started.headers.get('referrer-policy')).toBe('no-referrer');

    const elsewhere = slackHandoffResponse(
      { kind: 'started', authorizeUrl: 'https://evil.test/', cookie: COOKIE },
      ORIGIN,
      'INTENT',
    );
    expect(location(elsewhere)).toBe(
      'https://app.test/account/integrations?slack=failed',
    );
    expect(elsewhere.headers.get('set-cookie')).toBeNull();
  });

  it('returns a spent or foreign intent to the normal section', () => {
    expect(
      location(
        slackHandoffResponse(
          { kind: 'refused', reason: 'intent_invalid' },
          ORIGIN,
          'INTENT',
        ),
      ),
    ).toBe('https://app.test/account/integrations?slack=connect');
  });

  it.each(['unavailable', 'computer_not_paired', 'too_many_attempts'] as const)(
    'returns %s as the outcome the page shows once',
    (reason) => {
      expect(
        location(
          slackHandoffResponse({ kind: 'refused', reason }, ORIGIN, 'INTENT'),
        ),
      ).toBe(`https://app.test/account/integrations?slack=${reason}`);
    },
  );

  it('hands the intent, unspent, to the page where it can\u2019t start here', () => {
    expect(
      location(slackHandoffResponse({ kind: 'page' }, ORIGIN, 'IN TENT')),
    ).toBe(
      'https://app.test/account/integrations?slack=connect&intent=IN+TENT',
    );
  });
});

// ---------------------------------------------------------------------------
// The Slack connection's policy
// ---------------------------------------------------------------------------

describe('Slack connection policy', () => {
  it('validates, expands to no tool and reaches only the linked computer', () => {
    const policy = buildSlackConnectionPolicy(
      COMPUTER.remoteId,
      MCP_POLICY_CATALOG,
    );
    expect(policy).not.toBeNull();
    if (!policy) return;
    expect(policy.tools.disabled.length).toBeLessThanOrEqual(128);
    expect(expandPolicyTools(policy, 'tasks', MCP_POLICY_CATALOG)).toEqual([]);
    expect(policy.groups).toEqual({ account: 'read' });
    expect(policy.organizations).toEqual({
      mode: 'selected',
      organizationIds: [],
      overrides: [],
    });
    expect(policy.hosts.managed).toBe(false);
    expect(policy.hosts.connected).toEqual({
      mode: 'selected',
      remoteIds: [COMPUTER.remoteId],
    });
    expect(policy.duration.expiresAt).toBeNull();
    const validated = validateConnectionPolicy(policy, {
      server: 'tasks',
      catalog: MCP_POLICY_CATALOG,
      now: NOW,
    });
    expect(validated.ok).toBe(true);
  });
});
