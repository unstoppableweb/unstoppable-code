import { randomUUID } from 'node:crypto';
import {
  LIVE_SHARE_MAX_VIEWERS,
  LiveShareAudienceSetResultSchema,
  LiveShareDeleteResultSchema,
  LiveShareSchema,
  LiveShareSharedWithMeDismissResultSchema,
  LiveShareSharedWithMeOpenResultSchema,
  LiveShareSharedWithMeResultSchema,
  LiveShareTouchResultSchema,
  LiveShareViewerListResultSchema,
  LiveShareViewerRemoveResultSchema,
  LiveShareViewerSchema,
} from '@canopy/protocol/canopy-core';
import {
  DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS,
  DeviceRelayLiveShareRevocationsResponseSchema,
  DeviceRelayLiveShareTokenClaimsSchema,
} from '@canopy/protocol/device-relay';
import type { EmailSendRequested } from '@canopy/email-events';
import { createEmailRenderer } from '@canopy/email-templates';
import { LIVE_COLLABORATION_SECTION_LABEL } from '@canopy/ui-app/sharing/live-collaboration-copy';
import type { ZodType } from 'zod';
import { GET as revocationsRoute } from '@/app/api/internal/device-relay/live-share-revocations/route';
import { POST as tokenRoute } from '@/app/api/v1/device-relay/token/route';
import { LIVE_SHARE_BINDING_RECHECK_BATCH } from '@/lib/live-share/live-share-binding-rechecks';
import { sweepOutsideLiveShares } from '@/lib/live-share/live-share-organization';
import { releasedLocalWorkspaceId } from '@/lib/tracked-workspaces/local-checkout-binding';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import { webCoreGrants } from '@/lib/web-core/manifest';
import { outcome, webCoreTestSession } from '../../web-core/__tests__/outcome';

type Fields = Record<string, unknown>;
type Row = Fields & { id: number };

const mockTables: Record<string, Row[]> = {};
const mockEmails: EmailSendRequested[] = [];
const mockTold: unknown[] = [];
const mockSignals: unknown[] = [];
const mockDb = {
  nextId: 1000,
  tables: mockTables,
  emails: mockEmails,
  liveShareOff: new Set<unknown>(),
  lookupFails: false,
  told: mockTold,
  beforeTransaction: async (): Promise<void> => undefined,
};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  internalRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/prisma', () => {
  const relations: Record<string, [string, string, string]> = {
    container: ['sharedContainer', 'containerId', 'id'],
    grants: ['sharedContainerGrant', 'id', 'containerId'],
    liveShareAudiences: ['liveShareAudience', 'id', 'containerId'],
    team: ['organizationTeam', 'teamId', 'id'],
    users: ['organizationTeamUser', 'id', 'organizationTeamId'],
    recipientUser: ['user', 'recipientUserId', 'id'],
    organizationTeamUsers: ['organizationTeamUser', 'id', 'userId'],
    verifiedEmails: ['userVerifiedEmail', 'id', 'userId'],
    trackedWorkspace: ['trackedWorkspace', 'trackedWorkspaceId', 'id'],
    ownerOrganization: ['organization', 'ownerOrganizationId', 'id'],
  };
  const all = (name: string): Row[] => (mockDb.tables[name] ??= []);
  const fields = (value: unknown): Fields =>
    typeof value === 'object' && value !== null ? { ...value } : {};
  const plain = (value: unknown): unknown =>
    value instanceof Date ? value.getTime() : (value ?? null);
  const near = (row: Row, [table, own, theirs]: [string, string, string]) =>
    all(table).filter(
      (other) => row[own] != null && other[theirs] === row[own],
    );
  const compare: Record<string, (actual: unknown, wanted: unknown) => boolean> =
    {
      in: (a, w) => Array.isArray(w) && w.includes(a),
      notIn: (a, w) => Array.isArray(w) && !w.includes(a),
      not: (a, w) => a !== plain(w),
      equals: (a, w) => a === w,
      startsWith: (a, w) => String(a).startsWith(String(w)),
      lt: (a, w) => a !== null && Number(a) < Number(w),
      lte: (a, w) => a !== null && Number(a) <= Number(w),
      gt: (a, w) => a !== null && Number(a) > Number(w),
      gte: (a, w) => a !== null && Number(a) >= Number(w),
      mode: () => true,
    };
  const matches = (row: Row, where: unknown): boolean =>
    Object.entries(fields(where)).every(([field, wanted]) => {
      if (field === 'OR')
        return Object.values(fields(wanted)).some((w) => matches(row, w));
      if (field === 'NOT') return !matches(row, wanted);
      const relation = relations[field];
      if (relation) {
        const { some, none, ...direct } = fields(wanted);
        return none
          ? !near(row, relation).some((other) => matches(other, none))
          : near(row, relation).some((other) => matches(other, some ?? direct));
      }
      const actual = plain(row[field]);
      if (
        typeof wanted !== 'object' ||
        wanted === null ||
        wanted instanceof Date
      )
        return actual === plain(wanted);
      return Object.entries(wanted).every(([op, w]) => {
        const check = compare[op];
        if (!check) throw new Error(`The test database can't do ${op}`);
        return check(actual, w);
      });
    });
  const joined = (row: Row): Row => {
    const result: Row = { ...row };
    for (const [name, relation] of Object.entries(relations)) {
      if (relation[1] === 'id' || !(relation[1] in row)) continue;
      const [other] = near(row, relation);
      result[name] = other ? joined(other) : null;
    }
    if ('email' in row)
      result.verifiedEmails = all('userVerifiedEmail').filter(
        (entry) => entry.userId === row.id,
      );
    return result;
  };
  const model = (name: string) => {
    const find = ({ where }: { where?: unknown }) =>
      all(name).filter((row) => matches(row, where));
    const first = async (args: { where?: unknown }) => {
      const [row] = find(args);
      return row ? joined(row) : null;
    };
    const updateMany = async (args: { where?: unknown; data: Fields }) => {
      const found = find(args);
      for (const row of found) Object.assign(row, args.data);
      return { count: found.length };
    };
    return {
      findUnique: first,
      findFirst: first,
      findMany: async (args: {
        where?: unknown;
        orderBy?: unknown;
        take?: number;
      }) => {
        const order = [args.orderBy ?? { id: 'asc' }]
          .flat()
          .flatMap((by) => Object.entries(fields(by)));
        const rank = (value: unknown): number =>
          value == null ? -Infinity : Number(value);
        return find(args)
          .sort((a, b) => {
            for (const [field, how] of order) {
              const [left, right] = [rank(a[field]), rank(b[field])];
              const down = how === 'desc' || fields(how).sort === 'desc';
              if (left !== right) return left < right === down ? 1 : -1;
            }
            return a.id - b.id;
          })
          .slice(0, args.take)
          .map(joined);
      },
      count: async (args: { where?: unknown }) => find(args).length,
      create: async ({ data }: { data: Fields }) => {
        const row = {
          externalId: randomUUID(),
          createdAt: new Date(),
          viaAudience: false,
          acceptedAt: null,
          dismissedAt: null,
          teamId: null,
          ...data,
          id: ++mockDb.nextId,
        };
        all(name).push(row);
        return joined(row);
      },
      updateMany,
      update: async (args: { where: unknown; data: Fields }) => {
        await updateMany(args);
        return first(args);
      },
      deleteMany: async (args: { where?: unknown }) => {
        const doomed = find(args);
        mockRemove(name, doomed);
        return { count: doomed.length };
      },
    };
  };
  const names = [
    ...Object.values(relations).map(([table]) => table),
    'organizationUser',
    'organizationConfig',
    'sharedContainerPendingInvite',
    'liveShareGrantRevocation',
    'liveShareInviteAttempt',
    'liveShareBindingRecheck',
    'workspaceInstance',
  ];
  const prisma = {
    ...Object.fromEntries(names.map((name) => [name, model(name)])),
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      await mockDb.beforeTransaction();
      return run(prisma);
    },
    $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const stamp = /UPDATE "(\w+)"\s+SET "(\w+)_at"/.exec(sql.join('?'));
      if (!stamp) return 1;
      const row = all(
        stamp[1] === 'shared_containers'
          ? 'sharedContainer'
          : 'sharedContainerGrant',
      ).find((candidate) => candidate.id === values[0]);
      const column = `${stamp[2]}At`;
      const last = row?.[column];
      const quietMs = Number(values[1] ?? Infinity) * 1_000;
      if (!row || (last instanceof Date && +last > Date.now() - quietMs))
        return 0;
      row[column] = new Date();
      return 1;
    },
    $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (!sql.join('?').includes('SET "dismissed_at" = NULL'))
        return all('sharedContainerGrant').filter((g) => g.id === values[0]);
      const back = all('sharedContainerGrant').filter(
        (g) =>
          g.containerId === values[0] &&
          g.externalId === values[1] &&
          g.dismissedAt != null,
      );
      for (const grant of back) grant.dismissedAt = null;
      return back.map((g) => ({ recipient_user_id: g.recipientUserId }));
    },
  };
  return { prisma };
});
jest.mock('@/lib/realtime/publish', () => ({
  publishRealtimeEvent: async (
    { ownerUserId }: { ownerUserId: unknown },
    event: { type: string; payload: unknown },
  ) => {
    mockDb.told.push(ownerUserId);
    mockSignals.push(event);
    return { id: 1, published: true };
  },
}));
jest.mock('@/lib/object-storage', () => ({
  getObjectStore: async () => ({
    publicUrl: (key: string) => `https://files.test/${key}`,
    keyFromPublicUrl: (url: string) => url.slice('https://files.test/'.length),
  }),
}));
jest.mock('@/lib/verified-email-user', () => ({
  findActiveUserByVerifiedEmail: async (email: string) => {
    if (mockDb.lookupFails) throw new Error('lookup failed');
    return jest
      .requireActual<typeof import('@/lib/verified-email-user')>(
        '@/lib/verified-email-user',
      )
      .findActiveUserByVerifiedEmail(email);
  },
}));
jest.mock('@/lib/brand', () => ({
  ...jest.requireActual('@/lib/brand'),
  requireBrandForRequest: async () => ({ id: 'canopy' }),
}));
jest.mock('@/lib/email/email-transport-composition', () => ({
  ...jest.requireActual('@/lib/email/email-transport-composition'),
  submitEmailEvent: async (event: EmailSendRequested) => {
    mockDb.emails.push(event);
    return { status: 'accepted' };
  },
}));
jest.mock('@/lib/feature-flags/context', () => ({
  normalizeFeatureFlagEmail: (value: string) => value,
  buildBrowserUserFeatureFlagContext: async (user: object) => user,
}));
jest.mock('@/lib/feature-flags/server', () => ({
  variation: async (key: string, user: { externalId?: string }) =>
    key === 'canopy-live-share' && !mockDb.liveShareOff.has(user.externalId),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  isGuestPrincipal: () => false,
  getCurrentCanopyApiUser: async (request: Request) => {
    const user = mockBearer(request, 'key');
    return user
      ? { ok: true, user: { ...user, apiKeyId: 1 } }
      : { ok: false, status: 401, error: 'Unauthorized' };
  },
}));
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: async (request: Request) => {
    const user = mockBearer(request, 'session');
    return user
      ? { ok: true, user }
      : { ok: false, response: new Response(null, { status: 401 }) };
  },
}));
jest.mock('@/lib/device-relay/config', () => ({
  readDeviceRelayConfig: () => ({
    secret: 's'.repeat(40),
    relayUrl: 'wss://relay.test/v2/connect',
  }),
  readDeviceRelayRevocationsSecret: () => 'r'.repeat(40),
}));
jest.mock('@/lib/device-relay/revocations', () => ({
  DEVICE_RELAY_REVOCATION_RETENTION_MS: 24 * 60 * 60_000,
  readDatabaseTimeMs: async () => Date.now(),
  readDesktopMintTimeMs: async () => Date.now(),
}));
jest.mock('@/lib/device-relay/install-binding', () => ({
  rememberRelayInstall: async () => {
    throw new Error('A viewer’s device is not one of the owner’s');
  },
}));
jest.mock('@/lib/remote-control-entitlement', () => ({
  checkRemoteControlAdmissionEntitlement: async () => 'denied',
}));

const ORG = 1;
const ORG_ID = '6f1c1b1e-0000-4000-8000-000000000001';
const OTHER_ORG = 2;
const OWNER = 10;
const MEMBER = 11;
const OUTSIDER = 12;
const GUEST = 13;
const SERVICE = 14;
const UNVERIFIED = 15;
const TEAMMATE = 16;
const TEAM = 50;
const HOST = 'AAAAAAAAAAAAAAAAAAAAAA';
const VIEWER = 'BBBBBBBBBBBBBBBBBBBBBB';
const HOUR = 60 * 60_000;
const teamId = (id: number): string =>
  `6f1c1b1e-0000-4000-8000-0000000000${id}`;
const externalId = (id: number): string =>
  `00000000-0000-4000-8000-0000000000${id}`;

const rows = (name: string): Row[] => (mockDb.tables[name] ??= []);
function mockRemove(name: string, doomed: readonly Row[]): void {
  mockDb.tables[name] = rows(name).filter((row) => !doomed.includes(row));
  if (name === 'sharedContainerGrant')
    for (const grant of doomed)
      rows('liveShareGrantRevocation').push({
        id: ++mockDb.nextId,
        grantExternalId: grant.externalId,
        revokedAt: new Date(),
      });
  if (name === 'sharedContainer')
    for (const child of [
      'sharedContainerGrant',
      'sharedContainerPendingInvite',
    ])
      mockRemove(
        child,
        rows(child).filter((row) =>
          doomed.some((container) => container.id === row.containerId),
        ),
      );
}
function mockBearer(request: Request, kind: string): Row | undefined {
  const sent = request.headers.get('authorization');
  const cookie = kind === 'session' && request.headers.get('cookie');
  return rows('user').find(
    (row) =>
      sent === `Bearer ${kind}-${row.id}` || cookie === `session=${row.id}`,
  );
}
const user = (id: number): Row => {
  const found = rows('user').find((row) => row.id === id);
  if (!found) throw new Error(`No user ${id}`);
  return found;
};
const leave = (table: string, group: number, userId: number): void => {
  mockDb.tables[table] = rows(table).filter(
    (row) =>
      row.userId !== userId ||
      (row.organizationId ?? row.organizationTeamId) !== group,
  );
};
const outsideSharingOff = (): void => {
  rows('organizationConfig').push({
    id: 1,
    organizationId: ORG,
    allowExternalLiveSharing: false,
  });
};

beforeEach(() => {
  jest.useFakeTimers({
    now: Date.parse('2026-12-14T10:00:00Z'),
    doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
  });
  Object.assign(mockDb, {
    tables: {},
    emails: [],
    liveShareOff: new Set(),
    lookupFails: false,
    told: [],
    beforeTransaction: async () => undefined,
  });
  for (const [id, name, overrides] of [
    [OWNER, 'owner', {}],
    [MEMBER, 'member', {}],
    [OUTSIDER, 'outsider', {}],
    [GUEST, 'guest', { isAnonymous: true }],
    [SERVICE, 'bot', { isServiceAccount: true }],
    [UNVERIFIED, 'later', { emailVerified: false }],
    [TEAMMATE, 'teammate', {}],
  ] as const)
    rows('user').push({
      id,
      externalId: externalId(id),
      name,
      image: null,
      email: `${name}@example.com`,
      emailVerified: true,
      status: 'ACTIVE',
      isAnonymous: false,
      isServiceAccount: false,
      role: 'user',
      ...overrides,
    });
  for (const [id, name, personalOwnerUserId] of [
    [ORG, 'Acme', null],
    [OTHER_ORG, 'Elsewhere', null],
    [3, 'Owner (personal)', OWNER],
    [4, 'Member (personal)', MEMBER],
  ] as const)
    rows('organization').push({
      id,
      externalId: `6f1c1b1e-0000-4000-8000-00000000000${id}`,
      name,
      personalOwnerUserId,
    });
  for (const userId of [OWNER, MEMBER, TEAMMATE, SERVICE])
    rows('organizationUser').push({ id: userId, organizationId: ORG, userId });
  for (const [id, organizationId, ...members] of [
    [TEAM, ORG, OWNER, TEAMMATE],
    [51, ORG, MEMBER],
    [52, OTHER_ORG, OWNER],
  ] as const) {
    rows('organizationTeam').push({
      id,
      externalId: teamId(id),
      name: `Team ${id}`,
      organizationId,
    });
    for (const userId of members)
      rows('organizationTeamUser').push({
        id: id * 100 + userId,
        organizationTeamId: id,
        userId,
      });
  }
});
afterEach(() => jest.useRealTimers());

const RESULTS = {
  'share.create': LiveShareSchema,
  'share.delete': LiveShareDeleteResultSchema,
  'share.touch': LiveShareTouchResultSchema,
  'share.audience.set': LiveShareAudienceSetResultSchema,
  'viewer.add': LiveShareViewerSchema,
  'viewer.remove': LiveShareViewerRemoveResultSchema,
  'viewer.list': LiveShareViewerListResultSchema,
  'sharedWithMe.list': LiveShareSharedWithMeResultSchema,
  'sharedWithMe.open': LiveShareSharedWithMeOpenResultSchema,
  'sharedWithMe.dismiss': LiveShareSharedWithMeDismissResultSchema,
};
function call<T>(
  as: number,
  method: string,
  params: object,
  result: ZodType<T>,
) {
  const base = webCoreTestSession(as);
  const session: WebCoreSession = {
    ...base,
    auth: { kind: 'desktop-key', userApiKeyId: as },
    principalId: `user:${externalId(as)}`,
    user: {
      ...base.user,
      externalId: externalId(as),
      name: String(user(as).name),
      email: String(user(as).email),
    },
  };
  return outcome(
    callWebCoreOperation(session, `core.liveShare.${method}`, params, result),
  );
}
async function must<T>(answer: ReturnType<typeof outcome<T>>): Promise<T> {
  const settled = await answer;
  if (!settled.ok) throw new Error(JSON.stringify(settled.error));
  return settled.result;
}
const refused = (reason: string): object => ({
  ok: false,
  error: /[A-Z]/.test(reason)
    ? { code: `core.liveShare.${reason}` }
    : { kind: reason },
});

const create = (extra: object = {}) =>
  call(
    OWNER,
    'share.create',
    {
      kind: 'worktree',
      hostDeviceId: HOST,
      entryId: 'entry',
      title: 'Fix login',
      workspaceClientLocalId: 'ws',
      ...extra,
    },
    RESULTS['share.create'],
  );
const share = async (extra?: object): Promise<string> =>
  (await must(create(extra))).shareId;
const add = (shareId: string, name: string) =>
  call(
    OWNER,
    'viewer.add',
    { shareId, email: `${name}@example.com` },
    RESULTS['viewer.add'],
  );
const invite = async (shareId: string, name: string): Promise<string> =>
  (await must(add(shareId, name))).viewerId;
const remove = (shareId: string, viewerId: string) =>
  call(OWNER, 'viewer.remove', { shareId, viewerId }, RESULTS['viewer.remove']);
const end = (shareId: string) =>
  call(OWNER, 'share.delete', { shareId }, RESULTS['share.delete']);
const people = (shareId: string, ...features: string[]) =>
  must(
    call(
      OWNER,
      'viewer.list',
      { shareId, ...(features.length > 0 && { features }) },
      RESULTS['viewer.list'],
    ),
  );
const inbox = (as: number, ...features: string[]) =>
  must(
    call(
      as,
      'sharedWithMe.list',
      features.length > 0 ? { features } : {},
      RESULTS['sharedWithMe.list'],
    ),
  );
const listed = async (as: number): Promise<string[]> =>
  (await inbox(as, 'audience')).shares.map((row) => row.grantId);
const open = (as: number, grantId: string) =>
  call(as, 'sharedWithMe.open', { grantId }, RESULTS['sharedWithMe.open']);
const dismiss = (as: number, grantId: string) =>
  call(
    as,
    'sharedWithMe.dismiss',
    { grantId },
    RESULTS['sharedWithMe.dismiss'],
  );
const setAudience = (shareId: string, scope: string, team?: string) =>
  call(
    OWNER,
    'share.audience.set',
    { shareId, audience: { scope, ...(team && { teamId: team }) } },
    RESULTS['share.audience.set'],
  );
async function join(as: number): Promise<string> {
  const [grantId = ''] = await listed(as);
  await must(open(as, grantId));
  return grantId;
}

async function mint(authorization: string, grantId: string, kind?: string) {
  const response = await tokenRoute(
    new Request('https://web.test/api/v1/device-relay/token', {
      method: 'POST',
      headers: {
        ...(authorization && { authorization: `Bearer ${authorization}` }),
        cookie: `session=${OUTSIDER}`,
      },
      body: JSON.stringify({
        deviceId: VIEWER,
        ...(kind ? { kind } : { installId: randomUUID() }),
        liveShare: { grantId },
      }),
    }),
  );
  const { code, token } = await response.json();
  return { status: response.status, code, token: String(token) };
}
const connects = async (as: number, grantId: string): Promise<boolean> => {
  const { status, code } = await mint(`key-${as}`, grantId);
  if (status === 200) return true;
  expect([status, code]).toEqual([403, 'live_share_unavailable']);
  return false;
};
async function pull(secret = 'r'.repeat(40)): Promise<string[] | number> {
  const response = await revocationsRoute(
    new Request('https://web.test/api/internal/revocations?after=0', {
      headers: { authorization: `Bearer ${secret}` },
    }),
  );
  if (response.status !== 200) return response.status;
  return DeviceRelayLiveShareRevocationsResponseSchema.parse(
    await response.json(),
  ).revocations.map((row) => row.grantId);
}

function bind(
  owner: number | 'personal',
  { state = 'READY', workspace = 'ws', project = {} } = {},
): Row {
  const trackedWorkspaceId = ++mockDb.nextId;
  const personal = owner === 'personal';
  rows('trackedWorkspace').push({
    id: trackedWorkspaceId,
    ownerType: personal ? 'USER' : 'ORGANIZATION',
    ownerUserId: personal ? OWNER : null,
    ownerOrganizationId: personal ? null : owner,
    state: 'ACTIVE',
    ...project,
  });
  const instance: Row = {
    id: ++mockDb.nextId,
    trackedWorkspaceId,
    actorUserId: OWNER,
    localWorkspaceId: workspace,
    state,
  };
  rows('workspaceInstance').push(instance);
  return instance;
}
const orgShare = (): Promise<string> => {
  bind(ORG);
  return share();
};
const queueRechecks = (): void => {
  mockDb.tables.liveShareBindingRecheck = rows('sharedContainer').map(
    (container) => ({
      id: ++mockDb.nextId,
      containerId: container.id,
      version: 0,
      failedAttempts: 0,
      retryAt: null,
    }),
  );
};
const detach = (): void => {
  for (const instance of rows('workspaceInstance')) instance.state = 'DETACHED';
  queueRechecks();
};

it('answers desktop keys only, never browsers or agent sessions', () => {
  const granted = (auth: WebCoreSession['auth']): boolean[] => {
    const grants = webCoreGrants(`user:${externalId(OWNER)}`, auth);
    return ['core.liveShare.owner', 'core.liveShare.viewer'].map((grant) =>
      grants.has(grant),
    );
  };
  expect(granted({ kind: 'desktop-key', userApiKeyId: 1 })).toEqual([
    true,
    true,
  ]);
  for (const auth of [
    { kind: 'browser', sessionId: 1 },
    { kind: 'agent-chat', chatId: 'c' },
    { kind: 'agent-connection', agentConnectionId: 1 },
  ] as const)
    expect(granted(auth)).toEqual([false, false]);
});

const DEFAULT_CHATS = `cowork-org-${ORG_ID}`;
const DETACHED = { state: 'DETACHED' };
it.each<[string, string | null, () => unknown, string?]>([
  ['an unregistered workspace', null, () => null],
  ['a personal project', null, () => bind('personal')],
  ['the owner’s Personal organization', null, () => bind(3)],
  ['a released personal project', null, () => bind('personal', DETACHED)],
  ['a released Personal organization project', null, () => bind(3, DETACHED)],
  ['an organization’s project', ORG_ID, () => bind(ORG)],
  [
    'two bindings that agree',
    ORG_ID,
    () => [bind(ORG), bind(ORG, { state: 'CLAIMED' })],
  ],
  [
    'an organization’s default chats',
    ORG_ID,
    () => bind(ORG, { workspace: DEFAULT_CHATS }),
    DEFAULT_CHATS,
  ],
  ['default chats nobody registered', 'refused', () => null, DEFAULT_CHATS],
  ['a detached project', 'refused', () => bind(ORG, DETACHED)],
  [
    'revoked project access',
    'refused',
    () => bind(ORG, { state: 'ACCESS_REVOKED' }),
  ],
  [
    'a deleted project',
    'refused',
    () => bind(ORG, { project: { state: 'DELETED' } }),
  ],
  [
    'two bindings that disagree',
    'refused',
    () => [bind(ORG), bind('personal')],
  ],
  [
    'somebody else’s project',
    'refused',
    () => bind('personal', { project: { ownerUserId: MEMBER } }),
  ],
  ['somebody else’s Personal organization', 'refused', () => bind(4)],
  ['an organization the owner is not in', 'refused', () => bind(OTHER_ORG)],
  [
    'a binding released to a later claim',
    'refused',
    () => {
      const instance = bind(ORG, DETACHED);
      instance.localWorkspaceId = releasedLocalWorkspaceId(
        Number(instance.trackedWorkspaceId),
        'ws',
      );
    },
  ],
  [
    'a released id itself',
    'refused',
    () => null,
    releasedLocalWorkspaceId(1, 'ws'),
  ],
])(
  'decides who owns a share from the server’s record: %s',
  async (_case, organizationId, setUp, workspaceClientLocalId = 'ws') => {
    setUp();
    expect(await create({ workspaceClientLocalId })).toMatchObject(
      organizationId === 'refused'
        ? refused('workspaceUnverified')
        : { ok: true, result: { organizationId } },
    );
    expect(await create({ organizationId: ORG_ID })).toMatchObject(
      refused('invalid_argument'),
    );
  },
);

it('keeps an entry in the workspace, kind and organization it was first shared from', async () => {
  const shareId = await orgShare();
  const grantId = await invite(shareId, 'member');
  expect(await must(create({ title: 'Renamed' }))).toMatchObject({
    shareId,
    title: 'Renamed',
  });
  for (const [change, message] of [
    [
      { workspaceClientLocalId: 'elsewhere' },
      'This entry is already shared from another workspace.',
    ],
    [
      { kind: 'coworkEntry' },
      'This entry is already shared as a different kind.',
    ],
  ] as const)
    expect(await create(change)).toMatchObject({
      ok: false,
      error: { kind: 'conflict', message },
    });
  const [container] = rows('sharedContainer');
  Object.assign(container ?? {}, { hostWorkspaceId: null });
  expect(await connects(MEMBER, grantId)).toBe(false);
  expect(await listed(MEMBER)).toEqual([]);
  expect(await create({ workspaceClientLocalId: 'personal' })).toMatchObject(
    refused('organizationChanged'),
  );
  expect(await share()).toBe(shareId);
  expect(await connects(MEMBER, grantId)).toBe(true);
});

it.each<[string, () => unknown, () => void]>([
  ['an organization project is detached', () => bind(ORG), detach],
  [
    'an organization claims personal work',
    () => null,
    () => {
      bind(ORG);
      queueRechecks();
    },
  ],
])('cuts everybody off when %s', async (_case, setUp, change) => {
  setUp();
  const shareId = await share();
  const member = await invite(shareId, 'member');
  const outsider = await invite(shareId, 'outsider');
  await invite(shareId, 'nobody');
  change();
  expect(await connects(MEMBER, member)).toBe(false);
  expect(await connects(OUTSIDER, outsider)).toBe(false);
  expect(await pull()).toEqual([member, outsider]);
  expect(await connects(MEMBER, member)).toBe(false);
  expect(await listed(OUTSIDER)).toEqual([]);
  expect((await people(shareId)).viewers).toEqual([]);
  expect(await add(shareId, 'member')).toMatchObject({ ok: false });
});

it('cuts a viewer off at their next list when the relay is not pulling', async () => {
  const shareId = await orgShare();
  await must(setAudience(shareId, 'organization'));
  const grantId = await join(MEMBER);
  detach();
  expect(await listed(MEMBER)).toEqual([]);
  expect(await pull()).toEqual([grantId]);
  expect(await people(shareId, 'audience')).toMatchObject({
    audience: { scope: 'invited' },
  });
});

it('keeps viewers through a change that leaves the organization standing', async () => {
  const grantId = await invite(await orgShare(), 'member');
  bind(ORG, { state: 'CLAIMED' });
  queueRechecks();
  expect(await pull()).toEqual([]);
  expect(await connects(MEMBER, grantId)).toBe(true);
});

it.each<[string, () => Promise<void>, number]>([
  ['fails', () => Promise.reject(new Error('cannot derive')), 31_000],
  ['never finishes', () => new Promise(() => undefined), 33_000],
  [
    'finds the database gone',
    () => Promise.reject(new Error('Connection terminated unexpectedly')),
    0,
  ],
])(
  'still delivers removals in time when a workspace check %s, then retries it',
  async (_case, broken, retryMs) => {
    const shareId = await orgShare();
    const removed = await invite(shareId, 'member');
    const kept = await invite(shareId, 'outsider');
    await must(remove(shareId, removed));
    detach();
    mockDb.beforeTransaction = broken;
    let answer: unknown;
    const pulling = pull().then((grants) => (answer = grants));
    await jest.advanceTimersByTimeAsync(
      DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS - 1,
    );
    expect(answer).toEqual([removed]);
    await pulling;
    mockDb.beforeTransaction = async () => undefined;
    if (retryMs > 0) expect(await pull()).toEqual([removed]);
    jest.advanceTimersByTime(retryMs);
    expect(await pull()).toEqual([removed, kept]);
  },
);

it('retries a check immediately when the previous check used most of the budget', async () => {
  const first = await invite(await orgShare(), 'member');
  const second = await invite(await share({ entryId: 'next' }), 'member');
  detach();
  let checks = 0;
  mockDb.beforeTransaction = () =>
    new Promise<void>((resolve) => {
      if (++checks === 1) setTimeout(resolve, 1_200);
    });
  let answer: unknown;
  const pulling = pull().then((grants) => (answer = grants));
  await jest.advanceTimersByTimeAsync(
    DEVICE_RELAY_REVOCATIONS_PULL_TIMEOUT_MS - 1,
  );
  expect(answer).toEqual([first]);
  await pulling;
  mockDb.beforeTransaction = async () => undefined;
  expect(await pull()).toEqual([first, second]);
});

it('waits twice as long after each failed workspace check, up to ten minutes', async () => {
  const grantId = await invite(await orgShare(), 'member');
  detach();
  let checks = 0;
  mockDb.beforeTransaction = async () => {
    checks += 1;
    throw new Error('cannot derive');
  };
  for (const [index, wait] of [30, 60, 120, 240, 480, 600, 600].entries()) {
    expect(await pull()).toEqual([]);
    jest.advanceTimersByTime((wait - 1) * 1_000);
    await pull();
    expect([wait, checks]).toEqual([wait, index + 1]);
    jest.advanceTimersByTime(2_000);
  }
  mockDb.beforeTransaction = async () => undefined;
  expect(await pull()).toEqual([grantId]);
});

it('checks a share again at once when its workspace changes during a failing check', async () => {
  const grantId = await invite(await orgShare(), 'member');
  detach();
  mockDb.beforeTransaction = async () => {
    for (const row of rows('liveShareBindingRecheck'))
      Object.assign(row, { version: Number(row.version) + 1 });
    throw new Error('cannot derive');
  };
  expect(await pull()).toEqual([]);
  mockDb.beforeTransaction = async () => undefined;
  expect(await pull()).toEqual([grantId]);
});

it('does not let workspace checks that keep failing hold up the shares behind them', async () => {
  const grantId = await invite(await orgShare(), 'member');
  detach();
  const [due] = rows('liveShareBindingRecheck');
  const failing = Array.from(
    { length: LIVE_SHARE_BINDING_RECHECK_BATCH },
    (_, n) => ({ ...due, id: -1 - n, containerId: -1 - n }),
  );
  rows('liveShareBindingRecheck').push(...failing);
  let failures = failing.length;
  mockDb.beforeTransaction = async () => {
    if ((failures -= 1) >= 0) throw new Error('cannot derive');
  };
  expect(await pull()).toEqual([]);
  expect(await pull()).toEqual([grantId]);

  jest.advanceTimersByTime(31_000);
  const workspace = bind(ORG, { workspace: 'other' });
  const later = { entryId: 'later', workspaceClientLocalId: 'other' };
  const second = await invite(await share(later), 'member');
  workspace.state = 'DETACHED';
  rows('liveShareBindingRecheck').push({
    ...due,
    id: ++mockDb.nextId,
    containerId: rows('sharedContainer').at(-1)?.id,
  });
  expect(await pull()).toEqual([grantId, second]);
});

it('lets nobody but the owner manage a share', async () => {
  const shareId = await share();
  const viewerId = await invite(shareId, 'member');
  const attempts: [keyof typeof RESULTS, object][] = [
    ['viewer.add', { email: 'x@example.com' }],
    ['viewer.list', {}],
    ['viewer.remove', { viewerId }],
    ['share.touch', {}],
    ['share.audience.set', { audience: { scope: 'invited' } }],
  ];
  for (const [method, params] of attempts)
    expect([
      method,
      await call<unknown>(
        MEMBER,
        method,
        { shareId, ...params },
        RESULTS[method],
      ),
    ]).toMatchObject([method, refused('not_found')]);
  expect(
    await must(
      call(MEMBER, 'share.delete', { shareId }, RESULTS['share.delete']),
    ),
  ).toEqual({ deleted: false });
  expect((await people(shareId)).viewers).toMatchObject([{ viewerId }]);
});

it('invites by email without telling the owner who has an account', async () => {
  const shareId = await share();
  const names = ['outsider', 'nobody', 'guest', 'bot', 'later'];
  const answers: object[] = [];
  for (const name of names) answers.push(await must(add(shareId, name)));
  for (const answer of answers)
    expect(Object.keys(answer).sort()).toEqual([
      'addedAt',
      'email',
      'viewerId',
    ]);
  expect(rows('sharedContainerGrant')).toMatchObject([
    { recipientUserId: OUTSIDER },
  ]);
  expect(await must(add(shareId, 'OUTSIDER'))).toEqual(answers[0]);
  expect(await add(shareId, 'owner')).toMatchObject(
    refused('invalid_argument'),
  );
  expect(
    (await people(shareId)).viewers.map(({ email }) => email).sort(),
  ).toEqual(names.map((name) => `${name}@example.com`).sort());

  const renderer = createEmailRenderer({
    brandDisplayName: 'Canopy',
    publicBaseUrl: 'https://example.com',
    subjectPrefix: null,
  });
  const mails = await Promise.all(
    mockDb.emails.map(async (event) => {
      const { subject, html, text } = await renderer.render(event);
      return {
        to: event.recipients.map(({ email }) => email),
        subject,
        joins: html.includes(`https://example.com/share/live/${shareId}`),
        downloads: html.includes('https://example.com/download'),
        steps: [
          'Download Canopy',
          'Install Canopy.',
          'Log in with this email address.',
          `Find “Fix login” under ${LIVE_COLLABORATION_SECTION_LABEL}.`,
        ].filter((line) => text.includes(line)).length,
      };
    }),
  );
  expect(mails).toEqual(
    names.map((name) => ({
      to: [`${name}@example.com`],
      subject:
        'owner (owner@example.com) invited you to collaborate live on Fix login',
      joins: name === 'outsider',
      downloads: name !== 'outsider',
      steps: name === 'outsider' ? 0 : 4,
    })),
  );
});

it('gives an invite to its account once that address is verified, with the same id', async () => {
  const shareId = await orgShare();
  const later = await invite(shareId, 'later');
  expect(await listed(UNVERIFIED)).toEqual([]);
  rows('userVerifiedEmail').push({
    id: 1,
    userId: TEAMMATE,
    email: 'other@example.com',
  });
  expect(await listed(TEAMMATE)).toEqual([]);
  expect(rows('sharedContainerGrant')).toHaveLength(0);
  user(UNVERIFIED).emailVerified = true;
  expect(await inbox(UNVERIFIED)).toEqual({
    shares: [
      {
        shareId,
        grantId: later,
        kind: 'worktree',
        title: 'Fix login',
        owner: { userId: externalId(OWNER), name: 'owner' },
        organization: { id: ORG_ID, name: 'Acme' },
        hostDeviceId: HOST,
        sharedAt: expect.any(String),
      },
    ],
    nextCursor: null,
  });
  mockDb.lookupFails = true;
  const member = await invite(shareId, 'member');
  const mail = mockDb.emails.at(-1);
  expect(mail?.recipients).toMatchObject([{ email: 'member@example.com' }]);
  expect(JSON.stringify(mail)).toContain(String.raw`\"existingAccount\":false`);
  mockDb.lookupFails = false;
  outsideSharingOff();
  expect(await listed(MEMBER)).toEqual([member]);
  expect(await connects(MEMBER, member)).toBe(true);
});

it('keeps outsiders out, and members in, once an organization turns outside sharing off', async () => {
  const shareId = await orgShare();
  const member = await invite(shareId, 'member');
  const outsider = await invite(shareId, 'outsider');
  await invite(shareId, 'later');
  await sweepOutsideLiveShares(ORG);
  expect((await people(shareId)).viewers).toHaveLength(3);
  outsideSharingOff();
  expect(await connects(OUTSIDER, outsider)).toBe(false);
  expect(await listed(OUTSIDER)).toEqual([]);
  user(UNVERIFIED).emailVerified = true;
  expect(await listed(UNVERIFIED)).toEqual([]);
  await sweepOutsideLiveShares(ORG);
  expect((await people(shareId)).viewers).toMatchObject([{ viewerId: member }]);
  expect(await pull()).toEqual([outsider]);
  expect(await add(shareId, 'outsider')).toMatchObject(
    refused('outsideSharingDisabled'),
  );
  await must(remove(shareId, member));
  mockDb.lookupFails = true;
  expect(await add(shareId, 'member')).toMatchObject(refused('unavailable'));
  mockDb.lookupFails = false;
  expect(await add(shareId, 'member')).toMatchObject({ ok: true });
  mockDb.beforeTransaction = () => Promise.reject(new Error('gone'));
  await expect(sweepOutsideLiveShares(ORG)).resolves.toBeUndefined();
});

it(`stops at ${LIVE_SHARE_MAX_VIEWERS} people, counting audience members once they open the share`, async () => {
  const shareId = await orgShare();
  await must(setAudience(shareId, 'organization'));
  const first = await invite(shareId, 'outsider');
  for (let index = 1; index < LIVE_SHARE_MAX_VIEWERS; index += 1)
    await invite(shareId, `p${index}`);
  expect(await add(shareId, 'extra')).toMatchObject(refused('viewerLimit'));
  const [grantId = ''] = await listed(MEMBER);
  expect(await open(MEMBER, grantId)).toMatchObject(refused('viewerLimit'));
  expect(await connects(MEMBER, grantId)).toBe(false);
  expect(await must(remove(shareId, first))).toEqual({ removed: true });
  await must(open(MEMBER, grantId));
  expect(await add(shareId, 'extra')).toMatchObject(refused('viewerLimit'));
});

it('limits invites per hour and emails an address once a day, even after removals', async () => {
  let shareId = await share();
  const again = async (name: string): Promise<void> => {
    await must(remove(shareId, await invite(shareId, name)));
  };
  await again('target');
  await again('target');
  await must(end(shareId));
  shareId = await share();
  await again('target');
  expect(mockDb.emails).toHaveLength(1);
  for (let index = 3; index < 50; index += 1) await again(`p${index}`);
  expect(await add(shareId, 'extra')).toMatchObject(refused('rateLimited'));
  jest.advanceTimersByTime(HOUR + 1);
  await again('extra');
  const sent = mockDb.emails.length;
  await again('target');
  expect(mockDb.emails).toHaveLength(sent);
  jest.advanceTimersByTime(25 * HOUR);
  await again('target');
  expect(mockDb.emails).toHaveLength(sent + 1);
});

it('connects a viewer’s own desktop to the owner’s device, and nobody else', async () => {
  const shareId = await share();
  const grantId = await invite(shareId, 'outsider');
  const pending = await invite(shareId, 'nobody');
  mockDb.liveShareOff.add(externalId(OUTSIDER));
  const minted = await mint(`key-${OUTSIDER}`, grantId);
  expect(minted.status).toBe(200);
  const [claims = ''] = minted.token.split('.');
  expect(
    DeviceRelayLiveShareTokenClaimsSchema.parse(
      JSON.parse(Buffer.from(claims, 'base64url').toString()),
    ),
  ).toMatchObject({
    userId: externalId(OUTSIDER),
    deviceId: VIEWER,
    liveShare: {
      grantId,
      hostUserId: externalId(OWNER),
      hostDeviceId: HOST,
    },
  });
  for (const [authorization, grant, kind, status] of [
    [`key-${OWNER}`, grantId, undefined, 403],
    [`key-${MEMBER}`, grantId, undefined, 403],
    [`key-${OUTSIDER}`, pending, undefined, 403],
    [`key-${OUTSIDER}`, grantId, 'browser', 400],
    [`session-${OUTSIDER}`, grantId, 'mobile', 400],
  ] as const)
    expect([
      authorization,
      kind,
      (await mint(authorization, grant, kind)).status,
    ]).toEqual([authorization, kind, status]);

  mockDb.liveShareOff.add(externalId(OWNER));
  expect(await mint(`key-${OUTSIDER}`, grantId)).toMatchObject({
    status: 403,
    code: 'live_share_unavailable',
  });
  mockDb.liveShareOff.clear();

  expect(await must(end(shareId))).toEqual({ deleted: true });
  expect(await connects(OUTSIDER, grantId)).toBe(false);
  expect(await listed(OUTSIDER)).toEqual([]);
  expect(await pull()).toEqual([grantId]);
  expect(await pull('wrong')).toBe(401);
});

it.each<[string, () => void, boolean]>([
  [
    'the owner’s account is closed',
    () => {
      user(OWNER).status = 'INACTIVE';
    },
    false,
  ],
  [
    'a member leaves the organization',
    () => leave('organizationUser', ORG, MEMBER),
    true,
  ],
  [
    'the owner loses the feature',
    () => {
      mockDb.liveShareOff.add(externalId(OWNER));
    },
    true,
  ],
])('stops connections once %s', async (_case, change, stillListed) => {
  const grantId = await invite(await orgShare(), 'member');
  expect(await connects(MEMBER, grantId)).toBe(true);
  change();
  expect(await connects(MEMBER, grantId)).toBe(false);
  expect(await listed(MEMBER)).toEqual(stillListed ? [grantId] : []);
});

it('lets an owner who lost the feature stop sharing but not share more', async () => {
  const shareId = await orgShare();
  const grantId = await invite(shareId, 'outsider');
  await must(setAudience(shareId, 'organization'));
  mockDb.liveShareOff.add(externalId(OWNER));
  for (const answer of [
    await create({ entryId: 'another' }),
    await add(shareId, 'p'),
    await call(OWNER, 'share.touch', { shareId }, RESULTS['share.touch']),
  ])
    expect(answer).toMatchObject(refused('capability_unavailable'));
  await must(setAudience(shareId, 'team', teamId(TEAM)));
  await must(setAudience(shareId, 'invited'));
  expect(await setAudience(shareId, 'organization')).toMatchObject(
    refused('audienceUnavailable'),
  );
  expect((await people(shareId)).viewers).toHaveLength(1);
  expect(await must(remove(shareId, grantId))).toEqual({ removed: true });
  expect(await must(end(shareId))).toEqual({ deleted: true });
});

it('shows a person’s name and picture only once they open the share, to a read that asks', async () => {
  const shareId = await orgShare();
  const { accountAvatarUrlPrefix } = await inbox(MEMBER, 'identity');
  const image = `${accountAvatarUrlPrefix}${externalId(MEMBER)}/a.png`;
  Object.assign(user(MEMBER), { image });
  Object.assign(user(OUTSIDER), { name: ' Ser\u202egii\u0007 ', image });
  const member = await invite(shareId, 'member');
  const outsider = await invite(shareId, 'outsider');
  const profiles = async (): Promise<Fields> =>
    Object.fromEntries(
      (await people(shareId, 'identity', 'later-feature')).viewers.map(
        ({ viewerId, profile }) => [viewerId, profile],
      ),
    );
  expect(await connects(MEMBER, member)).toBe(true);
  expect(await profiles()).toStrictEqual({
    [member]: undefined,
    [outsider]: undefined,
  });
  expect(await open(OUTSIDER, member)).toMatchObject(refused('not_found'));
  expect(await must(open(OUTSIDER, outsider))).toEqual({ accepted: true });
  expect(await must(open(MEMBER, member))).toEqual({ accepted: true });
  expect(await must(open(MEMBER, member))).toEqual({ accepted: false });
  expect(await profiles()).toEqual({
    [member]: { name: 'member', image, external: false },
    [outsider]: { name: 'Sergii', external: true },
  });
  const legacy = (await people(shareId)).viewers;
  expect(legacy).toHaveLength(2);
  for (const viewer of legacy) expect(viewer).not.toHaveProperty('profile');
  expect(await inbox(MEMBER)).not.toHaveProperty('accountAvatarUrlPrefix');
});

it('tells a viewer which shares are new or active, at most every ten seconds', async () => {
  const shareId = await share();
  const grantId = await invite(shareId, 'member');
  const news = async (): Promise<unknown> => {
    const { shares, readAt } = await inbox(MEMBER, 'activity');
    expect(readAt).toBe(new Date().toISOString());
    return shares.map((row) => [row.activityAt, row.opened]);
  };
  const touch = () =>
    must(call(OWNER, 'share.touch', { shareId }, RESULTS['share.touch']));
  expect(await news()).toEqual([[null, false]]);
  const first = new Date().toISOString();
  expect(await touch()).toEqual({ touched: true });
  jest.advanceTimersByTime(5_000);
  expect(await touch()).toEqual({ touched: false });
  await must(open(MEMBER, grantId));
  expect(await news()).toEqual([[first, true]]);
  jest.advanceTimersByTime(5_000);
  expect(await touch()).toEqual({ touched: true });
  expect(await news()).toEqual([[new Date().toISOString(), true]]);
  const [earlierClient] = (await inbox(MEMBER)).shares;
  expect(earlierClient).not.toHaveProperty('activityAt');
  expect(earlierClient).not.toHaveProperty('opened');
});

it('updates a person’s desktops as a share comes and goes, and lets them hide it from their own list', async () => {
  const shareId = await share();
  const told = (): unknown[] => mockDb.told.splice(0);
  mockSignals.length = 0;
  const grantId = await invite(shareId, 'outsider');
  const member = await invite(shareId, 'member');
  await invite(shareId, 'nobody');
  expect(told()).toEqual([OUTSIDER, MEMBER]);
  const signal = {
    type: 'sharedcontainer.detail',
    payload: { containerId: shareId, revision: expect.any(Number) },
  };
  expect(mockSignals).toMatchObject([signal, signal]);
  await must(remove(shareId, member));
  expect(told()).toEqual([MEMBER]);

  expect(await dismiss(MEMBER, grantId)).toMatchObject(refused('not_found'));
  expect(await must(dismiss(OUTSIDER, grantId))).toEqual({ dismissed: true });
  expect(await must(dismiss(OUTSIDER, grantId))).toEqual({ dismissed: false });
  expect(await listed(OUTSIDER)).toEqual([]);
  expect((await people(shareId)).viewers).toHaveLength(2);
  expect(await connects(OUTSIDER, grantId)).toBe(true);
  expect(await invite(shareId, 'outsider')).toBe(grantId);
  expect(await listed(OUTSIDER)).toEqual([grantId]);
  expect(told()).toEqual([OUTSIDER, OUTSIDER]);
  await must(end(shareId));
  expect(told()).toEqual([OUTSIDER]);
});

it('opens a share to the whole organization, showing the owner only people who opened it', async () => {
  const shareId = await orgShare();
  const audience = {
    scope: 'organization',
    organization: { id: ORG_ID, name: 'Acme' },
  };
  expect(await must(setAudience(shareId, 'organization'))).toEqual({
    audience,
  });
  for (const as of [OUTSIDER, SERVICE, OWNER])
    expect(await listed(as)).toEqual([]);
  expect((await inbox(MEMBER, 'audience')).shares).toMatchObject([
    { shareId, access: 'organization' },
  ]);
  const [grantId = ''] = await listed(MEMBER);
  expect((await inbox(MEMBER)).shares).toEqual([]);
  expect(await connects(MEMBER, grantId)).toBe(false);
  expect(await people(shareId, 'audience')).toEqual({
    viewers: [],
    maxViewers: LIVE_SHARE_MAX_VIEWERS,
    audience,
    organizationId: ORG_ID,
  });
  expect(mockDb.told).toEqual([]);
  await must(open(MEMBER, grantId));
  expect(mockDb.told).toEqual([OWNER]);
  outsideSharingOff();
  await sweepOutsideLiveShares(ORG);
  expect(await connects(MEMBER, grantId)).toBe(true);
  expect((await people(shareId, 'audience')).viewers).toMatchObject([
    { viewerId: grantId, email: 'member@example.com', access: 'organization' },
  ]);
  expect((await people(shareId)).viewers).toEqual([]);
  expect(await must(remove(shareId, grantId))).toEqual({ removed: false });
  expect(await connects(MEMBER, grantId)).toBe(true);
});

it('opens a share only to a team its owner is on, in the share’s organization', async () => {
  const shareId = await orgShare();
  for (const team of [teamId(51), teamId(52), randomUUID()])
    expect(await setAudience(shareId, 'team', team)).toMatchObject(
      refused('audienceUnavailable'),
    );
  expect(await must(setAudience(shareId, 'team', teamId(TEAM)))).toEqual({
    audience: { scope: 'team', team: { id: teamId(TEAM), name: 'Team 50' } },
  });
  expect(await listed(MEMBER)).toEqual([]);
  expect((await inbox(TEAMMATE, 'audience')).shares).toMatchObject([
    { shareId, access: 'team' },
  ]);
  expect(await connects(TEAMMATE, await join(TEAMMATE))).toBe(true);
  const personal = await share({
    entryId: 'mine',
    workspaceClientLocalId: 'mine',
  });
  expect(await setAudience(personal, 'organization')).toMatchObject(
    refused('audienceUnavailable'),
  );
  expect(await must(setAudience(personal, 'invited'))).toEqual({
    audience: { scope: 'invited' },
  });
});

it.each<[string, () => void]>([
  ['they leave the team', () => leave('organizationTeamUser', TEAM, TEAMMATE)],
  [
    'they leave the organization',
    () => leave('organizationUser', ORG, TEAMMATE),
  ],
  [
    'the owner leaves the team',
    () => leave('organizationTeamUser', TEAM, OWNER),
  ],
])('cuts a teammate off once %s', async (_case, change) => {
  await must(setAudience(await orgShare(), 'team', teamId(TEAM)));
  const grantId = await join(TEAMMATE);
  change();
  expect(await connects(TEAMMATE, grantId)).toBe(false);
  expect(await listed(TEAMMATE)).toEqual([]);
  mockRemove('sharedContainerGrant', rows('sharedContainerGrant'));
  expect(await listed(TEAMMATE)).toEqual([]);
});

it('cuts off everyone a narrower audience leaves out, but nobody invited by email', async () => {
  const shareId = await orgShare();
  await must(setAudience(shareId, 'organization'));
  const member = await join(MEMBER);
  const teammate = await join(TEAMMATE);
  const outsider = await invite(shareId, 'outsider');
  mockDb.told = [];
  await must(setAudience(shareId, 'team', teamId(TEAM)));
  expect(mockDb.told).toEqual([MEMBER]);
  expect(await pull()).toEqual([member]);
  expect(await connects(MEMBER, member)).toBe(false);
  expect(await connects(TEAMMATE, teammate)).toBe(true);
  await must(setAudience(shareId, 'organization'));
  leave('organizationTeamUser', TEAM, TEAMMATE);
  expect(await connects(TEAMMATE, teammate)).toBe(true);
  const again = await join(MEMBER);
  expect(await invite(shareId, 'member')).toBe(again);
  await must(setAudience(shareId, 'invited'));
  expect(await pull()).toEqual([member, teammate]);
  expect(await connects(MEMBER, again)).toBe(true);
  expect(await connects(OUTSIDER, outsider)).toBe(true);
});

it('finds an organization share behind many the person owns or can no longer join', async () => {
  const shareId = await orgShare();
  await must(setAudience(shareId, 'organization'));
  leave('organizationTeamUser', TEAM, OWNER);
  const [container] = rows('sharedContainer');
  for (let index = 0; index < 60; index += 1) {
    const id = 9000 + index;
    const own = index % 2 === 0;
    rows('sharedContainer').push({
      ...container,
      id,
      externalId: randomUUID(),
      ownerUserId: own ? TEAMMATE : OWNER,
      hostEntryId: `entry-${index}`,
    });
    rows('liveShareAudience').push({
      id,
      containerId: id,
      organizationId: ORG,
      scope: own ? 'ORGANIZATION' : 'TEAM',
      teamId: own ? null : TEAM,
    });
  }
  expect((await inbox(TEAMMATE, 'audience')).shares).toMatchObject([
    { shareId },
  ]);
});
