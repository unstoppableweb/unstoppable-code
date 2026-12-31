jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/share-analytics/share-analytics-service', () => ({
  recordShareEvent: () => Promise.resolve(),
}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  accountRoute: (_name: string, handler: unknown) => handler,
  adminRoute: (_name: string, handler: unknown) => handler,
}));
let mockBrandKey = 'canopy';
jest.mock('@/lib/brand', () => ({
  ...jest.requireActual<object>('@/lib/brand'),
  requireBrandForRoute: () => Promise.resolve({}),
  requireBrandForRequest: () => Promise.resolve({ id: mockBrandKey }),
}));
jest.mock('@/lib/account/auth-gate-service', () => ({
  getFreshSessionUser: () => Promise.resolve(null),
  hasSatisfiedTwoFactorGate: () => false,
}));
jest.mock('@/lib/remote-control-entitlement', () => ({
  isRemoteControlEntitledForBrowserUser: () => Promise.resolve(true),
}));
let mockUser: Record<string, unknown> | null = null;
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: () =>
    Promise.resolve(
      mockUser
        ? { ok: true, user: mockUser }
        : { ok: false, response: Response.json({}, { status: 401 }) },
    ),
}));
jest.mock('@/lib/canopy-api-auth', () => {
  const actual = jest.requireActual<{
    getCurrentCanopyApiUser: (request: Request) => Promise<unknown>;
  }>('@/lib/canopy-api-auth');
  return {
    ...actual,
    getCurrentCanopyApiUser: (request: Request) =>
      mockUser
        ? Promise.resolve({ ok: true, user: mockUser })
        : actual.getCurrentCanopyApiUser(request),
  };
});
const mockPictures = new Map<string, Buffer>();
const mockUnchecked = new Map<string, Buffer>();
let mockPictureIsSafe = true;
jest.mock('@/lib/object-storage', () => ({
  getObjectStore: (name: 'private' | 'public') =>
    Promise.resolve({
      head: (key: string) =>
        mockPictures.has(key)
          ? Promise.resolve({})
          : Promise.reject(Object.assign(new Error('missing'), { code: 404 })),
      put: (key: string, bytes: Uint8Array) => {
        const store = name === 'public' ? mockPictures : mockUnchecked;
        store.set(key, Buffer.from(bytes));
        return Promise.resolve();
      },
      publicUrl: (key: string) => `https://storage.test/${key}`,
    }),
}));
jest.mock('@/lib/uploads/gcs-storage', () => ({
  moderateAndPublish: (key: string) => {
    const bytes = mockUnchecked.get(key);
    mockUnchecked.delete(key);
    if (!mockPictureIsSafe || !bytes) return Promise.resolve({ isSafe: false });
    mockPictures.set(key, bytes);
    return Promise.resolve({
      isSafe: true,
      url: `https://storage.test/${key}`,
    });
  },
}));

import { createHash } from 'crypto';
import sharp from 'sharp';
import {
  BOT_AVATAR_IMAGE_REFUSED,
  SHARED_BOT_CREATE_STOPPED_CODE,
  SHARED_BOT_DOCUMENT_VERSION,
  SHARED_BOT_READER_VERSION_HEADER,
  serializeSharedBotForHash,
  sharedBotIdForCreateKey,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import { serializeSharedAgentForHash } from '@canopy/protocol/agents';
import { SHARED_AGENT_READER_VERSION_HEADER } from '@canopy/protocol/canopy-core';
import { BOT_TEMPLATES } from '@canopy/protocol/bots/bot-templates';
import * as agentsRoute from '@/app/api/v1/[brandNamespace]/agents/route';
import * as agentRoute from '@/app/api/v1/[brandNamespace]/agents/[agentId]/route';
import * as publicAgentRoute from '@/app/api/v1/[brandNamespace]/public-shares/agents/[externalId]/route';
import * as publicBotRoute from '@/app/api/v1/[brandNamespace]/public-shares/bots/[externalId]/route';
import * as accountTemplatesRoute from '@/app/api/account/bot-template-catalog/templates/route';
import * as adminTemplatesRoute from '@/app/api/admin/bot-template-catalog/templates/route';
import * as adminTemplateRoute from '@/app/api/admin/bot-template-catalog/templates/[key]/route';
import * as botsRoute from '@/app/api/v1/bots/route';
import * as botRoute from '@/app/api/v1/bots/[botId]/route';
import * as publicShareRoute from '@/app/api/v1/bots/[botId]/public-share/route';
import * as reviewedPublicShareRoute from '@/app/api/v1/bots/[botId]/public-share/reviewed/route';
import * as reviewedBotRoute from '@/app/api/v1/bots/[botId]/reviewed/route';
import * as avatarsRoute from '@/app/api/v1/bots/avatars/route';
import * as keyedRoute from '@/app/api/v1/bots/keyed/route';
import * as fenceRoute from '@/app/api/v1/bots/keyed/[createKey]/route';
import * as templatesRoute from '@/app/api/v1/curated-bot-templates/route';
import {
  bundledBotTemplateContent,
  seedCuratedBotTemplates,
} from '@/lib/curated-bot-templates/seed-curated-bot-templates';
import { prisma } from '@/lib/prisma';
import { isOwnBotAvatarKey } from '@/lib/uploads/gcs-config';

type Fields = Record<string, unknown>;
interface Args {
  where: Fields;
  data: Fields;
}

const ID = '11111111-1111-4111-8111-111111111111';
const LINK_ID = '33333333-3333-4333-8333-333333333333';
const KEY = '44444444-4444-4444-8444-444444444444';
const T0 = '2026-12-07T09:00:00.000Z';
const T1 = '2026-12-07T10:00:00.000Z';
const person = (id = 7, over: object = {}): Fields => ({
  apiKeyId: 1,
  apiKeySource: 'USER',
  id,
  externalId: `user-${id}`,
  isAnonymous: false,
  isServiceAccount: false,
  organizationIds: [],
  organizationTeamIds: [],
  ...over,
});
const bot: SharedBotDocument = {
  version: SHARED_BOT_DOCUMENT_VERSION,
  id: 'bot_01m989c9m0zc6vwdz24r4730bx',
  name: 'Release helper',
  description: null,
  glyph: { kind: 'default' },
  instructions: 'Be helpful.',
  plugins: [],
  routines: [],
};
const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const hashOf = (document: SharedBotDocument): string =>
  sha256(serializeSharedBotForHash(document));
const HASH = hashOf(bot);
const LINK = {
  externalId: LINK_ID,
  pinnedContentHash: HASH,
  createdAt: new Date(T1),
  updatedAt: new Date(T1),
};

interface Ownership {
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationTeam: object | null;
  publicShare: typeof LINK | null;
}
const ownedBy = (ownerUserId: number): Ownership => ({
  ownerUserId,
  ownerOrganizationTeamId: null,
  ownerOrganizationTeam: null,
  publicShare: null,
});
const makeBot = (over: object = {}, userId = 7) => ({
  id: 1,
  externalId: ID,
  name: bot.name,
  description: null,
  contentHash: HASH,
  createdAt: new Date(T0),
  updatedAt: new Date(T1),
  createdByUserId: userId,
  ownerType: 'USER',
  ...ownedBy(userId),
  ownerOrganizationId: null,
  sharedByUserId: null,
  createdByUser: { externalId: `user-${userId}`, name: null, email: null },
  ownerUser: { externalId: `user-${userId}`, name: null },
  ownerOrganization: null,
  rawBot: bot,
  ...over,
});
let bots = new Map<string, ReturnType<typeof makeBot>>();
let claims = new Set<string>();
let memberships: object;
const stored = (id = ID) => {
  const found = bots.get(id);
  if (!found) throw new Error(`no shared Bot ${id}`);
  return found;
};
const put = (over: object = {}): void => {
  bots.set(ID, makeBot(over));
};
const changeBot = (id: unknown, data: object): Promise<{ count: number }> => {
  for (const [key, row] of bots)
    if (row.id === id) bots.set(key, { ...row, ...data });
  return Promise.resolve({ count: 1 });
};
let queue: Promise<unknown>;
const botTables = {
  $transaction: (run: (client: unknown) => Promise<unknown>) => {
    const next = queue.then(async () => {
      const before = [new Map(bots), new Set(claims)] as const;
      try {
        return await run(prisma);
      } catch (error) {
        [bots, claims] = before;
        throw error;
      }
    });
    queue = next.catch(() => undefined);
    return next;
  },
  $queryRaw: () => Promise.resolve([]),
  $executeRaw: (sql: TemplateStringsArray, ...values: unknown[]) => {
    if (!sql.join('').includes('INSERT INTO custom_bot_create_keys'))
      return Promise.resolve(1);
    const before = claims.size;
    claims.add(values.join(':'));
    return Promise.resolve(claims.size - before);
  },
  user: {
    findUnique: ({ where }: Args) =>
      Promise.resolve({ id: where.id, ...memberships }),
  },
  customBot: {
    findMany: () => Promise.resolve([]),
    findUnique: ({ where }: Args) =>
      Promise.resolve(bots.get(String(where.externalId)) ?? null),
    create: ({ data }: Args) => {
      const externalId = String(data.externalId ?? ID);
      const id = bots.size + 1;
      const made = makeBot({ ...data, id, externalId }, Number(mockUser?.id));
      bots.set(externalId, made);
      return Promise.resolve(made);
    },
    update: ({ where, data }: Args) => changeBot(where.id, data),
    updateMany: ({ where, data }: Args) => changeBot(where.id, data),
    delete: ({ where }: Args) => {
      for (const [key, row] of bots) if (row.id === where.id) bots.delete(key);
      return Promise.resolve({});
    },
  },
  customBotPublicShare: {
    upsert: async ({ where }: Args) => {
      await changeBot(where.botId, { publicShare: LINK });
      return LINK;
    },
    updateMany: ({ where, data }: Args) =>
      changeBot(where.botId, { publicShare: { ...LINK, ...data } }),
    deleteMany: async ({ where }: Args) => {
      const linked = [...bots.values()].some(
        (row) => row.id === where.botId && row.publicShare,
      );
      await changeBot(where.botId, { publicShare: null });
      return { count: linked ? 1 : 0 };
    },
    findFirst: () =>
      Promise.resolve({
        bot: { externalId: ID },
        pinnedBot: stored().rawBot,
        pinnedContentHash: stored().contentHash,
        updatedAt: new Date(T0),
        publishedByUser: null,
      }),
  },
};

const request = (
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request =>
  new Request('https://canopy.test/api', {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const params = <T extends object>(value: T): { params: Promise<T> } => ({
  params: Promise.resolve(value),
});
const atBot = () => params({ botId: ID });
const json = (response: Response): Promise<unknown> => response.json();
const update = (body: object) =>
  reviewedBotRoute.PUT(request('PUT', { bot, ...body }), atBot());
const plainUpdate = (body: object) =>
  botRoute.PUT(request('PUT', { bot, ...body }), atBot());
const publish = (body?: object) =>
  reviewedPublicShareRoute.POST(request('POST', body), atBot());
const plainPublish = () => publicShareRoute.POST(request('POST'), atBot());
const revoke = () => publicShareRoute.DELETE(request('DELETE'), atBot());
const create = () =>
  botsRoute.POST(request('POST', { bot, shareScope: 'private' }));
const keyed = (createKey = KEY, over: object = {}) =>
  keyedRoute.POST(
    request('POST', { bot, shareScope: 'private', createKey, ...over }),
  );
const fence = (createKey = KEY) =>
  fenceRoute.DELETE(request('DELETE'), params({ createKey }));
const picture = async (
  width: number,
  height = width,
  format: 'png' | 'webp' = 'webp',
) => ({
  mediaType: `image/${format}`,
  data: (
    await sharp({
      create: { width, height, channels: 4, background: '#3366ff' },
    })
      .toFormat(format)
      .toBuffer()
  ).toString('base64'),
});
const upload = (body: unknown) => avatarsRoute.POST(request('POST', body));
const review = (over: object = {}) => ({
  expectedContentHash: HASH,
  expectedUpdatedAt: stored().updatedAt.toISOString(),
  expectedPublicShareId: stored().publicShare?.externalId ?? null,
  ...over,
});

beforeEach(() => {
  mockUser = person();
  mockBrandKey = 'canopy';
  mockPictureIsSafe = true;
  mockPictures.clear();
  bots = new Map();
  claims = new Set();
  queue = Promise.resolve();
  memberships = { organizationUsers: [], organizationTeamUsers: [] };
  Object.assign(prisma, botTables);
});
afterEach(() => jest.restoreAllMocks());

it('lets a signed-in person write shared Bots, and guests and service accounts only list them', async () => {
  const writes: Array<[string, number, () => Promise<Response>]> = [
    ['create', 201, create],
    ['update', 200, () => plainUpdate({ shareScope: 'private' })],
    ['reviewed update', 200, () => update(review())],
    ['publish', 200, plainPublish],
    ['reviewed publish', 200, () => publish(review())],
    ['revoke', 204, revoke],
    ['delete', 204, () => botRoute.DELETE(request('DELETE'), atBot())],
    ['keyed create', 201, () => keyed()],
    ['stop a keyed create', 204, () => fence()],
    ['picture', 200, async () => upload(await picture(64))],
  ];
  for (const [name, status, call] of writes)
    expect([name, (await call()).status]).toEqual([name, status]);
  expect(bots.size).toBe(0);
  put();
  claims.clear();
  mockPictures.clear();
  const before = stored();
  for (const over of [
    { isServiceAccount: true },
    { apiKeySource: 'GUEST', isAnonymous: true },
    { apiKeySource: 'MANUAL', isAnonymous: true },
  ]) {
    mockUser = person(7, over);
    for (const [name, , call] of writes)
      expect([name, over, (await call()).status]).toEqual([name, over, 403]);
    expect((await botsRoute.GET(request('GET'))).status).toBe(200);
  }
  expect([stored(), bots.size, claims.size, mockPictures.size]).toEqual([
    before,
    1,
    0,
    0,
  ]);
});

describe('a shared Bot changes only from the version that was reviewed', () => {
  it('refuses another revision, content or link, and an incomplete review', async () => {
    put();
    const before = stored();
    for (const stale of [
      { expectedUpdatedAt: T0 },
      { expectedContentHash: 'h-other' },
      { expectedPublicShareId: LINK_ID },
    ]) {
      expect((await publish(review(stale))).status).toBe(409);
      expect(
        (await update({ ...review(stale), shareScope: 'private' })).status,
      ).toBe(409);
    }
    for (const partial of [
      undefined,
      {},
      { expectedContentHash: HASH },
      { expectedContentHash: HASH, expectedUpdatedAt: T1 },
      review({ expectedUpdatedAt: 'yesterday' }),
    ]) {
      expect((await publish(partial)).status).toBe(400);
      expect((await update(partial ?? {})).status).toBe(400);
    }
    expect(stored()).toBe(before);
    expect((await update(review())).status).toBe(200);
    expect((await publish(review())).status).toBe(200);
  });

  it('moves the revision on publishing, revoking and changing the audience, even within a millisecond', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(T1));
    put();
    const steps: Array<() => Promise<Response>> = [
      () => publish(review()),
      () => update({ ...review(), shareScope: 'private' }),
      revoke,
      () => publish(review()),
      () =>
        update({
          ...review(),
          shareScope: 'private',
          revokePublicShare: { externalId: LINK_ID, updatedAt: T1 },
        }),
    ];
    for (const step of steps) {
      const old = review();
      const answer = await step();
      expect(answer.ok).toBe(true);
      const { updatedAt, publicShare } = stored();
      expect(updatedAt.getTime()).toBeGreaterThan(
        Date.parse(old.expectedUpdatedAt),
      );
      if (answer.status === 200)
        expect(JSON.stringify(await json(answer))).toContain(
          updatedAt.toISOString(),
        );
      expect((await publish(old)).status).toBe(409);
      expect((await update({ ...old, shareScope: 'private' })).status).toBe(
        409,
      );
      expect(stored().publicShare).toBe(publicShare);
    }
    expect(stored().publicShare).toBeNull();
  });

  it('answers a retry of a saved edit with the Bot as it is now, and refuses it once others edited', async () => {
    put({ publicShare: LINK });
    const edited = { ...bot, instructions: 'Be brief.' };
    const first = { bot: edited, ...review() };
    expect((await update(first)).status).toBe(200);
    const retry = async (send: () => Promise<Response>, link: unknown) => {
      const before = stored();
      const response = await send();
      expect(response.status).toBe(200);
      expect(await json(response)).toMatchObject({
        bot: edited,
        contentHash: hashOf(edited),
        updatedAt: before.updatedAt.toISOString(),
        publicShare: link,
      });
      expect(stored()).toBe(before);
    };
    for (const send of [
      () => update(first),
      () => plainUpdate({ bot: edited, expectedContentHash: HASH }),
      () => plainUpdate({ bot: edited, expectedUpdatedAt: T1 }),
    ])
      await retry(send, { upToDate: true });
    for (const more of [
      { shareScope: 'private' },
      { revokePublicShare: { externalId: LINK_ID, updatedAt: T1 } },
    ])
      expect((await update({ ...first, ...more })).status).toBe(409);
    await plainUpdate({ bot: edited, shareScope: 'private' });
    expect((await revoke()).status).toBe(204);
    await retry(() => update(first), null);

    mockUser = person(8);
    expect((await update(first)).status).toBe(404);
    mockUser = person();
    const others = { ...bot, instructions: 'Be thorough.' };
    expect((await plainUpdate({ bot: others })).status).toBe(200);
    expect((await update(first)).status).toBe(409);
    await plainUpdate({ bot: others, shareScope: 'private' });
    expect((await update(first)).status).toBe(409);
    expect(stored().contentHash).toBe(hashOf(others));
  });
});

describe('a create key makes one shared Bot, once', () => {
  const idFor = (user: string): string =>
    sharedBotIdForCreateKey(user, KEY, (data) =>
      createHash('sha1').update(data).digest(),
    );

  it('returns the same Bot to a repeat or a race, and another to another account', async () => {
    const race = await Promise.all([keyed(), keyed()]);
    expect(race.map((r) => r.status)).toEqual([201, 200]);
    for (const response of [...race, await keyed(KEY, { bot: {} })])
      expect(await json(response)).toMatchObject({ id: idFor('user-7') });
    mockUser = person(8);
    expect((await keyed()).status).toBe(201);
    expect([...bots.keys()]).toEqual([idFor('user-7'), idFor('user-8')]);
  });

  it('never creates after a stop, whether the create came first or not', async () => {
    for (const before of [false, true]) {
      claims.clear();
      if (before) expect((await keyed()).status).toBe(201);
      expect((await fence()).status).toBe(204);
      const late = await keyed();
      expect(late.status).toBe(409);
      expect(await json(late)).toMatchObject({
        code: SHARED_BOT_CREATE_STOPPED_CODE,
      });
      expect((await fence()).status).toBe(204);
      expect(bots.size).toBe(0);
    }
  });

  it('keeps the key usable after a refused document, and refuses a key that is not a UUID', async () => {
    expect((await keyed(KEY, { bot: {} })).status).toBe(400);
    expect((await keyed('not-a-key')).status).toBe(400);
    expect((await fence('not-a-key')).status).toBe(400);
    expect([claims.size, bots.size]).toEqual([0, 0]);
    expect((await keyed()).status).toBe(201);
  });

  it('checks current Team membership before showing or deleting the Bot', async () => {
    const id = idFor('user-7');
    const organization = { externalId: 'org-3', name: 'Org' };
    const team = { externalId: 'team-5', organizationId: 3 };
    await keyed();
    bots.set(id, {
      ...stored(id),
      ownerType: 'TEAM',
      ownerUserId: null,
      ownerOrganizationTeamId: 5,
      ownerOrganizationTeam: { ...team, name: 'Team', organization },
    });
    mockUser = person(7, { organizationIds: [3], organizationTeamIds: [5] });
    expect((await keyed()).status).toBe(404);
    claims.clear();
    expect((await fence()).status).toBe(404);
    expect(bots.has(id)).toBe(true);
    expect([...claims]).toEqual([`7:${KEY}`]);
    memberships = {
      organizationUsers: [{ organizationId: 3, organization }],
      organizationTeamUsers: [
        { organizationTeamId: 5, organizationTeam: team },
      ],
    };
    expect((await keyed()).status).toBe(200);
  });
});

it('serves an image avatar to apps that can read it, the default mark to older ones, and accepts a review of either', async () => {
  const png = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(64, 16);
  png.writeUInt32BE(64, 20);
  const image: SharedBotDocument = {
    ...bot,
    glyph: {
      kind: 'image',
      mediaType: 'image/png',
      data: png.toString('base64'),
    },
  };
  put({ rawBot: image, contentHash: hashOf(image) });
  for (const reader of ['2', null, '1', 'two', '2.0']) {
    const get = request(
      'GET',
      undefined,
      reader === null ? {} : { [SHARED_BOT_READER_VERSION_HEADER]: reader },
    );
    const served = reader === '2' ? image : bot;
    for (const response of [
      await botRoute.GET(get, atBot()),
      await publicBotRoute.GET(
        get,
        params({ brandNamespace: 'canopy', externalId: ID }),
      ),
    ])
      expect(await json(response)).toMatchObject({
        bot: served,
        contentHash: hashOf(served),
      });
  }
  for (const [expectedContentHash, status] of [
    [HASH, 200],
    [hashOf(image), 200],
    [hashOf({ ...image, name: 'Other' }), 409],
  ] as const)
    expect((await publish(review({ expectedContentHash }))).status).toBe(
      status,
    );
  const save = { bot: image, expectedContentHash: HASH };
  expect((await plainUpdate(save)).status).toBe(409);
  const retried = { ...review(save), expectedUpdatedAt: T0 };
  expect((await update(retried)).status).toBe(200);
  expect(
    (await update({ ...retried, expectedContentHash: hashOf(image) })).status,
  ).toBe(409);
});

it("stores a Bot picture as a small PNG under the person's own pictures, and refuses unsafe or invalid ones", async () => {
  const body = await picture(256);
  const answer = await json(await upload(body));
  const [key = '', png] = [...mockPictures][0] ?? [];
  expect(answer).toEqual({ url: `https://storage.test/${key}` });
  expect(isOwnBotAvatarKey(key, 'user-7')).toBe(true);
  expect(isOwnBotAvatarKey(key, 'someone-else')).toBe(false);
  expect(await sharp(png).metadata()).toMatchObject({
    format: 'png',
    width: 128,
    height: 128,
  });
  expect(mockUnchecked.size).toBe(0);
  mockPictureIsSafe = false;
  expect(await json(await upload(body))).toEqual(answer);
  const small = await picture(64);
  const refused = await upload(small);
  expect(refused.status).toBe(422);
  expect(await json(refused)).toMatchObject({ code: BOT_AVATAR_IMAGE_REFUSED });
  mockPictureIsSafe = true;
  for (const invalid of [
    'text',
    { mediaType: 'image/svg+xml', data: 'PHN2Zz4=' },
    await picture(64, 32, 'png'),
    { ...small, extra: true },
  ])
    expect((await upload(invalid)).status).toBe(400);
  expect(mockPictures.size).toBe(1);
});

describe('a shared Agent keeps the exact plugin versions it was shared with', () => {
  const PIN = 'a'.repeat(40);
  const NEXT = 'b'.repeat(40);
  const plugin = {
    type: 'claude_plugin',
    marketplace: { type: 'github', repo: 'acme/plugins' },
    plugin_name: 'ops',
  } as const;
  const agentOf = (revision?: string) => ({
    version: 1 as const,
    id: 'agent_model_ops',
    name: 'Ops',
    baseModel: 'sonnet',
    instructions: 'Deploy carefully.',
    plugins: [revision === undefined ? plugin : { ...plugin, revision }],
  });
  const AGENT_HASH = sha256(serializeSharedAgentForHash(agentOf()));
  let saved: Fields | null;
  let link: Fields | null;
  let revisions: number;
  const linkTo = (pinnedAgent: unknown): Fields => ({
    externalId: ID,
    agent: { externalId: ID },
    pinnedAgent,
    pinnedContentHash: AGENT_HASH,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    packageLink: null,
    publishedByUser: null,
  });
  const at = () => params({ brandNamespace: 'canopy', agentId: ID });
  const share = (agent: unknown) =>
    agentsRoute.POST(
      request('POST', { agent, shareScope: 'private' }),
      params({ brandNamespace: 'canopy' }),
    );
  const change = (agent: unknown, expectedContentHash = AGENT_HASH) =>
    agentRoute.PUT(request('PUT', { agent, expectedContentHash }), at());

  beforeEach(() => {
    saved = null;
    link = null;
    revisions = 0;
    Object.assign(prisma, {
      customAgent: {
        findUnique: () =>
          Promise.resolve(
            saved && {
              ...makeBot(),
              modelId: 'agent_model_ops',
              baseModel: 'sonnet',
              packageLink: null,
              ...saved,
              publicShare: link,
            },
          ),
        create: ({ data }: Args) => {
          saved = data;
          return Promise.resolve({ id: 1, externalId: ID });
        },
        updateMany: ({ where, data }: Args) => {
          if (where.contentHash !== saved?.contentHash)
            return Promise.resolve({ count: 0 });
          saved = { ...saved, ...data };
          return Promise.resolve({ count: 1 });
        },
      },
      customAgentRevision: {
        create: () => Promise.resolve((revisions += 1)),
      },
      customAgentPublicShare: { findFirst: () => Promise.resolve(link) },
    });
  });

  it('saves pins without changing the content hash, and serves them only to apps that can read them', async () => {
    expect((await share(agentOf())).status).toBe(201);
    expect(JSON.stringify(saved?.rawAgent)).toBe(
      serializeSharedAgentForHash(agentOf()),
    );
    expect((await share(agentOf(PIN.toUpperCase()))).status).toBe(201);
    revisions = 0;
    link = linkTo(agentOf(PIN));
    for (const reader of ['2', null, '1', 'x', '02']) {
      const get = request(
        'GET',
        undefined,
        reader === null ? {} : { [SHARED_AGENT_READER_VERSION_HEADER]: reader },
      );
      const served = {
        agent: agentOf(reader === '2' ? PIN : undefined),
        contentHash: AGENT_HASH,
      };
      for (const response of [
        await agentRoute.GET(get, at()),
        await publicAgentRoute.GET(
          get,
          params({ brandNamespace: 'canopy', externalId: ID }),
        ),
      ]) {
        const answer = await json(response);
        expect(answer).toMatchObject(served);
        expect(JSON.stringify(answer).includes(PIN)).toBe(reader === '2');
      }
    }
    expect((await change(agentOf(NEXT), 'f'.repeat(64))).status).toBe(409);
    expect(saved?.rawAgent).toEqual(agentOf(PIN));
    for (const next of [agentOf(NEXT), agentOf()]) {
      expect((await change(next)).status).toBe(200);
      expect(saved).toMatchObject({ rawAgent: next, contentHash: AGENT_HASH });
      expect(saved?.rawAgent).toEqual(next);
    }
    expect(revisions).toBe(0);
  });

  it('shows a public link as out of date when only its pins differ', async () => {
    await share(agentOf(NEXT));
    for (const [pinned, upToDate] of [
      [agentOf(PIN), false],
      [agentOf(NEXT), true],
    ] as const) {
      link = linkTo(pinned);
      expect(
        await json(await agentRoute.GET(request('GET'), at())),
      ).toMatchObject({ publicShare: { upToDate } });
    }
  });

  it.each([
    ['a branch name', { ...plugin, revision: 'main' }],
    ['a short commit', { ...plugin, revision: 'abc1234' }],
    [
      'a pin on a skill',
      {
        type: 'skill',
        source: { type: 'github', repo: 'acme/skills' },
        skill_name: 'deploy',
        revision: PIN,
      },
    ],
  ])('refuses %s', async (_name, ref) => {
    const response = await share({ ...agentOf(), plugins: [ref] });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('abc1234');
    expect(saved).toBeNull();
  });
});

describe('the Bot template catalog', () => {
  const MARKER = 'zq7marker';
  const BRANDS = [
    { id: 1, key: 'canopy', name: 'Canopy' },
    { id: 2, key: 'other', name: 'Other' },
  ];
  interface BrandLink {
    brandId: number;
    active: boolean | null;
  }
  interface Template extends Fields {
    id: number;
    key: string;
    revision: number;
    contentVersion: number;
    brands: BrandLink[];
  }
  let templates: Template[];
  const shown = (row: Template): Fields => ({
    ...row,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    brands: row.brands.map(({ brandId, active }) => ({
      active,
      brand: BRANDS.find((brand) => brand.id === brandId),
    })),
  });
  const matches = (value: unknown, where: unknown): boolean => {
    if (typeof where !== 'object' || where === null) return value === where;
    return Object.entries(where).every(([op, want]: [string, unknown]) => {
      const all = Array.isArray(want) ? want : [];
      if (op === 'AND') return all.every((each) => matches(value, each));
      if (op === 'OR') return all.some((each) => matches(value, each));
      if (op === 'some')
        return Array.isArray(value) && value.some((v) => matches(v, want));
      if (op === 'gt')
        return typeof want === 'number'
          ? Number(value) > want
          : String(value) > String(want);
      if (op === 'contains')
        return String(value).toLowerCase().includes(String(want).toLowerCase());
      if (op === 'mode') return true;
      return matches(
        Object.entries(value ?? {}).find(([k]) => k === op)?.[1],
        want,
      );
    });
  };
  const template = (over: object = {}) => {
    const bundled = BOT_TEMPLATES.find((entry) => entry.id === 'pr-reviewer');
    if (!bundled) throw new Error('pr-reviewer is bundled');
    return { ...bundledBotTemplateContent(bundled), ...over };
  };
  const row = (key = 'pr-reviewer'): Template => {
    const found = templates.find((entry) => entry.key === key);
    if (!found) throw new Error(`no template ${key}`);
    return found;
  };
  const add = (over: object = {}) =>
    adminTemplatesRoute.POST(
      request('POST', {
        key: 'pr-reviewer',
        template: template(),
        brands: [{ externalId: 'canopy' }],
        ...over,
      }),
    );
  const admin = (
    method: 'GET' | 'PATCH' | 'DELETE',
    etag?: string,
    body?: object,
  ) =>
    adminTemplateRoute[method](
      request(method, body, etag === undefined ? {} : { 'If-Match': etag }),
      params({ key: 'pr-reviewer' }),
    );
  const v1 = (query = '', headers = {}) =>
    templatesRoute.GET(
      new Request(`https://canopy.test/api${query}`, { headers }),
    );
  const portal = (query = '') =>
    accountTemplatesRoute.GET(new Request(`https://canopy.test/api${query}`));
  const page = async (response: Response) => {
    expect(response.status).toBe(200);
    const body: {
      data: Array<{ key: string }>;
      nextCursor: string | null;
    } = await response.json();
    return { keys: body.data.map((entry) => entry.key), next: body.nextCursor };
  };

  beforeEach(() => {
    templates = [];
    Object.assign(prisma, {
      brand: {
        findMany: ({ where }: { where: { key: { in: string[] } } }) =>
          Promise.resolve(BRANDS.filter((b) => where.key.in.includes(b.key))),
      },
      curatedBotTemplate: {
        create: ({
          data,
        }: {
          data: { brands: { create: BrandLink[] } } & Fields;
        }) => {
          const key = String(data.key);
          if (templates.some((entry) => entry.key === key))
            return Promise.reject(
              Object.assign(new Error('dup'), { code: 'P2002' }),
            );
          const made = {
            popular: false,
            sortOrder: 0,
            internalNotes: null,
            ...data,
            id: templates.length + 1,
            key,
            revision: 1,
            contentVersion: 1,
            brands: data.brands.create,
          };
          templates.push(made);
          return Promise.resolve(shown(made));
        },
        findUnique: ({ where }: Args) => {
          const found = templates.find((entry) => entry.key === where.key);
          return Promise.resolve(found ? shown(found) : null);
        },
        update: ({ data }: Args) => {
          const { revision, contentVersion, brands, ...fields } = data;
          const target = row();
          Object.assign(target, fields);
          if (revision) target.revision += 1;
          if (contentVersion) target.contentVersion += 1;
          if (matches(brands, { updateMany: { data: { active: false } } }))
            for (const each of target.brands) each.active = false;
          return Promise.resolve(shown(target));
        },
        findMany: ({
          where,
          orderBy,
          take,
        }: {
          where: unknown;
          orderBy: Array<Record<string, string>>;
          take: number;
        }) =>
          Promise.resolve(
            templates
              .map(shown)
              .filter((entry) => matches(entry, where))
              .sort((a, b) => {
                for (const term of orderBy)
                  for (const [field, direction] of Object.entries(term)) {
                    if (a[field] === b[field]) continue;
                    const above = matches(a[field], {
                      gt:
                        typeof b[field] === 'string'
                          ? b[field]
                          : Number(b[field]),
                    });
                    return above === (direction === 'asc') ? 1 : -1;
                  }
                return 0;
              })
              .slice(0, take),
          ),
      },
    });
  });

  it('is edited only by admins', async () => {
    await add();
    templates = [];
    for (const over of [{}, { isServiceAccount: true }]) {
      mockUser = person(7, over);
      for (const response of [
        await add(),
        await admin('PATCH', '"1"', { popular: true }),
        await admin('DELETE', '"1"'),
        await admin('GET'),
      ])
        expect(response.status).toBe(403);
    }
    expect(templates).toEqual([]);
  });

  it('starts a template hidden, saves only over the revision that was read, and turns off everything on delete', async () => {
    mockUser = person(7, { role: 'ADMIN' });
    for (const visible of [
      { active: true },
      { brands: [{ externalId: 'canopy', active: true }] },
    ])
      expect((await add(visible)).status).toBe(400);
    const added = await add();
    expect([added.status, added.headers.get('ETag')]).toEqual([201, '"1"']);
    expect(await json(added)).toMatchObject({
      active: false,
      brands: [{ externalId: 'canopy', active: null }],
    });
    expect((await add()).status).toBe(409);
    for (const [etag, status] of [
      [undefined, 428],
      ['W/"1"', 400],
      ['"7"', 412],
    ] as const) {
      expect((await admin('PATCH', etag, { popular: true })).status).toBe(
        status,
      );
      expect((await admin('DELETE', etag)).status).toBe(status);
    }
    const saved = await admin('PATCH', '"1"', {
      template: template(),
      active: true,
      popular: true,
    });
    expect(saved.headers.get('ETag')).toBe('"2"');
    expect((await admin('PATCH', '"1"', { popular: false })).status).toBe(412);
    expect(row()).toMatchObject({ popular: true, contentVersion: 1 });
    const edit = { template: template({ description: 'Reviews code.' }) };
    expect(await json(await admin('PATCH', '"2"', edit))).toMatchObject({
      revision: 3,
      contentVersion: 2,
    });
    expect(await json(await admin('DELETE', '"3"'))).toMatchObject({
      active: false,
      brands: [{ externalId: 'canopy', active: false }],
    });
  });

  it('refuses unknown fields and unsafe content without repeating them', async () => {
    mockUser = person(7, { role: 'ADMIN' });
    for (const over of [
      { [`extra_${MARKER}`]: MARKER },
      ...[
        { plugins: [MARKER] },
        { description: `Mail ${MARKER}@example.com` },
        { job: [`See https://${MARKER}.test`] },
        { job: [`Token ${MARKER}0123456789abcdefABCDEF`] },
        { glyph: { kind: 'image', url: MARKER } },
      ].map((unsafe) => ({ template: template(unsafe) })),
    ]) {
      const response = await add(over);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(MARKER);
    }
    expect(templates).toEqual([]);
  });

  it('is seeded with every bundled template, hidden until a brand is linked, and a rerun keeps edits', async () => {
    const ids = BOT_TEMPLATES.map((entry) => entry.id);
    await expect(seedCuratedBotTemplates()).resolves.toEqual({
      created: ids,
      kept: [],
    });
    for (const entry of BOT_TEMPLATES)
      expect(row(entry.id)).toMatchObject({
        active: false,
        content: bundledBotTemplateContent(entry),
      });
    expect((await page(await v1())).keys).toEqual([]);
    row().name = 'Edited';
    await expect(seedCuratedBotTemplates(['canopy'])).resolves.toEqual({
      created: [],
      kept: ids,
    });
    expect(row().name).toBe('Edited');
  });

  it('shows each brand its own templates, popular first, across pages', async () => {
    await seedCuratedBotTemplates(['canopy']);
    row('release-notes').sortOrder = row('deploy-watch').sortOrder;
    const popular = [
      'ci-failures',
      'pr-reviewer',
      'daily-standup',
      'project-triage',
    ];
    const expected = [
      ...popular,
      ...BOT_TEMPLATES.map((entry) => entry.id)
        .filter((id) => !popular.includes(id) && id !== 'release-notes')
        .flatMap((id) => (id === 'deploy-watch' ? [id, 'release-notes'] : id)),
    ];
    expect((await page(await v1())).keys).toEqual(expected);
    const paged: string[] = [];
    let query = '?limit=4';
    for (;;) {
      const { keys, next } = await page(await portal(query));
      paged.push(...keys);
      if (next === null) break;
      query = `?limit=4&cursor=${next}`;
    }
    expect(paged).toEqual(expected);
    expect((await page(await v1('?q=STANDUP'))).keys).toEqual([
      'daily-standup',
    ]);
    row('pr-reviewer').active = false;
    row('ci-failures').brands = [{ brandId: 1, active: false }];
    row('docs-keeper').active = false;
    row('docs-keeper').brands = [{ brandId: 1, active: true }];
    expect((await page(await v1())).keys).toEqual(
      expected.filter((id) => id !== 'pr-reviewer' && id !== 'ci-failures'),
    );
    mockBrandKey = 'other';
    for (const read of [v1, portal])
      expect((await page(await read())).keys).toEqual([]);
    mockUser = null;
    for (const response of [
      await v1(),
      await v1('', { Authorization: 'Bearer nope' }),
      await portal(),
    ])
      expect(response.status).toBe(401);
  });

  it('refuses a bad query and leaves out a damaged template, repeating neither', async () => {
    await seedCuratedBotTemplates(['canopy']);
    for (const query of [
      `?${MARKER}=1`,
      `?limit=${MARKER}`,
      `?cursor=${MARKER}`,
      `?q=${MARKER.repeat(8)}`,
      '?limit=1&limit=2',
    ]) {
      const response = await v1(query);
      expect([query, response.status]).toEqual([query, 400]);
      expect(await response.text()).not.toContain(MARKER);
    }
    const unsafe = template({ job: [`See https://${MARKER}.test`] });
    row().content = unsafe;
    row('ci-failures').contentHash = '0'.repeat(64);
    const response = await v1();
    expect(await response.clone().text()).not.toContain(MARKER);
    const { keys } = await page(response);
    expect(keys).toHaveLength(BOT_TEMPLATES.length - 2);
    expect(keys).not.toContain('pr-reviewer');
    expect(keys).not.toContain('ci-failures');
  });
});
