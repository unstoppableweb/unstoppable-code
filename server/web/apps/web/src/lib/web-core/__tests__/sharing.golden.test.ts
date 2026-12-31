import {
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  SharedByMeChatsListResultSchema,
  SharedWithMeChatsListResultSchema,
} from '@canopy/protocol/canopy-core';
import { recordConnectionFactFeedback } from '@/lib/memory/connection-feedback';
import { TeamServiceError as MembershipError } from '@/lib/teams/team-permissions';
import { TeamServiceError } from '@/lib/teams/team-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import {
  webCoreGrants,
  webCoreManifestOperations,
  webCoreUnavailableOperations,
} from '@/lib/web-core/manifest';
import { WEB_CORE_KEY_REUSED_MESSAGE } from '@/lib/web-core/operations';
import { outcome, webCoreTestSession } from './outcome';

type Row = Record<string, unknown>;
type Where = { readonly where: Row };
interface Sql {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
}

const ORG_ID = 7;
const ORG = '6f1c1b1e-0000-4000-8000-000000000007';
const CALLER_ID = 41;
const OWNER_ID = 42;
const OWNER = '6f1c1b1e-0000-4000-8000-000000000042';

const mockRequireMembership = jest.fn();
const mockSharingEnabled = jest.fn();
const mockOwnersWithTasks = jest.fn();
const mockSearchAllowed = jest.fn();
const mockRateLimit = jest.fn();
const mockGrants = jest.fn();
const mockContainers = jest.fn();
const mockCloudChats = jest.fn();
const mockProfiles = jest.fn();
const mockPolicy = jest.fn();
const mockSearchLog = jest.fn();
const mockEnsurePersonal = jest.fn();
const mockDb: Row = {};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/feature-flags/cloud-chat-sharing', () => ({
  isCloudChatSharingEnabledForUserId: () => mockSharingEnabled(),
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  cloudChatOwnersWithAgentTasks: () => mockOwnersWithTasks(),
}));
jest.mock('@/lib/teams/team-service', () => ({
  TeamServiceError: class extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
  requireMembership: (...args: unknown[]) => mockRequireMembership(...args),
}));
jest.mock('@/lib/teams/personal-organization', () => ({
  ensurePersonalOrganization: () => mockEnsurePersonal(),
}));
jest.mock('@/lib/memory/config', () => ({
  isMemorySearchAllowed: () => mockSearchAllowed(),
}));
jest.mock('@/lib/memory/rate-limit', () => ({
  consumeMemoryFeedbackRateLimit: () => mockRateLimit(),
}));
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockDb;
  },
}));

const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) => row[key] === value);
const flat = ({ where }: Where): Row =>
  Object(where.userId_clientUserMessageId ?? where);

let ratings: Row[] = [];
let facts: Row[] = [];
let receipts: { id: number; key: string; digest: unknown; outcome: unknown }[] =
  [];
let claims = 0;
let ratingsDown = false;
let fault: 'answer not stored' | 'commit failed' | 'reply lost' | null = null;

async function rating(args: Where): Promise<Row | null> {
  if (ratingsDown) throw new Error('database down');
  return ratings.find((row) => matches(row, flat(args))) ?? null;
}

const ratingTable = {
  findUnique: rating,
  findFirst: rating,
  findMany: async ({ where }: Where) => {
    if (ratingsDown) throw new Error('database down');
    return ratings.filter((row) => matches(row, where));
  },
  upsert: async (args: Where & { create: Row; update: Row }) => {
    const stored = await rating(args);
    if (stored) return Object.assign(stored, args.update);
    const row = {
      ...storedRating(ratings.length + 1, String(args.create.rating)),
      ...args.create,
    };
    ratings.push(row);
    return row;
  },
  update: async (args: Where & { data: Row }) =>
    Object.assign(Object(await rating(args)), args.data),
  delete: async ({ where }: Where) => {
    ratings = ratings.filter((row) => !matches(row, where));
  },
};
const reasonTable = {
  deleteMany: async ({ where }: Where) => {
    for (const row of ratings)
      if (row.id === where.turnFeedbackId) row.reasons = [];
  },
  create: async ({ data }: { data: Row }) => {
    for (const row of ratings)
      if (row.id === data.turnFeedbackId) row.reasons = [data];
  },
};

function storedRating(id: number, stored = 'DOWN', userId = CALLER_ID): Row {
  return {
    id,
    externalId: `2d0b9e3a-4f5c-4a7b-8c8d-9e0f1a2b3c${10 + id}`,
    userId,
    clientUserMessageId: `msg-${id}`,
    clientChatId: 'chat-1',
    rating: stored,
    encryptedComment: null,
    reasons: [],
    createdAt: new Date('2026-12-11T10:00:00Z'),
    updatedAt: new Date('2026-12-11T10:00:00Z'),
  };
}

const storedFact = ({ data }: { data: Row }) => ({
  ...data,
  createdAt: new Date('2026-12-11T10:00:00Z'),
});

async function receiptQuery({ strings, values }: Sql) {
  const key = JSON.stringify(values.slice(0, 3));
  const known = receipts.find((row) => row.key === key);
  if (!strings.join('').includes('INSERT'))
    return known
      ? [{ paramsDigest: known.digest, outcome: known.outcome }]
      : [];
  claims += 1;
  if (known) return [];
  receipts.push({ id: claims, key, digest: values[3], outcome: null });
  return [{ id: claims }];
}

function receiptWrite({ strings, values }: Sql): number {
  const sql = strings.join('');
  if (sql.includes('SET "outcome"'))
    for (const row of receipts)
      if (row.id === values[2]) row.outcome = JSON.parse(String(values[0]));
  if (sql.includes('DELETE') && sql.includes('"id" ='))
    receipts = receipts.filter(
      (row) => row.id !== values[0] || row.outcome !== null,
    );
  return 1;
}

async function transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
  const writes: (() => void)[] = [];
  const result = await run({
    ...mockDb,
    memoryFactFeedback: {
      create: async (args: { data: Row }) => {
        const row = storedFact(args);
        writes.push(() => facts.push(row));
        return row;
      },
    },
    $executeRaw: async (query: Sql) => {
      if (fault === 'answer not stored') return 0;
      writes.push(() => receiptWrite(query));
      return 1;
    },
  });
  if (fault === 'commit failed') throw new Error(fault);
  for (const write of writes) write();
  if (fault === 'reply lost') throw new Error(fault);
  return result;
}

const session = webCoreTestSession(CALLER_ID);
const browser: WebCoreSession = {
  ...session,
  user: { ...session.user, status: 'ACTIVE' },
};
const RESULTS = {
  'core.sharing.chats.sharedWithMe.list': SharedWithMeChatsListResultSchema,
  'core.sharing.chats.sharedByMe.list': SharedByMeChatsListResultSchema,
  'core.feedback.turn.rate':
    CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.turn.rate'].result,
  'core.feedback.turn.update':
    CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.turn.update'].result,
  'core.feedback.turn.delete':
    CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.turn.delete'].result,
  'core.feedback.submit':
    CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.submit'].result,
  'core.feedback.turn.list':
    CORE_FEEDBACK_QUERY_DEFINITIONS['core.feedback.turn.list'].result,
};
type Method = keyof typeof RESULTS;
const WITH_ME = 'core.sharing.chats.sharedWithMe.list';
const BY_ME = 'core.sharing.chats.sharedByMe.list';

const call = (method: Method, params: Row, caller = browser) =>
  outcome(callWebCoreOperation(caller, method, params, RESULTS[method]));

async function withMe(params: Row = {}) {
  return SharedWithMeChatsListResultSchema.parse(
    await callWebCoreOperation(
      browser,
      WITH_ME,
      { organizationId: ORG, ...params },
      RESULTS[WITH_ME],
    ),
  );
}

const FEEDBACK_ID = String(storedRating(1).externalId);
const SUBMIT = {
  kind: 'memory_fact',
  organizationExternalId: ORG,
  searchId: '6f1c1b1e-0000-4000-8000-000000000011',
  factId: '6f1c1b1e-0000-4000-8000-000000000012',
  rating: 'like',
  _meta: { idempotencyKey: 'key-1' },
};
const RATE = {
  clientUserMessageId: 'msg-1',
  clientChatId: 'chat-1',
  rating: 'down',
  provider: 'claude',
};
const NAMED = { clientUserMessageId: 'msg-1', feedbackId: FEEDBACK_ID };
const SHARING_CALLS: readonly [Method, Row][] = [
  [WITH_ME, { organizationId: ORG }],
  [BY_ME, { organizationId: ORG }],
];
const TURN_CALLS: readonly [Method, Row][] = [
  ['core.feedback.turn.rate', RATE],
  ['core.feedback.turn.update', { ...NAMED, reason: 'other' }],
  ['core.feedback.turn.list', { clientChatId: 'chat-1' }],
  ['core.feedback.turn.delete', NAMED],
  ['core.feedback.turn.delete', { clientUserMessageId: 'msg-1' }],
];
const CALLS: readonly [Method, Row][] = [
  ...SHARING_CALLS,
  ...TURN_CALLS,
  ['core.feedback.submit', SUBMIT],
];

const chatId = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
const containerId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function container(n: number) {
  return {
    externalId: containerId(n),
    ownerUserId: OWNER_ID,
    containerType: 'CLOUD_CHAT',
    title: `Container ${n}`,
    revision: 1,
    createdAt: new Date(`2026-11-0${n}T10:00:00Z`),
    updatedAt: new Date(`2026-11-0${n}T11:00:00Z`),
    ownerUser: { externalId: OWNER, name: 'Account Name', image: null },
    ownerMembership: { organization: { externalId: ORG, name: 'Acme' } },
    worktree: null,
    cloudChat: {
      externalId: chatId(n),
      title: `Chat ${n}`,
      provisioningState: 'READY',
      archivedAt: null,
      purgedAt: null,
      workspace: { externalId: containerId(9), name: 'Web' },
    },
  };
}

const grant = (n: number) => ({
  externalId: `30000000-0000-4000-8000-00000000000${n}`,
  updatedAt: container(n).updatedAt,
  capabilities: ['VIEW', 'PROMPT'],
  container: container(n),
});

beforeEach(() => {
  jest.resetAllMocks();
  ratings = [storedRating(1)];
  facts = [];
  receipts = [];
  claims = 0;
  ratingsDown = false;
  fault = null;
  mockRequireMembership.mockResolvedValue({
    orgId: ORG_ID,
    orgExternalId: ORG,
  });
  mockSharingEnabled.mockResolvedValue(true);
  mockOwnersWithTasks.mockResolvedValue(new Set());
  mockSearchAllowed.mockResolvedValue(true);
  mockRateLimit.mockReturnValue({ limited: false });
  mockSearchLog.mockResolvedValue({ id: SUBMIT.searchId });
  mockPolicy.mockResolvedValue(null);
  for (const list of [mockGrants, mockContainers, mockCloudChats, mockProfiles])
    list.mockResolvedValue([]);
  Object.assign(mockDb, {
    sharedContainerGrant: { findMany: mockGrants },
    sharedContainer: { findMany: mockContainers },
    cloudChat: { findMany: mockCloudChats },
    organizationUser: { findMany: mockProfiles },
    organizationConfig: { findFirst: mockPolicy },
    memorySearchLog: { findFirst: mockSearchLog },
    memoryFactFeedback: {
      findFirst: async ({ where }: Where) =>
        facts.find((row) => matches(row, where)) ?? null,
      create: async (args: { data: Row }) => {
        facts.push(storedFact(args));
        return facts.at(-1);
      },
    },
    turnFeedback: ratingTable,
    turnFeedbackReason: reasonTable,
    $queryRaw: receiptQuery,
    $executeRaw: async (query: Sql) => receiptWrite(query),
    $transaction: transaction,
  });
});

describe('who may list shared chats and send feedback', () => {
  const serves = (caller: WebCoreSession) => async (method: Method) =>
    webCoreManifestOperations(
      webCoreGrants(caller.principalId, caller.auth),
      await webCoreUnavailableOperations(caller),
      false,
    ).some(({ name }) => name === method);
  const as = (auth: WebCoreSession['auth']): WebCoreSession => ({
    ...browser,
    auth,
  });

  it('serves a browser session both, and a desktop key only feedback', async () => {
    const desktop = as({ kind: 'desktop-key', userApiKeyId: 9 });
    for (const [method, params] of CALLS) {
      expect(await serves(browser)(method)).toBe(true);
      expect(await call(method, params)).toMatchObject({ ok: true });
      const feedback = method.startsWith('core.feedback.');
      expect(await serves(desktop)(method)).toBe(feedback);
      expect(await call(method, params, desktop)).toMatchObject(
        feedback
          ? { ok: true }
          : { ok: false, error: { kind: 'permission_denied' } },
      );
    }
  });

  it.each<[string, WebCoreSession, string]>([
    [
      'an agent chat',
      as({ kind: 'agent-chat', chatId: 'chat-1' }),
      'permission_denied',
    ],
    [
      'an agent connection',
      as({ kind: 'agent-connection', agentConnectionId: 3 }),
      'permission_denied',
    ],
    [
      'a cloud run',
      as({ kind: 'cloud-run', executionId: 'run-1' }),
      'permission_denied',
    ],
    [
      'a guest',
      { ...browser, user: { ...browser.user, isAnonymous: true } },
      'capability_unavailable',
    ],
    [
      'a signed-out caller',
      { ...browser, principalId: '' },
      'permission_denied',
    ],
  ])('refuses %s everything', async (_name, caller, kind) => {
    for (const [method, params] of CALLS)
      expect(await call(method, params, caller)).toMatchObject({
        ok: false,
        error: { kind },
      });
    expect(ratings).toEqual([storedRating(1)]);
    expect(facts).toEqual([]);
    expect(mockGrants).not.toHaveBeenCalled();
    expect(mockContainers).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown, string]>([
    [
      'someone outside the organization',
      () =>
        mockRequireMembership.mockRejectedValue(
          new TeamServiceError(404, 'Not found'),
        ),
      'not_found',
    ],
    [
      'a member who may not read it',
      () =>
        mockRequireMembership.mockRejectedValue(
          new TeamServiceError(403, 'Forbidden'),
        ),
      'permission_denied',
    ],
    [
      'everyone during a database outage, to retry',
      () => mockRequireMembership.mockRejectedValue({ code: 'P1001' }),
      'unavailable',
    ],
  ])('refuses the shared lists to %s', async (_name, arrange, kind) => {
    arrange();
    for (const [method, params] of SHARING_CALLS)
      expect(await call(method, params)).toMatchObject({
        ok: false,
        error: {
          kind,
          ...(kind === 'unavailable'
            ? { retry: { kind: 'same_request' } }
            : {}),
        },
      });
    expect(mockGrants).not.toHaveBeenCalled();
  });

  it('refuses the shared list to a suspended account and for a malformed cursor', async () => {
    const suspended = {
      ...browser,
      user: { ...browser.user, status: 'SUSPENDED' },
    };
    const list = { organizationId: ORG };
    expect(await call(WITH_ME, list, suspended)).toMatchObject({
      error: { kind: 'permission_denied' },
    });
    expect(
      await call(WITH_ME, { ...list, cursor: 'not-a-cursor' }),
    ).toMatchObject({ error: { kind: 'invalid_argument' } });
    expect(mockGrants).not.toHaveBeenCalled();
  });
});

describe('chats shared with me', () => {
  it('shows live cloud chats of eligible owners with their project, session and, at revision 2, task', async () => {
    mockGrants.mockResolvedValue([grant(1), grant(2)]);
    mockProfiles.mockResolvedValue([
      {
        userId: OWNER_ID,
        nameOverride: 'Org Name',
        imageOverride: null,
        user: { externalId: OWNER, name: 'Account Name', image: null },
      },
    ]);
    mockCloudChats.mockResolvedValue([
      {
        externalId: chatId(1),
        coreAgentSessionId: 'session-1',
        protocolVersion: 2,
        taskChatExternalId: chatId(8),
      },
      {
        externalId: chatId(2),
        coreAgentSessionId: '',
        protocolVersion: 1,
        taskChatExternalId: null,
      },
    ]);
    const first = {
      containerId: containerId(1),
      chatId: chatId(1),
      organizationId: ORG,
      title: 'Chat 1',
      createdAt: '2026-11-01T10:00:00.000Z',
      capabilities: ['VIEW', 'PROMPT'],
      owner: { userId: OWNER, name: 'Org Name' },
      workspace: { id: containerId(9), name: 'Web' },
      sessionId: 'session-1',
      protocolVersion: 2,
    };
    const listed = await withMe();
    expect(listed).toEqual({
      chats: [
        first,
        expect.objectContaining({ sessionId: null, protocolVersion: 1 }),
      ],
      nextCursor: null,
    });
    expect((await withMe({ revision: 2 })).chats).toEqual([
      { ...first, worktreeId: chatId(8) },
      { ...listed.chats[1], worktreeId: chatId(2) },
    ]);
    expect(mockEnsurePersonal).not.toHaveBeenCalled();
    expect(mockGrants.mock.calls[0]?.[0]).toMatchObject({
      where: {
        organizationId: ORG_ID,
        audience: 'ORGANIZATION',
        recipientUserId: CALLER_ID,
        container: {
          OR: [
            {
              containerType: 'CLOUD_CHAT',
              ownerUserId: { not: CALLER_ID },
              ownerMembership: {
                is: {
                  user: {
                    status: 'ACTIVE',
                    isAnonymous: false,
                    role: { in: ['DEVELOPER', 'ADMIN'] },
                    organizationUsers: { some: { organizationId: ORG_ID } },
                  },
                },
              },
              cloudChat: {
                archivedAt: null,
                purgedAt: null,
                workspace: { archivedAt: null, purgedAt: null },
              },
            },
          ],
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    });
  });

  it.each<[string, () => unknown]>([
    ['sharing is off', () => mockSharingEnabled.mockResolvedValue(false)],
    [
      'the owner has background tasks on',
      () => mockOwnersWithTasks.mockResolvedValue(new Set([OWNER_ID])),
    ],
  ])('lets a recipient only view while %s', async (_name, arrange) => {
    mockGrants.mockResolvedValue([grant(1)]);
    arrange();
    expect((await withMe()).chats[0]?.capabilities).toEqual(['VIEW']);
  });

  it('pages 20 at a time and continues after the last one', async () => {
    mockGrants.mockResolvedValueOnce(
      Array.from({ length: 21 }, () => grant(1)),
    );
    const { chats, nextCursor } = await withMe();
    expect(chats).toHaveLength(20);
    await withMe({ cursor: nextCursor, limit: 5 });
    expect(mockGrants.mock.calls[1]?.[0]).toMatchObject({
      take: 6,
      where: {
        OR: [
          { updatedAt: { lt: grant(1).updatedAt } },
          {
            updatedAt: grant(1).updatedAt,
            externalId: { lt: grant(1).externalId },
          },
        ],
      },
    });
  });
});

it('lists my shares with how many people have each, and hides recipients both ways when the organization policy does', async () => {
  mockGrants.mockResolvedValue([grant(1)]);
  mockContainers.mockImplementation(async ({ select }: { select?: unknown }) =>
    select === undefined
      ? [container(1), container(2)]
      : [
          {
            externalId: containerId(1),
            _count: { grants: 2, pendingInvites: 3, dismissals: 1 },
          },
        ],
  );
  const mine = (n: number, recipientCount: number) => ({
    containerId: containerId(n),
    chatId: chatId(n),
    organizationId: ORG,
    recipientCount,
  });
  const list = { organizationId: ORG };
  expect(await call(BY_ME, list)).toEqual({
    ok: true,
    result: { chats: [mine(1, 6), mine(2, 0)], nextCursor: null },
  });
  expect(mockContainers.mock.calls[0]?.[0].where).toMatchObject({
    ownerUserId: CALLER_ID,
    organizationId: ORG_ID,
    OR: [{ containerType: 'CLOUD_CHAT' }],
  });

  mockPolicy.mockResolvedValue({
    allowExternalContainerSharing: false,
    enforceMemberDataSharing: true,
    enforceSyncTranscripts: false,
    enforceSyncPlans: true,
    enforceSyncMetadata: true,
    enforceSyncSummaries: true,
  });
  expect(await call(BY_ME, list)).toMatchObject({
    result: { chats: [mine(1, 0), mine(2, 0)] },
  });
  expect(await withMe()).toEqual({ chats: [], nextCursor: null });
});

describe('rating a turn', () => {
  const DROPPED = { ok: true, result: { recorded: false, queued: false } };
  const list = (clientChatId: string) =>
    call('core.feedback.turn.list', { clientChatId });

  it('records, explains, lists and clears the caller’s rating', async () => {
    ratings = [storedRating(5, 'UP', OWNER_ID)];
    const turn = { clientUserMessageId: ' msg-9 ' };
    const rated = await call('core.feedback.turn.rate', { ...RATE, ...turn });
    const feedbackId = ratings[1]?.externalId;
    expect(rated).toEqual({
      ok: true,
      result: { recorded: true, queued: false, feedbackId },
    });
    expect(
      await call('core.feedback.turn.update', {
        ...turn,
        feedbackId,
        reason: 'got-stuck',
      }),
    ).toEqual({ ok: true, result: { recorded: true, queued: false } });
    expect(await list(' chat-1 ')).toMatchObject({
      result: {
        feedback: [
          {
            feedbackId,
            clientUserMessageId: 'msg-9',
            rating: 'down',
            reason: 'got-stuck',
          },
        ],
      },
    });
    expect(await list('  ')).toEqual({ ok: true, result: { feedback: [] } });
    expect(
      await call('core.feedback.turn.delete', { ...turn, feedbackId }),
    ).toEqual({ ok: true, result: { cleared: true } });
    expect(ratings).toEqual([storedRating(5, 'UP', OWNER_ID)]);
  });

  it.each<[string, Method, Row]>([
    [
      'a rating without a chat',
      'core.feedback.turn.rate',
      { ...RATE, clientChatId: '  ' },
    ],
    [
      'a turn already rated in another chat',
      'core.feedback.turn.rate',
      { ...RATE, clientChatId: 'chat-2' },
    ],
    [
      'details without the rating’s id',
      'core.feedback.turn.update',
      { clientUserMessageId: 'msg-1', reason: 'other' },
    ],
    [
      'details for another turn',
      'core.feedback.turn.update',
      { ...NAMED, clientUserMessageId: 'msg-2', reason: 'other' },
    ],
    [
      'details for someone else’s rating',
      'core.feedback.turn.update',
      {
        clientUserMessageId: 'msg-3',
        feedbackId: storedRating(3).externalId,
        reason: 'other',
      },
    ],
  ])('drops %s', async (_name, method, params) => {
    ratings.push(storedRating(3, 'DOWN', OWNER_ID));
    const before = structuredClone(ratings);
    expect(await call(method, params)).toEqual(DROPPED);
    expect(ratings).toEqual(before);
  });

  it.each<[string, string, number | undefined, boolean]>([
    ['its own rating by turn alone', ' msg-1 ', undefined, false],
    ['a turn it never rated', 'msg-4', undefined, true],
    ['a turn only someone else rated', 'msg-3', undefined, true],
    ['one turn with another turn’s id', 'msg-2', 1, false],
    ['its own rating with an outdated id', 'msg-1', 8, false],
    ['a turn it never rated with someone else’s id', 'msg-3', 3, true],
  ])(
    'deletes nothing when asked to clear %s, and says whether a rating remains',
    async (_name, clientUserMessageId, id, cleared) => {
      ratings = [
        storedRating(1),
        storedRating(2),
        storedRating(3, 'UP', OWNER_ID),
      ];
      const before = structuredClone(ratings);
      expect(
        await call('core.feedback.turn.delete', {
          clientUserMessageId,
          ...(id === undefined
            ? {}
            : { feedbackId: storedRating(id).externalId }),
        }),
      ).toEqual({ ok: true, result: { cleared } });
      expect(ratings).toEqual(before);
    },
  );

  it('lists at most the newest 10,000 ratings of a chat', async () => {
    ratings = Array.from({ length: 10_001 }, (_, n) => ({
      ...storedRating(1),
      clientUserMessageId: `msg-${n}`,
    }));
    const { feedback } = RESULTS['core.feedback.turn.list'].parse(
      await callWebCoreOperation(
        browser,
        'core.feedback.turn.list',
        { clientChatId: 'chat-1' },
        RESULTS['core.feedback.turn.list'],
      ),
    );
    expect(feedback).toHaveLength(10_000);
    expect(feedback[0]?.clientUserMessageId).toBe('msg-1');
  });

  it('says feedback is unavailable, to retry, while the store is down', async () => {
    ratingsDown = true;
    for (const [method, params] of TURN_CALLS)
      expect(await call(method, params)).toMatchObject({
        ok: false,
        error: {
          kind: 'unavailable',
          message: 'Feedback is unavailable right now.',
          retry: { kind: 'same_request' },
        },
      });
  });
});

describe('feedback on a memory', () => {
  const submit = (params: Row = {}) =>
    call('core.feedback.submit', { ...SUBMIT, ...params });
  const viaMcp = () =>
    recordConnectionFactFeedback(browser, {
      organizationExternalId: ORG,
      searchId: SUBMIT.searchId,
      factId: SUBMIT.factId,
      rating: 'like',
    });
  const RECORDED = {
    recorded: true,
    feedback: {
      rating: 'like',
      comment: 'Useful',
      createdAt: '2026-12-11T10:00:00.000Z',
    },
  };
  const outsider = () =>
    mockRequireMembership.mockRejectedValue(
      new MembershipError(404, 'Not found'),
    );
  const searchOff = () => mockSearchAllowed.mockResolvedValue(false);

  it('records once per key: a retry gets the first answer, a reused key is refused', async () => {
    const commented = { comment: 'Useful' };
    expect(await submit(commented)).toEqual({ ok: true, result: RECORDED });
    expect(await submit(commented)).toEqual({ ok: true, result: RECORDED });
    const other = { factId: '6f1c1b1e-0000-4000-8000-000000000013' };
    expect(await submit(other)).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument', message: WEB_CORE_KEY_REUSED_MESSAGE },
    });
    expect(await submit({ _meta: undefined })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(facts).toHaveLength(1);
    expect(
      await submit({ ...other, _meta: { idempotencyKey: 'key-2' } }),
    ).toMatchObject({ result: { recorded: true } });
    expect(facts).toMatchObject([
      { organizationId: ORG_ID, userId: CALLER_ID, ...commented },
      other,
    ]);
  });

  it.each<[string, () => unknown]>([
    ['someone outside the organization', outsider],
    ['a member while memory search is off', searchOff],
  ])(
    'records nothing for %s, and never replays an earlier answer to them',
    async (_name, loseAccess) => {
      await submit();
      loseAccess();
      expect(await submit()).toEqual({ ok: true, result: { recorded: false } });
      expect(await submit({ _meta: { idempotencyKey: 'key-2' } })).toEqual({
        ok: true,
        result: { recorded: false },
      });
      expect(await viaMcp()).toMatchObject({ output: { recorded: false } });
      expect(receipts).toHaveLength(1);
      expect(facts).toHaveLength(1);
    },
  );

  it('does not hand over an answer it waited for once access is lost', async () => {
    let release = (_search: { id: string }) => {};
    mockSearchLog.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const until = async (reached: () => boolean) => {
      for (let waits = 0; !reached(); waits += 1) {
        if (waits === 1_000) throw new Error('Never reached');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const first = submit();
    await until(() => mockSearchLog.mock.calls.length === 1);
    const second = submit();
    await until(() => claims === 2);
    searchOff();
    release({ id: SUBMIT.searchId });
    expect(await first).toMatchObject({ result: { recorded: true } });
    expect(await second).toEqual({ ok: true, result: { recorded: false } });
    expect(facts).toHaveLength(1);
  });

  it('says when to retry past the rate limit', async () => {
    mockRateLimit.mockReturnValue({ limited: true, retryAfterSeconds: 30 });
    expect(await submit()).toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        retry: { kind: 'same_idempotency_key', delayMs: 30_000 },
      },
    });
    expect(await viaMcp()).toMatchObject({
      ok: false,
      error: { code: 'rate_limited', retryAfterSeconds: 30 },
    });
    expect(facts).toEqual([]);
    mockRateLimit.mockReturnValue({ limited: false });
    expect(await viaMcp()).toMatchObject({ output: { recorded: true } });
  });

  it('keeps the key usable when nothing was recorded', async () => {
    mockSearchLog.mockResolvedValueOnce(null);
    expect(await submit()).toEqual({ ok: true, result: { recorded: false } });
    expect(await submit()).toMatchObject({ result: { recorded: true } });
  });

  it('writes nothing after the caller’s deadline, and the key runs again', async () => {
    const deadlineAt = new Date(Date.now() + 60_000);
    const now = jest.spyOn(Date, 'now');
    mockSearchAllowed.mockImplementationOnce(async () => {
      now.mockReturnValue(deadlineAt.getTime());
      return true;
    });
    const late = {
      _meta: { ...SUBMIT._meta, deadlineAt: deadlineAt.toISOString() },
    };
    const answer = await submit(late);
    now.mockRestore();
    expect(answer).toMatchObject({
      ok: false,
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(facts).toEqual([]);
    expect(await submit(late)).toMatchObject({ result: { recorded: true } });
  });

  it.each<[NonNullable<typeof fault>, number]>([
    ['answer not stored', 0],
    ['commit failed', 0],
    ['reply lost', 1],
  ])(
    'keeps the feedback and its answer together when %s, and a retry records it once',
    async (failure, kept) => {
      fault = failure;
      const failed = await submit().catch((error: unknown) => error);
      expect(failed).toMatchObject(
        failure === 'answer not stored'
          ? { ok: false, error: { kind: 'unavailable' } }
          : { message: failure },
      );
      expect(facts).toHaveLength(kept);
      expect(receipts).toHaveLength(kept);
      fault = null;
      expect(await submit()).toMatchObject({
        ok: true,
        result: { recorded: true, feedback: { rating: 'like' } },
      });
      expect(facts).toHaveLength(1);
    },
  );
});
