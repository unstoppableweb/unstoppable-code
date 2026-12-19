/**
 * CAN-9525: an update and a public-link publish carry the version the person
 * reviewed (content hash and revision), and the Bot service compares both
 * under the row lock: a version moved elsewhere is a 409 and nothing is
 * written. The desktop sends them to the reviewed routes (`…/reviewed`),
 * which require that version, so a server without them writes nothing
 * (rule R4); the original routes keep it optional for their other callers.
 *
 * CAN-9524: only a signed-in person writes a shared Bot. Every Bot write
 * route (create, update, delete, publish and revoke a public link) answers a
 * service-account key, a desktop guest key and a browser guest session 403
 * before it reads the body or calls the Bot service, so none of them can
 * create, own, share or publish a Bot. A person writes as before, and reads
 * stay open: a guest still lists its (empty) Bots.
 *
 * Bot pictures for Slack: only a signed-in person stores a Bot's image
 * avatar with their profile pictures (`POST /bots/avatars`). It is stored
 * as a PNG keyed by its content hash under their own profile pictures,
 * after the profile picture safety check, and a repeat upload finds it.
 *
 * CAN-10551: only an admin writes a curated Bot template. A new one is
 * inactive, an edit names the revision it read (If-Match) and is compared
 * under the row lock, the content version moves only with the content, and
 * a refusal never repeats what was sent.
 */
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
// The public share route's brand check passes; it is not what these test.
// The curated Bot template reads take the request's brand from here
// (CAN-10557).
let mockBrandKey = 'canopy';
jest.mock('@/lib/brand', () => ({
  ...jest.requireActual<object>('@/lib/brand'),
  requireBrandForRoute: () => Promise.resolve({}),
  requireBrandForRequest: () => Promise.resolve({ id: mockBrandKey }),
}));

// The admin guard's session path: no browser session in these tests, so a
// key that isn't an admin's is refused (CAN-10551).
jest.mock('@/lib/account/auth-gate-service', () => ({
  getFreshSessionUser: () => Promise.resolve(null),
  hasSatisfiedTwoFactorGate: () => false,
}));
// The Portal's template read: no session unless a test signs one in, and
// Remote Control is available to it (CAN-10557).
let mockSessionUser: Record<string, unknown> | null = null;
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: () =>
    Promise.resolve(
      mockSessionUser === null
        ? {
            ok: false,
            response: Response.json({ error: 'Unauthorized' }, { status: 401 }),
          }
        : { ok: true, user: mockSessionUser },
    ),
}));
jest.mock('@/lib/remote-control-entitlement', () => ({
  isRemoteControlEntitledForBrowserUser: () => Promise.resolve(true),
}));

let mockUser: Record<string, unknown> = {};
// When set, the real key check runs: a request without a key gets its 401.
let mockRealKeyCheck = false;
jest.mock('@/lib/canopy-api-auth', () => {
  const actual = jest.requireActual<{
    getCurrentCanopyApiUser: (request: Request) => Promise<unknown>;
  }>('@/lib/canopy-api-auth');
  return {
    ...actual,
    getCurrentCanopyApiUser: (request: Request) =>
      mockRealKeyCheck
        ? actual.getCurrentCanopyApiUser(request)
        : Promise.resolve({ ok: true, user: mockUser }),
  };
});

const mockService = {
  listSharedBots: jest.fn(),
  createSharedBot: jest.fn(),
  createKeyedSharedBot: jest.fn(),
  fenceKeyedSharedBot: jest.fn(),
  getSharedBot: jest.fn(),
  updateSharedBot: jest.fn(),
  deleteSharedBot: jest.fn(),
  publishBotPublicShare: jest.fn(),
  revokeBotPublicShare: jest.fn(),
  storeBotAvatarImage: jest.fn(),
};
/** The private and public stores, and what the safety check saw. */
const mockStores = {
  private: new Map<string, Buffer>(),
  public: new Map<string, Buffer>(),
};
const mockModeration: { safe: boolean; keys: string[] } = {
  safe: true,
  keys: [],
};
jest.mock('@/lib/object-storage', () => ({
  getObjectStore: (name: 'private' | 'public') =>
    Promise.resolve({
      head: (key: string) => {
        const bytes = mockStores[name].get(key);
        return bytes === undefined
          ? Promise.reject(Object.assign(new Error('missing'), { code: 404 }))
          : Promise.resolve({ sizeBytes: bytes.byteLength });
      },
      put: (key: string, bytes: Uint8Array) => {
        mockStores[name].set(key, Buffer.from(bytes));
        return Promise.resolve();
      },
      publicUrl: (key: string) => `https://storage.test/${key}`,
    }),
}));
jest.mock('@/lib/uploads/gcs-storage', () => ({
  moderateAndPublish: (key: string) => {
    mockModeration.keys.push(key);
    const bytes = mockStores.private.get(key);
    mockStores.private.delete(key);
    if (!mockModeration.safe || bytes === undefined) {
      return Promise.resolve({ isSafe: false });
    }
    mockStores.public.set(key, bytes);
    return Promise.resolve({
      isSafe: true,
      url: `https://storage.test/${key}`,
    });
  },
}));
jest.mock('@/lib/bots/bot-avatar-image', () => ({
  ...jest.requireActual<object>('@/lib/bots/bot-avatar-image'),
  storeBotAvatarImage: (...args: unknown[]) =>
    mockService.storeBotAvatarImage(...args),
}));
jest.mock('@/lib/bots/bot-service', () => ({
  ...jest.requireActual<object>('@/lib/bots/bot-service'),
  listSharedBots: (...args: unknown[]) => mockService.listSharedBots(...args),
  createSharedBot: (...args: unknown[]) => mockService.createSharedBot(...args),
  createKeyedSharedBot: (...args: unknown[]) =>
    mockService.createKeyedSharedBot(...args),
  fenceKeyedSharedBot: (...args: unknown[]) =>
    mockService.fenceKeyedSharedBot(...args),
  getSharedBot: (...args: unknown[]) => mockService.getSharedBot(...args),
  updateSharedBot: (...args: unknown[]) => mockService.updateSharedBot(...args),
  deleteSharedBot: (...args: unknown[]) => mockService.deleteSharedBot(...args),
  publishBotPublicShare: (...args: unknown[]) =>
    mockService.publishBotPublicShare(...args),
  revokeBotPublicShare: (...args: unknown[]) =>
    mockService.revokeBotPublicShare(...args),
}));

import * as botsRoute from '@/app/api/v1/bots/route';
import * as botRoute from '@/app/api/v1/bots/[botId]/route';
import * as keyedRoute from '@/app/api/v1/bots/keyed/route';
import * as keyedFenceRoute from '@/app/api/v1/bots/keyed/[createKey]/route';
import * as publicShareRoute from '@/app/api/v1/bots/[botId]/public-share/route';
import * as reviewedBotRoute from '@/app/api/v1/bots/[botId]/reviewed/route';
import * as reviewedPublicShareRoute from '@/app/api/v1/bots/[botId]/public-share/reviewed/route';
import * as publicSnapshotRoute from '@/app/api/v1/[brandNamespace]/public-shares/bots/[externalId]/route';
import * as botAvatarsRoute from '@/app/api/v1/bots/avatars/route';
import { createHash } from 'crypto';
import sharp from 'sharp';
import { isOwnBotAvatarKey } from '@/lib/uploads/gcs-config';
import { prisma } from '@/lib/prisma';
import type * as BotService from '@/lib/bots/bot-service';
import {
  SHARED_BOT_DOCUMENT_VERSION,
  serializeSharedBotForHash,
  sharedBotIdForCreateKey,
  SHARED_BOT_CREATE_STOPPED_CODE,
  SHARED_BOT_READER_VERSION_HEADER,
  BOT_AVATAR_IMAGE_REFUSED,
  validateSharedBotDocument,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import { BotAgentGlyphSchema } from '@canopy/protocol/canopy-core';
import * as agentsRoute from '@/app/api/v1/[brandNamespace]/agents/route';
import * as agentRoute from '@/app/api/v1/[brandNamespace]/agents/[agentId]/route';
import * as publicAgentRoute from '@/app/api/v1/[brandNamespace]/public-shares/agents/[externalId]/route';
import {
  serializeSharedAgentForHash,
  type SharedAgentDocument,
} from '@canopy/protocol/agents';
import { SHARED_AGENT_READER_VERSION_HEADER } from '@canopy/protocol/canopy-core';
import * as botTemplatesRoute from '@/app/api/admin/bot-template-catalog/templates/route';
import * as botTemplateRoute from '@/app/api/admin/bot-template-catalog/templates/[key]/route';
import {
  BOT_TEMPLATES,
  type BotTemplate,
} from '@canopy/protocol/bots/bot-templates';
import { validateBotTemplateContent } from '@canopy/protocol/bots/bot-template-catalog';
import * as curatedBotTemplatesRoute from '@/app/api/v1/curated-bot-templates/route';
import * as accountBotTemplatesRoute from '@/app/api/account/bot-template-catalog/templates/route';
import {
  bundledBotTemplateContent,
  seedCuratedBotTemplates,
} from '@/lib/curated-bot-templates/seed-curated-bot-templates';

const BOT_ID = 'bot_01m989c9m0zc6vwdz24r4730bx';
const BASE = 'https://canopy.test/api/v1/bots';
const context = () => ({ params: Promise.resolve({ botId: BOT_ID }) });

function person(overrides: Record<string, unknown> = {}) {
  return {
    apiKeyId: 1,
    apiKeySource: 'USER',
    id: 7,
    externalId: 'user-7',
    isAnonymous: false,
    isServiceAccount: false,
    organizationIds: [],
    organizationTeamIds: [],
    ...overrides,
  };
}

const PRINCIPALS: Array<[string, Record<string, unknown>]> = [
  ['a service-account key', person({ isServiceAccount: true })],
  ['a desktop guest key', person({ apiKeySource: 'GUEST', isAnonymous: true })],
  [
    'a browser guest session',
    person({ apiKeySource: 'MANUAL', isAnonymous: true }),
  ],
];

interface Write {
  name: string;
  service: keyof typeof mockService;
  call: () => Promise<Response>;
  ok: number;
  /** Who the service is called for; the person by default. */
  caller?: (user: Record<string, unknown>) => unknown;
}

const body = () => JSON.stringify({ bot: {}, shareScope: 'private' });
const WRITES: Write[] = [
  {
    name: 'POST /bots',
    service: 'createSharedBot',
    call: () =>
      botsRoute.POST(new Request(BASE, { method: 'POST', body: body() })),
    ok: 201,
  },
  {
    name: 'POST /bots/keyed',
    service: 'createKeyedSharedBot',
    call: () =>
      keyedRoute.POST(
        new Request(`${BASE}/keyed`, { method: 'POST', body: body() }),
      ),
    ok: 201,
  },
  {
    name: 'DELETE /bots/keyed/:createKey',
    service: 'fenceKeyedSharedBot',
    call: () =>
      keyedFenceRoute.DELETE(
        new Request(`${BASE}/keyed/${BOT_ID}`, { method: 'DELETE' }),
        { params: Promise.resolve({ createKey: BOT_ID }) },
      ),
    ok: 204,
  },
  {
    name: 'PUT /bots/:id',
    service: 'updateSharedBot',
    call: () =>
      botRoute.PUT(
        new Request(`${BASE}/${BOT_ID}`, { method: 'PUT', body: body() }),
        context(),
      ),
    ok: 200,
  },
  {
    name: 'DELETE /bots/:id',
    service: 'deleteSharedBot',
    call: () =>
      botRoute.DELETE(
        new Request(`${BASE}/${BOT_ID}`, { method: 'DELETE' }),
        context(),
      ),
    ok: 204,
  },
  {
    name: 'POST /bots/:id/public-share',
    service: 'publishBotPublicShare',
    call: () =>
      publicShareRoute.POST(
        new Request(`${BASE}/${BOT_ID}/public-share`, { method: 'POST' }),
        context(),
      ),
    ok: 200,
  },
  {
    name: 'PUT /bots/:id/reviewed',
    service: 'updateSharedBot',
    call: () =>
      reviewedBotRoute.PUT(
        new Request(`${BASE}/${BOT_ID}/reviewed`, {
          method: 'PUT',
          body: body(),
        }),
        context(),
      ),
    ok: 200,
  },
  {
    name: 'POST /bots/:id/public-share/reviewed',
    service: 'publishBotPublicShare',
    call: () =>
      reviewedPublicShareRoute.POST(
        new Request(`${BASE}/${BOT_ID}/public-share/reviewed`, {
          method: 'POST',
          body: JSON.stringify({
            expectedContentHash: 'h1',
            expectedUpdatedAt: '2026-12-07T10:00:00.000Z',
            expectedPublicShareId: null,
          }),
        }),
        context(),
      ),
    ok: 200,
  },
  {
    name: 'DELETE /bots/:id/public-share',
    service: 'revokeBotPublicShare',
    call: () =>
      publicShareRoute.DELETE(
        new Request(`${BASE}/${BOT_ID}/public-share`, { method: 'DELETE' }),
        context(),
      ),
    ok: 204,
  },
  {
    name: 'POST /bots/avatars',
    service: 'storeBotAvatarImage',
    call: () =>
      botAvatarsRoute.POST(
        new Request(`${BASE}/avatars`, {
          method: 'POST',
          body: JSON.stringify({ mediaType: 'image/png', data: 'AAAA' }),
        }),
      ),
    ok: 200,
    caller: (user) => user.externalId,
  },
];

beforeEach(() => {
  for (const fn of Object.values(mockService)) fn.mockReset();
  mockService.listSharedBots.mockResolvedValue({ bots: [], nextCursor: null });
  mockService.createSharedBot.mockResolvedValue({ id: BOT_ID });
  mockService.createKeyedSharedBot.mockResolvedValue({
    bot: { id: BOT_ID },
    created: true,
  });
  mockService.fenceKeyedSharedBot.mockResolvedValue(undefined);
  mockService.updateSharedBot.mockResolvedValue({ id: BOT_ID });
  mockService.deleteSharedBot.mockResolvedValue(undefined);
  mockService.publishBotPublicShare.mockResolvedValue({ url: 'u' });
  mockService.revokeBotPublicShare.mockResolvedValue(undefined);
  mockService.storeBotAvatarImage.mockResolvedValue({
    ok: true,
    body: { url: 'https://storage.test/bots/a.png' },
  });
});

describe.each(PRINCIPALS)('%s', (_label, principal) => {
  it.each(WRITES.map((write) => [write.name, write] as const))(
    'is refused %s with 403 before the Bot service runs',
    async (_name, write) => {
      mockUser = principal;
      const response = await write.call();
      expect(response.status).toBe(403);
      const answer: unknown = await response.json();
      expect(answer).toEqual({ error: expect.any(String) });
      for (const fn of Object.values(mockService)) {
        expect(fn).not.toHaveBeenCalled();
      }
    },
  );

  it('still lists its Bots', async () => {
    mockUser = principal;
    const response = await botsRoute.GET(new Request(BASE));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      bots: [],
      nextCursor: null,
    });
    expect(mockService.listSharedBots).toHaveBeenCalledTimes(1);
  });
});

describe('a signed-in person', () => {
  it.each(WRITES.map((write) => [write.name, write] as const))(
    'writes through %s',
    async (_name, write) => {
      mockUser = person();
      const response = await write.call();
      expect(response.status).toBe(write.ok);
      expect(mockService[write.service]).toHaveBeenCalledTimes(1);
      expect(mockService[write.service].mock.calls[0]?.[0]).toBe(
        write.caller === undefined ? mockUser : write.caller(mockUser),
      );
    },
  );
});

describe('the reviewed version is compared under the row lock (CAN-9525)', () => {
  const service = jest.requireActual<typeof BotService>(
    '@/lib/bots/bot-service',
  );
  const SHARED_ID = '11111111-1111-4111-8111-111111111111';
  const T0 = '2026-12-07T09:00:00.000Z';
  const T1 = '2026-12-07T10:00:00.000Z';
  const document: SharedBotDocument = {
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: BOT_ID,
    name: 'Release helper',
    description: null,
    glyph: { kind: 'default' },
    instructions: 'Be helpful.',
    plugins: [],
    routines: [],
  };
  const HASH = createHash('sha256')
    .update(serializeSharedBotForHash(document))
    .digest('hex');
  const locked = () => ({
    id: 1,
    externalId: SHARED_ID,
    name: document.name,
    description: null,
    contentHash: HASH,
    createdAt: new Date(T0),
    updatedAt: new Date(T1),
    createdByUserId: 7,
    ownerType: 'USER',
    ownerUserId: 7,
    ownerOrganizationTeamId: null,
    ownerOrganizationId: null,
    sharedByUserId: null,
    createdByUser: { externalId: 'user-7', name: null, email: null },
    ownerUser: { externalId: 'user-7', name: null },
    ownerOrganizationTeam: null,
    ownerOrganization: null,
    publicShare: null,
    rawBot: document,
  });
  // Implementations are set in beforeEach: the web Jest config resets mocks.
  const tx = {
    $executeRaw: jest.fn(),
    customBot: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
    },
    customBotPublicShare: {
      upsert: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    user: { findUnique: jest.fn() },
  };
  const at = () => ({ params: Promise.resolve({ botId: SHARED_ID }) });
  // The desktop's routes (rule R4).
  const publish = (body: object) =>
    reviewedPublicShareRoute.POST(
      new Request(`${BASE}/${SHARED_ID}/public-share/reviewed`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      at(),
    );
  const update = (body: object) =>
    reviewedBotRoute.PUT(
      new Request(`${BASE}/${SHARED_ID}/reviewed`, {
        method: 'PUT',
        body: JSON.stringify({ bot: document, ...body }),
      }),
      at(),
    );

  beforeEach(() => {
    tx.$executeRaw.mockResolvedValue(1);
    tx.customBot.findUnique.mockResolvedValue(locked());
    tx.customBot.updateMany.mockResolvedValue({ count: 1 });
    tx.customBot.update.mockResolvedValue({});
    tx.customBotPublicShare.upsert.mockResolvedValue({
      externalId: '33333333-3333-4333-8333-333333333333',
      pinnedContentHash: HASH,
      createdAt: new Date(T1),
      updatedAt: new Date(T1),
    });
    tx.customBotPublicShare.updateMany.mockResolvedValue({ count: 0 });
    tx.customBotPublicShare.deleteMany.mockResolvedValue({ count: 0 });
    tx.user.findUnique.mockResolvedValue({
      id: 7,
      organizationUsers: [],
      organizationTeamUsers: [],
    });
    Object.assign(prisma, {
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    });
    mockUser = person();
    mockService.publishBotPublicShare.mockImplementation(
      service.publishBotPublicShare,
    );
    mockService.updateSharedBot.mockImplementation(service.updateSharedBot);
  });

  it('a public link for another revision or content is refused, and nothing is pinned', async () => {
    for (const stale of [
      { expectedContentHash: HASH, expectedUpdatedAt: T0 },
      { expectedContentHash: 'h-other', expectedUpdatedAt: T1 },
    ]) {
      const response = await publish({
        ...stale,
        expectedPublicShareId: null,
      });
      expect(response.status).toBe(409);
    }
    expect(tx.customBotPublicShare.upsert).not.toHaveBeenCalled();
    const current = await publish({
      expectedContentHash: HASH,
      expectedUpdatedAt: T1,
      expectedPublicShareId: null,
    });
    expect(current.status).toBe(200);
    expect(tx.customBotPublicShare.upsert).toHaveBeenCalledTimes(1);
  });

  it('the reviewed routes require the whole reviewed version, and write nothing without it; the original routes keep it optional', async () => {
    for (const partial of [
      {},
      { expectedContentHash: HASH },
      // The reviewed public link is part of the reviewed version.
      { expectedContentHash: HASH, expectedUpdatedAt: T1 },
    ]) {
      expect((await publish(partial)).status).toBe(400);
      expect((await update(partial)).status).toBe(400);
    }
    expect(
      (
        await reviewedPublicShareRoute.POST(
          new Request(`${BASE}/${SHARED_ID}/public-share/reviewed`, {
            method: 'POST',
          }),
          at(),
        )
      ).status,
    ).toBe(400);
    expect(tx.customBotPublicShare.upsert).not.toHaveBeenCalled();
    expect(tx.customBot.updateMany).not.toHaveBeenCalled();
    // Another caller of the original routes, without a reviewed version.
    const original = await publicShareRoute.POST(
      new Request(`${BASE}/${SHARED_ID}/public-share`, { method: 'POST' }),
      at(),
    );
    expect(original.status).toBe(200);
    const originalUpdate = await botRoute.PUT(
      new Request(`${BASE}/${SHARED_ID}`, {
        method: 'PUT',
        body: JSON.stringify({ bot: document }),
      }),
      at(),
    );
    expect(originalUpdate.status).toBe(200);
  });

  it('an update over a revision moved elsewhere (an audience change, same content) is refused, and nothing is written', async () => {
    const stale = await update({
      expectedContentHash: HASH,
      expectedUpdatedAt: T0,
      expectedPublicShareId: null,
      shareScope: 'private',
    });
    expect(stale.status).toBe(409);
    expect(tx.customBot.updateMany).not.toHaveBeenCalled();
    expect(tx.customBotPublicShare.deleteMany).not.toHaveBeenCalled();
    const invalid = await update({ expectedUpdatedAt: 'yesterday' });
    expect(invalid.status).toBe(400);
    const current = await update({
      expectedContentHash: HASH,
      expectedUpdatedAt: T1,
      expectedPublicShareId: null,
    });
    expect(current.status).toBe(200);
  });

  describe('every change to what a share means is a new revision', () => {
    const LINK = {
      externalId: '33333333-3333-4333-8333-333333333333',
      pinnedContentHash: HASH,
      createdAt: new Date(T1),
      updatedAt: new Date(T1),
    };
    // The stored row: its revision and its public link, as the mocked
    // Prisma calls change them.
    let stored: { updatedAt: Date; publicShare: typeof LINK | null };
    const revoke = () =>
      publicShareRoute.DELETE(
        new Request(`${BASE}/${SHARED_ID}/public-share`, { method: 'DELETE' }),
        at(),
      );

    beforeEach(() => {
      stored = { updatedAt: new Date(T1), publicShare: LINK };
      tx.customBot.findUnique.mockImplementation(() =>
        Promise.resolve({ ...locked(), ...stored }),
      );
      tx.customBot.update.mockImplementation(
        (args: { data: { updatedAt: Date } }) => {
          stored = { ...stored, updatedAt: args.data.updatedAt };
          return Promise.resolve({});
        },
      );
      // Prisma's `@updatedAt` is the clock when no revision is given.
      tx.customBot.updateMany.mockImplementation(
        (args: { data: { updatedAt?: Date } }) => {
          stored = {
            ...stored,
            updatedAt: args.data.updatedAt ?? new Date(Date.now()),
          };
          return Promise.resolve({ count: 1 });
        },
      );
      tx.customBotPublicShare.upsert.mockImplementation(() => {
        stored = { ...stored, publicShare: LINK };
        return Promise.resolve(LINK);
      });
      tx.customBotPublicShare.deleteMany.mockImplementation(() => {
        const count = stored.publicShare === null ? 0 : 1;
        stored = { ...stored, publicShare: null };
        return Promise.resolve({ count });
      });
      mockService.revokeBotPublicShare.mockImplementation(
        service.revokeBotPublicShare,
      );
    });

    it('a stale publish after the link was revoked is refused, and no link comes back', async () => {
      expect((await revoke()).status).toBe(204);
      expect(stored.publicShare).toBeNull();
      expect(stored.updatedAt.getTime()).toBeGreaterThan(
        new Date(T1).getTime(),
      );
      // A publish or link retry from before the revocation (another window
      // or device) carries the earlier hash, revision and link.
      const stale = await publish({
        expectedContentHash: HASH,
        expectedUpdatedAt: T1,
        expectedPublicShareId: LINK.externalId,
      });
      expect(stale.status).toBe(409);
      expect(tx.customBotPublicShare.upsert).not.toHaveBeenCalled();
      expect(stored.publicShare).toBeNull();
    });

    it('a revoke by a server before rule R1 (the revision stays) can’t be undone by a review read before it: publish and update are refused, and no link is created', async () => {
      // A pre-PR build's revoke: the link row is deleted, and the Bot row's
      // content hash and revision are left as they were.
      stored = { ...stored, publicShare: null };
      const reviewedBefore = {
        expectedContentHash: HASH,
        expectedUpdatedAt: T1,
        expectedPublicShareId: LINK.externalId,
      };
      const published = await publish(reviewedBefore);
      expect(published.status).toBe(409);
      const updated = await update(reviewedBefore);
      expect(updated.status).toBe(409);
      expect(tx.customBotPublicShare.upsert).not.toHaveBeenCalled();
      expect(tx.customBot.updateMany).not.toHaveBeenCalled();
      expect(tx.customBot.update).not.toHaveBeenCalled();
      expect(stored).toEqual({ updatedAt: new Date(T1), publicShare: null });
      // A review that saw the link gone publishes it again on purpose.
      const reviewedAfter = await publish({
        ...reviewedBefore,
        expectedPublicShareId: null,
      });
      expect(reviewedAfter.status).toBe(200);
      expect(tx.customBotPublicShare.upsert).toHaveBeenCalledTimes(1);
    });

    it('an audience change that revokes the link returns the new revision, and the next update from it succeeds', async () => {
      const moved = await update({
        expectedContentHash: HASH,
        expectedUpdatedAt: T1,
        expectedPublicShareId: LINK.externalId,
        shareScope: 'private',
        revokePublicShare: {
          externalId: LINK.externalId,
          updatedAt: T1,
        },
      });
      expect(moved.status).toBe(200);
      const revision = stored.updatedAt.toISOString();
      expect(revision).not.toBe(T1);
      const answer: unknown = await moved.json();
      expect(answer).toEqual(expect.objectContaining({ updatedAt: revision }));
      expect(stored.publicShare).toBeNull();
      // A stale publish from before the change is refused …
      const stale = await publish({
        expectedContentHash: HASH,
        expectedUpdatedAt: T1,
        expectedPublicShareId: LINK.externalId,
      });
      expect(stale.status).toBe(409);
      expect(tx.customBotPublicShare.upsert).not.toHaveBeenCalled();
      // … and the owner's next update from the returned revision succeeds.
      const next = await update({
        expectedContentHash: HASH,
        expectedUpdatedAt: revision,
        expectedPublicShareId: null,
      });
      expect(next.status).toBe(200);
    });

    it('an audience change and a public link move the revision even within one millisecond, so a request from before either is refused', async () => {
      // The clock reads the locked revision's own millisecond (the web
      // Jest config restores the spy after the test).
      jest.spyOn(Date, 'now').mockReturnValue(new Date(T1).getTime());
      stored = { updatedAt: new Date(T1), publicShare: null };
      // A public link is a new revision, and its answer says which.
      const linked = await publish({
        expectedContentHash: HASH,
        expectedUpdatedAt: T1,
        expectedPublicShareId: null,
      });
      expect(linked.status).toBe(200);
      const afterLink = stored.updatedAt.toISOString();
      expect(stored.updatedAt.getTime()).toBeGreaterThan(
        new Date(T1).getTime(),
      );
      expect(await linked.json()).toEqual(
        expect.objectContaining({ botUpdatedAt: afterLink }),
      );
      // An audience change reviewed before the link can't revoke it.
      const stale = await update({
        expectedContentHash: HASH,
        expectedUpdatedAt: T1,
        expectedPublicShareId: null,
        shareScope: 'private',
        revokePublicShare: { externalId: LINK.externalId, updatedAt: T1 },
      });
      expect(stale.status).toBe(409);
      expect(stored.publicShare).toEqual(LINK);
      // An audience-only write (same content) in the same millisecond is
      // a new revision too ...
      const moved = await update({
        expectedContentHash: HASH,
        expectedUpdatedAt: afterLink,
        expectedPublicShareId: LINK.externalId,
        shareScope: 'private',
      });
      expect(moved.status).toBe(200);
      expect(stored.updatedAt.getTime()).toBeGreaterThan(
        new Date(afterLink).getTime(),
      );
      // ... so a request reviewed before it is refused.
      const late = await update({
        expectedContentHash: HASH,
        expectedUpdatedAt: afterLink,
        expectedPublicShareId: LINK.externalId,
      });
      expect(late.status).toBe(409);
    });

    describe('a retry of an update that already saved is not a conflict (CAN-9583)', () => {
      const edited = { ...document, instructions: 'Be brief.' };
      const others = { ...document, instructions: 'Be thorough.' };
      const hashOf = (bot: SharedBotDocument) =>
        createHash('sha256')
          .update(serializeSharedBotForHash(bot))
          .digest('hex');
      const reviewed = {
        expectedContentHash: HASH,
        expectedUpdatedAt: T1,
        expectedPublicShareId: LINK.externalId,
      };
      const original = (body: object) =>
        botRoute.PUT(
          new Request(`${BASE}/${SHARED_ID}`, {
            method: 'PUT',
            body: JSON.stringify(body),
          }),
          at(),
        );
      // The whole stored row, so each retry runs against what the first
      // try really left.
      let row: Omit<ReturnType<typeof locked>, 'publicShare'> & typeof stored;
      const writes = () =>
        tx.customBot.updateMany.mock.calls.length +
        tx.customBot.update.mock.calls.length +
        tx.customBotPublicShare.updateMany.mock.calls.length +
        tx.customBotPublicShare.upsert.mock.calls.length;

      beforeEach(() => {
        row = { ...locked(), publicShare: LINK };
        tx.customBot.findUnique.mockImplementation(() => Promise.resolve(row));
        tx.customBot.update.mockImplementation(
          (args: { data: Partial<typeof row> }) => {
            row = { ...row, ...args.data };
            return Promise.resolve({});
          },
        );
        tx.customBot.updateMany.mockImplementation(
          (args: { data: Partial<typeof row> }) => {
            row = { ...row, ...args.data };
            return Promise.resolve({ count: 1 });
          },
        );
        // A content update pins the new version to the link.
        tx.customBotPublicShare.updateMany.mockImplementation(
          (args: { data: { pinnedContentHash: string } }) => {
            const link = row.publicShare;
            if (link === null) return Promise.resolve({ count: 0 });
            const { pinnedContentHash } = args.data;
            row = { ...row, publicShare: { ...link, pinnedContentHash } };
            return Promise.resolve({ count: 1 });
          },
        );
        tx.customBotPublicShare.deleteMany.mockImplementation(() => {
          const count = row.publicShare === null ? 0 : 1;
          row = { ...row, publicShare: null };
          return Promise.resolve({ count });
        });
      });

      it('on either route it returns the stored Bot at its stored revision, and writes nothing', async () => {
        expect((await update({ bot: edited, ...reviewed })).status).toBe(200);
        expect(row.contentHash).toBe(hashOf(edited));
        const saved = row;
        const before = writes();
        for (const replay of [
          () => update({ bot: edited, ...reviewed }),
          () => original({ bot: edited, expectedContentHash: HASH }),
          () => original({ bot: edited, expectedUpdatedAt: T1 }),
        ]) {
          const response = await replay();
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual(
            expect.objectContaining({
              bot: edited,
              contentHash: hashOf(edited),
              updatedAt: saved.updatedAt.toISOString(),
              publicShare: expect.objectContaining({ upToDate: true }),
            }),
          );
        }
        expect(row).toBe(saved);
        expect(writes()).toBe(before);
      });

      it('after an audience write and a revoke it shows the Bot as it is now, and no link comes back', async () => {
        expect((await update({ bot: edited, ...reviewed })).status).toBe(200);
        expect(
          (await original({ bot: edited, shareScope: 'private' })).status,
        ).toBe(200);
        expect((await revoke()).status).toBe(204);
        const saved = row;
        const before = writes();
        const response = await update({ bot: edited, ...reviewed });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(
          expect.objectContaining({
            publicShare: null,
            updatedAt: saved.updatedAt.toISOString(),
          }),
        );
        expect(row).toBe(saved);
        expect(writes()).toBe(before);
      });

      it('other content saved in between is still a conflict, also after an audience write and a revoke', async () => {
        expect((await update({ bot: edited, ...reviewed })).status).toBe(200);
        expect((await original({ bot: others })).status).toBe(200);
        expect((await update({ bot: edited, ...reviewed })).status).toBe(409);
        expect(
          (await original({ bot: others, shareScope: 'private' })).status,
        ).toBe(200);
        expect((await update({ bot: edited, ...reviewed })).status).toBe(409);
        expect((await revoke()).status).toBe(204);
        expect((await update({ bot: edited, ...reviewed })).status).toBe(409);
        expect(row.contentHash).toBe(hashOf(others));
      });

      it('a retry that names an audience or revokes a link keeps the version check', async () => {
        expect((await update({ bot: edited, ...reviewed })).status).toBe(200);
        const saved = row;
        for (const more of [
          { shareScope: 'private' },
          {
            revokePublicShare: { externalId: LINK.externalId, updatedAt: T1 },
          },
        ]) {
          const response = await update({ bot: edited, ...reviewed, ...more });
          expect(response.status).toBe(409);
        }
        expect(row).toBe(saved);
      });

      it('a caller who can no longer edit the Bot is refused before it', async () => {
        expect((await update({ bot: edited, ...reviewed })).status).toBe(200);
        mockUser = person({ id: 8, externalId: 'user-8' });
        tx.user.findUnique.mockResolvedValue({
          id: 8,
          organizationUsers: [],
          organizationTeamUsers: [],
        });
        expect((await update({ bot: edited, ...reviewed })).status).toBe(404);
      });
    });
  });

  describe('rule Q′: a create key is claimed once, forever', () => {
    const KEY = '44444444-4444-4444-8444-444444444444';
    const sha1 = (data: Uint8Array): Uint8Array =>
      createHash('sha1').update(data).digest();
    const rows = new Map<
      string,
      Readonly<Record<string, unknown>> & { readonly id: number }
    >();
    /** `custom_bot_create_keys`: `<user id>:<create key>`. */
    const claims = new Set<string>();
    const keyed = (createKey: string, over: object = {}) =>
      keyedRoute.POST(
        new Request(`${BASE}/keyed`, {
          method: 'POST',
          body: JSON.stringify({
            bot: document,
            shareScope: 'private',
            createKey,
            ...over,
          }),
        }),
      );
    const fence = (createKey: string) =>
      keyedFenceRoute.DELETE(
        new Request(`${BASE}/keyed/${createKey}`, { method: 'DELETE' }),
        { params: Promise.resolve({ createKey }) },
      );
    const idOf = async (response: Response): Promise<unknown> => {
      const answer: unknown = await response.json();
      return typeof answer === 'object' && answer !== null && 'id' in answer
        ? answer.id
        : undefined;
    };

    beforeEach(() => {
      rows.clear();
      claims.clear();
      // One transaction at a time, as a claim waits on the unique index
      // for the transaction holding it; a transaction that throws rolls
      // back its claims and rows.
      let queue: Promise<unknown> = Promise.resolve();
      Object.assign(prisma, {
        $transaction: (run: (client: typeof tx) => Promise<unknown>) => {
          const next = queue.then(async () => {
            const claimsBefore = new Set(claims);
            const rowsBefore = new Map(rows);
            try {
              return await run(tx);
            } catch (error) {
              claims.clear();
              for (const claim of claimsBefore) claims.add(claim);
              rows.clear();
              for (const [id, made] of rowsBefore) rows.set(id, made);
              throw error;
            }
          });
          queue = next.catch(() => undefined);
          return next;
        },
      });
      tx.$executeRaw.mockImplementation(
        (sql: TemplateStringsArray, ...values: unknown[]) => {
          if (!sql.join('?').includes('INSERT INTO custom_bot_create_keys'))
            return Promise.resolve(1);
          const claim = `${String(values[0])}:${String(values[1])}`;
          if (claims.has(claim)) return Promise.resolve(0);
          claims.add(claim);
          return Promise.resolve(1);
        },
      );
      tx.customBot.findUnique.mockImplementation(
        ({ where }: { where: { externalId: string } }) =>
          Promise.resolve(rows.get(where.externalId) ?? null),
      );
      tx.customBot.create.mockImplementation(
        ({
          data,
        }: {
          data: { externalId: string; createdByUserId: number };
        }) => {
          if (rows.has(data.externalId))
            return Promise.reject(
              Object.assign(new Error('Unique constraint failed'), {
                code: 'P2002',
              }),
            );
          const owner = `user-${data.createdByUserId}`;
          const made = {
            ...locked(),
            externalId: data.externalId,
            createdByUserId: data.createdByUserId,
            ownerUserId: data.createdByUserId,
            createdByUser: { externalId: owner, name: null, email: null },
            ownerUser: { externalId: owner, name: null },
          };
          rows.set(data.externalId, made);
          return Promise.resolve(made);
        },
      );
      tx.customBot.delete.mockImplementation(
        ({ where }: { where: { id: number } }) => {
          for (const [id, made] of rows)
            if (made.id === where.id) rows.delete(id);
          return Promise.resolve({});
        },
      );
      mockService.createKeyedSharedBot.mockImplementation(
        service.createKeyedSharedBot,
      );
      mockService.fenceKeyedSharedBot.mockImplementation(
        service.fenceKeyedSharedBot,
      );
    });

    it('a repeat with the same key returns the same shared Bot and creates nothing', async () => {
      const first = await keyed(KEY);
      expect(first.status).toBe(201);
      const id = await idOf(first);
      expect(id).toBe(sharedBotIdForCreateKey('user-7', KEY, sha1));
      // A claimed key answers before the body is checked, so even a repeat
      // whose body no longer passes finds the Bot the first one made.
      const again = await keyed(KEY, { bot: {} });
      expect(again.status).toBe(200);
      expect(await idOf(again)).toBe(id);
      expect(tx.customBot.create).toHaveBeenCalledTimes(1);
      expect([...rows.keys()]).toEqual([id]);
    });

    it('a keyed replay is authorized with the memberships read after the claim: a Team membership revoked mid-flight gets no shared Bot back', async () => {
      const id = sharedBotIdForCreateKey('user-7', KEY, sha1);
      // The key was claimed, and its Team share made, earlier.
      claims.add(`7:${KEY}`);
      const teamShare = {
        ...locked(),
        externalId: id,
        ownerType: 'TEAM',
        ownerUserId: null,
        ownerOrganizationTeamId: 5,
        ownerOrganizationTeam: {
          externalId: 'team-5',
          name: 'Team',
          organizationId: 3,
          organization: { externalId: 'org-3', name: 'Org' },
        },
      };
      rows.set(id, teamShare);
      // Authenticated while still a member of the Team...
      mockUser = person({ organizationIds: [3], organizationTeamIds: [5] });
      // ...and removed from it before the replay's claim resolved.
      tx.user.findUnique.mockResolvedValue({
        id: 7,
        organizationUsers: [],
        organizationTeamUsers: [],
      });
      const revoked = await keyed(KEY);
      expect(revoked.status).toBe(404);
      expect(await idOf(revoked)).toBeUndefined();
      // Still a member at the claim: the replay returns the share.
      tx.user.findUnique.mockResolvedValue({
        id: 7,
        organizationUsers: [
          { organizationId: 3, organization: { externalId: 'org-3' } },
        ],
        organizationTeamUsers: [
          {
            organizationTeamId: 5,
            organizationTeam: { organizationId: 3, externalId: 'team-5' },
          },
        ],
      });
      const member = await keyed(KEY);
      expect(member.status).toBe(200);
      expect(await idOf(member)).toBe(id);
      expect(tx.customBot.create).not.toHaveBeenCalled();
    });

    it('another account’s same key names another shared Bot, so the two never collide', async () => {
      const mine = await keyed(KEY);
      mockUser = person({ id: 8, externalId: 'user-8' });
      const theirs = await keyed(KEY);
      expect([mine.status, theirs.status]).toEqual([201, 201]);
      const theirId = await idOf(theirs);
      expect(theirId).toBe(sharedBotIdForCreateKey('user-8', KEY, sha1));
      expect(theirId).not.toBe(await idOf(mine));
      expect(rows.size).toBe(2);
      expect([...claims].sort()).toEqual([`7:${KEY}`, `8:${KEY}`]);
    });

    it('two creates racing on one key: one claims it and inserts, the other returns its row', async () => {
      const [a, b] = await Promise.all([keyed(KEY), keyed(KEY)]);
      expect([a?.status, b?.status].sort()).toEqual([200, 201]);
      expect(tx.customBot.create).toHaveBeenCalledTimes(1);
      expect(rows.size).toBe(1);
    });

    it('a create held back past the fence (Stop) answers "stopped" and inserts nothing', async () => {
      expect((await fence(KEY)).status).toBe(204);
      const late = await keyed(KEY);
      expect(late.status).toBe(409);
      expect(await late.json()).toEqual({
        error: 'This share was stopped.',
        code: SHARED_BOT_CREATE_STOPPED_CODE,
      });
      expect(tx.customBot.create).not.toHaveBeenCalled();
      expect(rows.size).toBe(0);
    });

    it('the fence deletes the share a key made; the same key never creates again, and the fence is idempotent', async () => {
      expect((await keyed(KEY)).status).toBe(201);
      expect(rows.size).toBe(1);
      expect((await fence(KEY)).status).toBe(204);
      expect(rows.size).toBe(0);
      expect((await keyed(KEY)).status).toBe(409);
      expect((await fence(KEY)).status).toBe(204);
      expect(tx.customBot.create).toHaveBeenCalledTimes(1);
      expect(rows.size).toBe(0);
    });

    it('a fence refused for a share the caller can no longer read keeps the share and still claims the key', async () => {
      const first = await keyed(KEY);
      const id = String(await idOf(first));
      const made = rows.get(id);
      if (made === undefined) throw new Error('expected the keyed share');
      // Moved to another person meanwhile: this account can't read it.
      rows.set(id, {
        ...made,
        ownerUserId: 99,
        ownerUser: { externalId: 'user-99', name: null },
      });
      claims.clear();
      expect((await fence(KEY)).status).toBe(404);
      expect(rows.has(id)).toBe(true);
      expect([...claims]).toEqual([`7:${KEY}`]);
    });

    it('a refused body rolls its claim back, so no share exists under the key and a valid create can still make it', async () => {
      const refused = await keyed(KEY, { bot: {} });
      expect(refused.status).toBe(400);
      expect(claims.size).toBe(0);
      expect(rows.size).toBe(0);
      expect((await keyed(KEY)).status).toBe(201);
      expect(rows.size).toBe(1);
    });

    it('a create key that isn’t a UUID is refused, and nothing is written', async () => {
      expect((await keyed('not-a-key')).status).toBe(400);
      expect((await fence('not-a-key')).status).toBe(400);
      expect(tx.customBot.create).not.toHaveBeenCalled();
      expect(claims.size).toBe(0);
    });
  });
});

/**
 * CAN-9947: a shared Bot's image avatar reaches only a reader that says it
 * reads images. Every client before it parses strictly, so it gets the
 * stored document with the default mark, and the hash of exactly that
 * document, which it recomputes and compares before it installs.
 */
describe('a shared Bot with an image avatar is served by reader version (CAN-9947)', () => {
  const service = jest.requireActual<typeof BotService>(
    '@/lib/bots/bot-service',
  );
  const SHARED_ID = '22222222-2222-4222-8222-222222222222';
  const T0 = '2026-12-07T09:00:00.000Z';
  // A PNG signature and a 64x64 IHDR chunk: what the image check reads.
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(64, 16);
  png.writeUInt32BE(64, 20);
  const stored: SharedBotDocument = {
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: BOT_ID,
    name: 'Crab',
    description: null,
    glyph: {
      kind: 'image',
      mediaType: 'image/png',
      data: png.toString('base64'),
    },
    instructions: 'Help.',
    plugins: [],
    routines: [],
  };
  const hashOf = (document: SharedBotDocument): string =>
    createHash('sha256')
      .update(serializeSharedBotForHash(document))
      .digest('hex');
  const STORED_HASH = hashOf(stored);
  const row = () => ({
    id: 1,
    externalId: SHARED_ID,
    name: stored.name,
    description: null,
    contentHash: STORED_HASH,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    createdByUserId: 7,
    ownerType: 'USER',
    ownerUserId: 7,
    ownerOrganizationTeamId: null,
    ownerOrganizationId: null,
    sharedByUserId: null,
    createdByUser: { externalId: 'user-7', name: null, email: null },
    ownerUser: { externalId: 'user-7', name: null },
    ownerOrganizationTeam: null,
    ownerOrganization: null,
    publicShare: null,
    rawBot: stored,
  });
  const headersFor = (reader: string | null): HeadersInit =>
    reader === null ? {} : { [SHARED_BOT_READER_VERSION_HEADER]: reader };
  /** What a client before CAN-9947 accepts: the glyph kinds it knows. */
  const oldClientReads = (document: unknown): boolean => {
    const checked = validateSharedBotDocument(document);
    return (
      checked.ok &&
      BotAgentGlyphSchema.safeParse(checked.document.glyph).success
    );
  };

  beforeEach(() => {
    mockUser = person();
    mockService.getSharedBot.mockImplementation(service.getSharedBot);
    Object.assign(prisma, {
      customBot: { findUnique: () => Promise.resolve(row()) },
      customBotPublicShare: {
        findFirst: () =>
          Promise.resolve({
            bot: { externalId: SHARED_ID },
            pinnedBot: stored,
            pinnedContentHash: STORED_HASH,
            updatedAt: new Date(T0),
            publishedByUser: null,
          }),
      },
    });
  });

  async function read(
    route: 'detail' | 'public',
    reader: string | null,
  ): Promise<{ bot: SharedBotDocument; contentHash: string }> {
    const response =
      route === 'detail'
        ? await botRoute.GET(
            new Request(`${BASE}/${SHARED_ID}`, {
              headers: headersFor(reader),
            }),
            { params: Promise.resolve({ botId: SHARED_ID }) },
          )
        : await publicSnapshotRoute.GET(
            new Request(
              `https://canopy.test/api/v1/canopy/public-shares/bots/${SHARED_ID}`,
              { headers: headersFor(reader) },
            ),
            {
              params: Promise.resolve({
                brandNamespace: 'canopy',
                externalId: SHARED_ID,
              }),
            },
          );
    expect(response.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- the route's JSON reply, checked by the assertions below.
    return response.json();
  }

  it.each(['detail', 'public'] as const)(
    'the %s read serves the image to a version 2 reader, with the stored hash',
    async (route) => {
      const served = await read(route, '2');
      expect(served.bot).toEqual(stored);
      expect(served.contentHash).toBe(STORED_HASH);
    },
  );

  it.each(['detail', 'public'] as const)(
    'the %s read serves an older reader the default mark, with the hash of what it serves, which that reader accepts',
    async (route) => {
      for (const reader of [null, '1', 'two', '2.0']) {
        const served = await read(route, reader);
        expect(served.bot).toEqual({ ...stored, glyph: { kind: 'default' } });
        expect(served.contentHash).toBe(hashOf(served.bot));
        expect(served.contentHash).not.toBe(STORED_HASH);
        expect(oldClientReads(served.bot)).toBe(true);
      }
      // The stored document itself is one an older reader refuses.
      expect(oldClientReads(stored)).toBe(false);
    },
  );

  it('a write reviewed at the hash a reader was served passes the version check; any other hash is still refused', async () => {
    const tx = {
      $executeRaw: () => Promise.resolve(1),
      customBot: {
        findUnique: () => Promise.resolve(row()),
        updateMany: () => Promise.resolve({ count: 1 }),
        update: () => Promise.resolve({}),
      },
      customBotPublicShare: {
        upsert: () =>
          Promise.resolve({
            externalId: '33333333-3333-4333-8333-333333333333',
            pinnedContentHash: STORED_HASH,
            createdAt: new Date(T0),
            updatedAt: new Date(T0),
          }),
      },
      user: {
        findUnique: () =>
          Promise.resolve({
            id: 7,
            organizationUsers: [],
            organizationTeamUsers: [],
          }),
      },
    };
    Object.assign(prisma, {
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    });
    mockService.publishBotPublicShare.mockImplementation(
      service.publishBotPublicShare,
    );
    mockService.updateSharedBot.mockImplementation(service.updateSharedBot);
    const publish = (expectedContentHash: string) =>
      reviewedPublicShareRoute.POST(
        new Request(`${BASE}/${SHARED_ID}/public-share/reviewed`, {
          method: 'POST',
          body: JSON.stringify({
            expectedContentHash,
            expectedUpdatedAt: T0,
            expectedPublicShareId: null,
          }),
        }),
        { params: Promise.resolve({ botId: SHARED_ID }) },
      );
    const servedToOlder = (await read('detail', null)).contentHash;
    expect((await publish(servedToOlder)).status).toBe(200);
    expect((await publish(STORED_HASH)).status).toBe(200);
    expect((await publish(hashOf({ ...stored, name: 'Other' }))).status).toBe(
      409,
    );
    // Without the revision, the served hash is also an older version's (the
    // same Bot with the default mark), so only the stored hash passes.
    const unpinned = (expectedContentHash: string) =>
      botRoute.PUT(
        new Request(`${BASE}/${SHARED_ID}`, {
          method: 'PUT',
          body: JSON.stringify({ bot: stored, expectedContentHash }),
        }),
        { params: Promise.resolve({ botId: SHARED_ID }) },
      );
    expect((await unpinned(servedToOlder)).status).toBe(409);
    // With an earlier revision it is that older version: this update changed
    // the mark to the image and is already saved, so its retry succeeds
    // (CAN-9583). From the stored hash it changed nothing, and is refused.
    const retried = (expectedContentHash: string) =>
      reviewedBotRoute.PUT(
        new Request(`${BASE}/${SHARED_ID}/reviewed`, {
          method: 'PUT',
          body: JSON.stringify({
            bot: stored,
            expectedContentHash,
            expectedUpdatedAt: '2026-12-01T00:00:00.000Z',
            expectedPublicShareId: null,
          }),
        }),
        { params: Promise.resolve({ botId: SHARED_ID }) },
      );
    expect((await retried(servedToOlder)).status).toBe(200);
    expect((await retried(STORED_HASH)).status).toBe(409);
  });
});

describe("a Bot picture is stored as a PNG with the person's profile pictures", () => {
  const { storeBotAvatarImage } = jest.requireActual<
    typeof import('@/lib/bots/bot-avatar-image')
  >('@/lib/bots/bot-avatar-image');
  const OWNER = '0f8e3a52-7c1d-4b6e-9a2f-5d4c3b2a1908';
  const PNG_SIGNATURE = '89504e470d0a1a0a';
  const webpGlyph = async (side: number) => ({
    mediaType: 'image/webp',
    data: (
      await sharp({
        create: {
          width: side,
          height: side,
          channels: 4,
          background: '#3366ff',
        },
      })
        .webp()
        .toBuffer()
    ).toString('base64'),
  });

  beforeEach(() => {
    mockStores.private.clear();
    mockStores.public.clear();
    mockModeration.safe = true;
    mockModeration.keys = [];
  });

  it("converts a WebP avatar to a PNG under the person's Bot pictures, and finds it again", async () => {
    const body = JSON.stringify(await webpGlyph(256));
    const first = await storeBotAvatarImage(OWNER, body);
    if (!first.ok) throw new Error(first.error);
    const key = first.body.url.replace('https://storage.test/', '');
    expect(isOwnBotAvatarKey(key, OWNER)).toBe(true);
    expect(isOwnBotAvatarKey(key, 'someone-else')).toBe(false);
    // The stored bytes are a PNG of at most 128 pixels a side, through the
    // safety check, and nothing is left in the private store.
    const stored = mockStores.public.get(key);
    if (stored === undefined) throw new Error('not stored');
    expect(stored.subarray(0, 8).toString('hex')).toBe(PNG_SIGNATURE);
    expect(await sharp(stored).metadata()).toMatchObject({
      format: 'png',
      width: 128,
      height: 128,
    });
    expect(mockModeration.keys).toEqual([key]);
    expect(mockStores.private.size).toBe(0);
    // The same picture again: its URL, with no second check.
    await expect(storeBotAvatarImage(OWNER, body)).resolves.toEqual(first);
    expect(mockModeration.keys).toEqual([key]);
  });

  it('refuses a picture the safety check refuses, and a body that is not a Bot image avatar', async () => {
    mockModeration.safe = false;
    await expect(
      storeBotAvatarImage(OWNER, JSON.stringify(await webpGlyph(64))),
    ).resolves.toMatchObject({
      ok: false,
      status: 422,
      code: BOT_AVATAR_IMAGE_REFUSED,
    });
    expect(mockStores.public.size).toBe(0);
    for (const body of [
      'not json',
      JSON.stringify({ mediaType: 'image/svg+xml', data: 'PHN2Zz4=' }),
      // Not square.
      JSON.stringify({
        mediaType: 'image/png',
        data: (
          await sharp({
            create: { width: 64, height: 32, channels: 3, background: '#000' },
          })
            .png()
            .toBuffer()
        ).toString('base64'),
      }),
      JSON.stringify({ ...(await webpGlyph(64)), extra: true }),
    ]) {
      await expect(storeBotAvatarImage(OWNER, body)).resolves.toMatchObject({
        ok: false,
        status: 400,
      });
    }
  });
});

/**
 * CAN-10044 slice 3: the web keeps the commit each plugin of a shared Agent
 * was reviewed at and serves it only to a reader that reads pins (the
 * slice-2 daemon). The hash leaves pins out, so every client keeps comparing
 * the hash of what it reviews; a pin-only change is still written.
 */
describe('a shared Agent keeps its plugin pins and serves them by reader version (CAN-10044)', () => {
  const AGENT_ID = '3c4d5e6f-7081-4a92-8b3c-4d5e6f708192';
  const T0 = '2026-12-12T09:00:00.000Z';
  const PIN = 'a'.repeat(40);
  const NEXT_PIN = 'b'.repeat(40);
  const plugin = {
    type: 'claude_plugin',
    marketplace: { type: 'github', repo: 'acme/plugins' },
    plugin_name: 'ops',
  } as const;
  const document = (pin?: string) => ({
    version: 1 as const,
    id: 'agent_model_ops',
    name: 'Ops',
    baseModel: 'sonnet',
    instructions: 'Deploy carefully.',
    plugins: [pin === undefined ? plugin : { ...plugin, revision: pin }],
  });
  /** The hash every client compared before pins existed. */
  const UNPINNED_HASH = createHash('sha256')
    .update(serializeSharedAgentForHash(document()))
    .digest('hex');
  const params = { params: Promise.resolve({ brandNamespace: 'canopy' }) };
  const detailParams = {
    params: Promise.resolve({ brandNamespace: 'canopy', agentId: AGENT_ID }),
  };
  let state: { rawAgent: unknown; contentHash: string } | null;
  let revisions: number;
  let link: {
    externalId: string;
    pinnedAgent: unknown;
    pinnedContentHash: string;
    createdAt: Date;
    updatedAt: Date;
  } | null;

  const row = () =>
    state === null
      ? null
      : {
          id: 1,
          externalId: AGENT_ID,
          name: 'Ops',
          modelId: 'agent_model_ops',
          baseModel: 'sonnet',
          rawAgent: state.rawAgent,
          contentHash: state.contentHash,
          ownerType: 'USER',
          ownerUserId: 7,
          ownerOrganizationTeamId: null,
          ownerOrganizationId: null,
          createdByUserId: 7,
          sharedByUserId: 7,
          createdAt: new Date(T0),
          updatedAt: new Date(T0),
          createdByUser: { externalId: 'user-7', name: 'Ada', email: null },
          ownerUser: { externalId: 'user-7', name: 'Ada' },
          ownerOrganizationTeam: null,
          ownerOrganization: null,
          publicShare: link,
          packageLink: null,
        };

  beforeEach(() => {
    mockUser = person();
    state = null;
    revisions = 0;
    link = null;
    Object.assign(prisma, {
      $transaction: (run: (client: unknown) => Promise<unknown>) => run(prisma),
      $executeRaw: () => Promise.resolve(1),
      user: {
        findUnique: () =>
          Promise.resolve({
            id: 7,
            organizationUsers: [],
            organizationTeamUsers: [],
          }),
      },
      customAgent: {
        findUnique: () => Promise.resolve(row()),
        create: ({
          data,
        }: {
          data: { rawAgent: unknown; contentHash: string };
        }) => {
          state = { rawAgent: data.rawAgent, contentHash: data.contentHash };
          return Promise.resolve({ id: 1, externalId: AGENT_ID });
        },
        updateMany: ({
          where,
          data,
        }: {
          where: { contentHash: string };
          data: { rawAgent?: unknown; contentHash?: string };
        }) => {
          if (state === null || where.contentHash !== state.contentHash)
            return Promise.resolve({ count: 0 });
          state = {
            rawAgent: data.rawAgent ?? state.rawAgent,
            contentHash: data.contentHash ?? state.contentHash,
          };
          return Promise.resolve({ count: 1 });
        },
      },
      customAgentRevision: {
        create: () => {
          revisions += 1;
          return Promise.resolve({});
        },
      },
    });
  });

  const create = (agent: unknown) =>
    agentsRoute.POST(
      new Request('https://canopy.test/api/v1/canopy/agents', {
        method: 'POST',
        body: JSON.stringify({ agent, shareScope: 'private' }),
      }),
      params,
    );
  const update = (agent: unknown, expectedContentHash: string) =>
    agentRoute.PUT(
      new Request(`https://canopy.test/api/v1/canopy/agents/${AGENT_ID}`, {
        method: 'PUT',
        body: JSON.stringify({ agent, expectedContentHash }),
      }),
      detailParams,
    );
  async function read(
    reader: string | null,
  ): Promise<{ agent: SharedAgentDocument; contentHash: string }> {
    const response = await agentRoute.GET(
      new Request(`https://canopy.test/api/v1/canopy/agents/${AGENT_ID}`, {
        headers:
          reader === null
            ? {}
            : { [SHARED_AGENT_READER_VERSION_HEADER]: reader },
      }),
      detailParams,
    );
    expect(response.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- the route's JSON reply, checked by the assertions below.
    return response.json();
  }

  it('stores the pin, with the hash of the Agent without it', async () => {
    expect((await create(document(PIN.toUpperCase()))).status).toBe(201);
    expect(state?.rawAgent).toEqual(document(PIN));
    expect(state?.contentHash).toBe(UNPINNED_HASH);
    expect(revisions).toBe(1);
  });

  it('an unpinned Agent is stored and hashed as before', async () => {
    expect((await create(document())).status).toBe(201);
    expect(JSON.stringify(state?.rawAgent)).toBe(
      serializeSharedAgentForHash(document()),
    );
    expect(state?.contentHash).toBe(UNPINNED_HASH);
  });

  it('refuses a change of pin reviewed against another version', async () => {
    await create(document(PIN));
    const response = await update(document(NEXT_PIN), 'f'.repeat(64));
    expect(response.status).toBe(409);
    expect(state?.rawAgent).toEqual(document(PIN));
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
  ])('refuses %s with a 400 and stores nothing', async (_name, ref) => {
    const response = await create({ ...document(), plugins: [ref] });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain('abc1234');
    expect(state).toBeNull();
  });

  it('serves the pin only to a reader of version 2, with one hash', async () => {
    await create(document(PIN));
    const pinned = await read('2');
    expect(pinned.agent).toEqual(document(PIN));
    expect(pinned.contentHash).toBe(UNPINNED_HASH);
    for (const reader of [null, '1', 'x', '02']) {
      const served = await read(reader);
      expect(served.agent).toEqual(document());
      expect(JSON.stringify(served.agent)).not.toContain('revision');
      expect(served.contentHash).toBe(UNPINNED_HASH);
    }
  });

  it('writes a change of pin alone, with no revision, and an older app drops it', async () => {
    await create(document(PIN));
    expect((await update(document(NEXT_PIN), UNPINNED_HASH)).status).toBe(200);
    expect(state?.rawAgent).toEqual(document(NEXT_PIN));
    expect(state?.contentHash).toBe(UNPINNED_HASH);
    // An app that doesn't read pins sends none: the Agent it saw is kept.
    expect((await update(document(), UNPINNED_HASH)).status).toBe(200);
    expect(state?.rawAgent).toEqual(document());
    expect(state?.contentHash).toBe(UNPINNED_HASH);
    expect(revisions).toBe(1);
  });

  it('a public link serves its pins only to a reader of version 2 (slice 4)', async () => {
    Object.assign(prisma, {
      customAgentPublicShare: {
        findFirst: () =>
          Promise.resolve({
            agent: { externalId: AGENT_ID },
            externalId: AGENT_ID,
            pinnedAgent: document(PIN),
            pinnedContentHash: UNPINNED_HASH,
            updatedAt: new Date(T0),
            packageLink: null,
            publishedByUser: null,
          }),
      },
    });
    const readLink = async (
      reader: string | null,
    ): Promise<{ agent: SharedAgentDocument; contentHash: string }> => {
      const response = await publicAgentRoute.GET(
        new Request(
          `https://canopy.test/api/v1/canopy/public-shares/agents/${AGENT_ID}`,
          {
            headers:
              reader === null
                ? {}
                : { [SHARED_AGENT_READER_VERSION_HEADER]: reader },
          },
        ),
        {
          params: Promise.resolve({
            brandNamespace: 'canopy',
            externalId: AGENT_ID,
          }),
        },
      );
      expect(response.status).toBe(200);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- the route's JSON reply, checked by the assertions below.
      return response.json();
    };
    const pinned = await readLink('2');
    expect(pinned.agent).toEqual(document(PIN));
    expect(pinned.contentHash).toBe(UNPINNED_HASH);
    // The share page and older apps send no header: unchanged bytes.
    for (const reader of [null, '1', 'x']) {
      const served = await readLink(reader);
      expect(served.agent).toEqual(document());
      expect(served.contentHash).toBe(UNPINNED_HASH);
    }
  });

  it('a public link reads as out of date when only its pins differ (slice 4)', async () => {
    await create(document(NEXT_PIN));
    const linkInfo = async (): Promise<unknown> => {
      const response = await agentRoute.GET(
        new Request(`https://canopy.test/api/v1/canopy/agents/${AGENT_ID}`),
        detailParams,
      );
      const body: unknown = await response.json();
      return typeof body === 'object' && body !== null && 'publicShare' in body
        ? body.publicShare
        : undefined;
    };
    const published = (pinnedAgent: unknown) => ({
      externalId: 'link-1',
      pinnedAgent,
      pinnedContentHash: UNPINNED_HASH,
      createdAt: new Date(T0),
      updatedAt: new Date(T0),
    });
    // Published at the older pin: same hash, other pin.
    link = published(document(PIN));
    expect(await linkInfo()).toMatchObject({ upToDate: false });
    // Republished: the link names the Agent's pins again.
    link = published(document(NEXT_PIN));
    expect(await linkInfo()).toMatchObject({ upToDate: true });
    // Neither side pinned (a link from before pins): unchanged.
    await update(document(), UNPINNED_HASH);
    link = published(document());
    expect(await linkInfo()).toMatchObject({ upToDate: true });
    // A stored ref this build can't read counts as no pin; nothing throws.
    link = published({ plugins: [{ type: 'unknown' }] });
    expect(await linkInfo()).toMatchObject({ upToDate: true });
  });
});

describe('curated Bot templates are admin-only and revision-locked (CAN-10551)', () => {
  const MARKER = 'zq7marker';
  const URL_BASE =
    'https://canopy.test/api/admin/bot-template-catalog/templates';
  interface Row {
    id: number;
    key: string;
    content: unknown;
    contentHash: string;
    contentVersion: number;
    popular: boolean;
    sortOrder: number;
    revision: number;
    active: boolean;
    internalNotes: string | null;
    brands: Array<{ brandId: number; active: boolean | null }>;
    [field: string]: unknown;
  }
  const rows = new Map<string, Row>();
  const BRANDS = [{ id: 1, key: 'canopy', name: 'Canopy' }];
  const project = (row: Row) => ({
    ...row,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    brands: row.brands.map((link) => ({
      active: link.active,
      brand: BRANDS.find((brand) => brand.id === link.brandId),
    })),
  });
  const bump = (value: unknown, current: number) =>
    typeof value === 'object' && value !== null && 'increment' in value
      ? current + Number(value.increment)
      : current;
  const fakeDb = {
    $queryRaw: () => Promise.resolve([]),
    brand: {
      findMany: ({ where }: { where: { key: { in: string[] } } }) =>
        Promise.resolve(BRANDS.filter((b) => where.key.in.includes(b.key))),
    },
    curatedBotTemplate: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const key = String(data.key);
        if (rows.has(key))
          return Promise.reject(
            Object.assign(new Error('dup'), { code: 'P2002' }),
          );
        const links = data.brands as { create: Row['brands'] };
        const row: Row = {
          popular: false,
          sortOrder: 0,
          internalNotes: null,
          ...data,
          id: rows.size + 1,
          key,
          content: data.content,
          contentHash: String(data.contentHash),
          contentVersion: 1,
          revision: 1,
          active: Boolean(data.active),
          brands: links.create,
        };
        rows.set(key, row);
        return Promise.resolve(project(row));
      },
      findUnique: ({ where }: { where: { key: string } }) => {
        const row = rows.get(where.key);
        return Promise.resolve(row ? project(row) : null);
      },
      update: ({
        where,
        data,
      }: {
        where: { id: number };
        data: Record<string, unknown>;
      }) => {
        const row = [...rows.values()].find((r) => r.id === where.id);
        if (!row) return Promise.reject(new Error('missing'));
        const { revision, contentVersion, brands, ...fields } = data;
        Object.assign(row, fields);
        row.revision = bump(revision, row.revision);
        row.contentVersion = bump(contentVersion, row.contentVersion);
        const links = brands as
          | {
              create?: Row['brands'];
              updateMany?: { data: { active: boolean } };
            }
          | undefined;
        if (links?.create) row.brands = links.create;
        if (links?.updateMany)
          row.brands = row.brands.map((l) => ({ ...l, active: false }));
        return Promise.resolve(project(row));
      },
    },
  };
  // A bundled template without its id and version: catalog content.
  const contentOf = (bundled: BotTemplate) => ({
    name: bundled.name,
    description: bundled.description,
    glyph: bundled.glyph,
    job: bundled.job,
    suggestedTriggers: bundled.suggestedTriggers,
    routines: bundled.routines,
  });
  const template = (overrides: Record<string, unknown> = {}) => {
    const bundled = BOT_TEMPLATES.find((entry) => entry.id === 'pr-reviewer');
    if (bundled === undefined) throw new Error('pr-reviewer is bundled');
    return { ...contentOf(bundled), ...overrides };
  };
  const send = (
    method: 'POST' | 'PATCH' | 'DELETE' | 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const request = new Request(
      method === 'POST' ? URL_BASE : `${URL_BASE}/pr-reviewer`,
      {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    const at = { params: Promise.resolve({ key: 'pr-reviewer' }) };
    if (method === 'POST') return botTemplatesRoute.POST(request);
    if (method === 'GET') return botTemplateRoute.GET(request, at);
    return botTemplateRoute[method](request, at);
  };
  const create = (overrides: Record<string, unknown> = {}) =>
    send('POST', {
      key: 'pr-reviewer',
      template: template(),
      brands: [{ externalId: 'canopy' }],
      ...overrides,
    });
  const admin = () => person({ role: 'ADMIN' });

  beforeEach(() => {
    rows.clear();
    Object.assign(prisma, {
      ...fakeDb,
      $transaction: (run: (client: unknown) => Promise<unknown>) => run(prisma),
    });
    mockUser = admin();
  });

  it.each([
    ['a signed-in person', person()],
    ['a service-account key', person({ isServiceAccount: true })],
  ])('refuses %s every route with 403 and writes nothing', async (_l, user) => {
    mockUser = user;
    for (const method of ['POST', 'PATCH', 'DELETE', 'GET'] as const) {
      const response =
        method === 'POST'
          ? await create()
          : await send(
              method,
              method === 'PATCH' ? { popular: true } : undefined,
              {
                'If-Match': '"1"',
              },
            );
      expect({ method, status: response.status }).toEqual({
        method,
        status: 403,
      });
    }
    expect(rows.size).toBe(0);
  });

  it('creates an inactive entry and refuses one asking to be visible', async () => {
    const response = await create();
    expect(response.status).toBe(201);
    expect(response.headers.get('ETag')).toBe('"1"');
    await expect(response.json()).resolves.toMatchObject({
      key: 'pr-reviewer',
      active: false,
      revision: 1,
      contentVersion: 1,
      brands: [{ externalId: 'canopy', active: null }],
    });
    rows.clear();
    for (const overrides of [
      { active: true },
      { brands: [{ externalId: 'canopy', active: true }] },
    ]) {
      const refused = await create(overrides);
      expect(refused.status).toBe(400);
    }
    expect(rows.size).toBe(0);
  });

  it('needs the revision it read: 428 without, 400 malformed, 412 stale or overtaken', async () => {
    await create();
    expect((await send('PATCH', { popular: true })).status).toBe(428);
    expect(
      (await send('PATCH', { popular: true }, { 'If-Match': 'W/"1"' })).status,
    ).toBe(400);
    expect(
      (await send('PATCH', { popular: true }, { 'If-Match': '"7"' })).status,
    ).toBe(412);
    expect(
      (await send('DELETE', undefined, { 'If-Match': '"7"' })).status,
    ).toBe(412);
    // Two admins read revision 1; the second save is refused. The saves run
    // one after the other: this pins the revision compare, not the row lock
    // (the fake's $queryRaw takes no lock).
    const first = await send('PATCH', { sortOrder: 3 }, { 'If-Match': '"1"' });
    expect(first.headers.get('ETag')).toBe('"2"');
    const second = await send('PATCH', { sortOrder: 9 }, { 'If-Match': '"1"' });
    expect(second.status).toBe(412);
    expect(rows.get('pr-reviewer')).toMatchObject({
      revision: 2,
      sortOrder: 3,
    });
  });

  it('moves the content version only with the content, and DELETE turns everything off', async () => {
    await create();
    await send('PATCH', { popular: true, active: true }, { 'If-Match': '"1"' });
    await send('PATCH', { template: template() }, { 'If-Match': '"2"' });
    expect(rows.get('pr-reviewer')).toMatchObject({
      revision: 3,
      contentVersion: 1,
    });
    const edited = await send(
      'PATCH',
      { template: template({ description: 'Reviews pull requests.' }) },
      { 'If-Match': '"3"' },
    );
    await expect(edited.json()).resolves.toMatchObject({
      revision: 4,
      contentVersion: 2,
    });
    const deleted = await send('DELETE', undefined, { 'If-Match': '"4"' });
    await expect(deleted.json()).resolves.toMatchObject({
      active: false,
      brands: [{ externalId: 'canopy', active: false }],
    });
  });

  it('refuses unknown fields and unsafe content without repeating them', async () => {
    const refusals = [
      { [`extra_${MARKER}`]: MARKER },
      { template: template({ plugins: [MARKER] }) },
      { template: template({ description: `Mail ${MARKER}@example.com` }) },
      { template: template({ job: [`See https://${MARKER}.test`] }) },
      {
        template: template({ job: [`Token ${MARKER}0123456789abcdefABCDEF`] }),
      },
      { template: template({ glyph: { kind: 'image', url: MARKER } }) },
    ];
    for (const overrides of refusals) {
      const response = await create(overrides);
      const text = await response.text();
      expect({
        status: response.status,
        echoed: text.includes(MARKER),
      }).toEqual({
        status: 400,
        echoed: false,
      });
    }
    expect(rows.size).toBe(0);
  });

  it('accepts each bundled template as catalog content', () => {
    for (const bundled of BOT_TEMPLATES)
      expect(validateBotTemplateContent(contentOf(bundled))).toMatchObject({
        ok: true,
      });
  });
});

describe('curated Bot templates are read only by the brands they are linked to (CAN-10557)', () => {
  const MARKER = 'zq7marker';
  const BRANDS = [
    { id: 1, key: 'canopy' },
    { id: 2, key: 'other' },
  ];
  interface Row {
    key: string;
    name: string;
    description: string;
    content: unknown;
    contentHash: string;
    contentVersion: number;
    popular: boolean;
    sortOrder: number;
    revision: number;
    active: boolean;
    brands: Array<{ brand: { key: string }; active: boolean | null }>;
    createdAt: Date;
    updatedAt: Date;
  }
  const rows: Row[] = [];
  const findMany = jest.fn();

  /** Evaluates the Prisma `where` the service builds, as Postgres would. */
  const matches = (value: unknown, where: unknown): boolean => {
    if (typeof where !== 'object' || where === null) return value === where;
    return Object.entries(where).every(([op, cond]) => {
      if (op === 'AND')
        return Array.isArray(cond) && cond.every((c) => matches(value, c));
      if (op === 'OR')
        return Array.isArray(cond) && cond.some((c) => matches(value, c));
      if (op === 'some')
        return (
          Array.isArray(value) && value.some((item) => matches(item, cond))
        );
      if (op === 'gt')
        return (typeof value === 'number' && typeof cond === 'number') ||
          (typeof value === 'string' && typeof cond === 'string')
          ? value > cond
          : false;
      if (op === 'contains')
        return (
          typeof value === 'string' &&
          typeof cond === 'string' &&
          value.toLowerCase().includes(cond.toLowerCase())
        );
      if (op === 'mode') return true;
      return (
        typeof value === 'object' &&
        value !== null &&
        matches(Object.fromEntries(Object.entries(value))[op], cond)
      );
    });
  };
  /** Sorts by the service's `orderBy`; `false` sorts before `true`. */
  const compare =
    (orderBy: Array<Record<string, 'asc' | 'desc'>>) =>
    (a: Row, b: Row): number => {
      for (const term of orderBy) {
        const [field, direction] = Object.entries(term)[0] ?? [];
        if (field === undefined) continue;
        const left: unknown = Object.fromEntries(Object.entries(a))[field];
        const right: unknown = Object.fromEntries(Object.entries(b))[field];
        const order =
          typeof left === 'string' && typeof right === 'string'
            ? left.localeCompare(right)
            : Number(left) - Number(right);
        if (order !== 0) return direction === 'desc' ? -order : order;
      }
      return 0;
    };

  const fakeDb = {
    brand: {
      findMany: ({ where }: { where: { key: { in: string[] } } }) =>
        Promise.resolve(BRANDS.filter((b) => where.key.in.includes(b.key))),
    },
    curatedBotTemplate: {
      findMany,
      create: ({ data }: { data: Record<string, unknown> }) => {
        if (rows.some((row) => row.key === data.key))
          return Promise.reject(
            Object.assign(new Error('dup'), { code: 'P2002' }),
          );
        const links = data.brands as {
          create: Array<{ brandId: number; active: boolean | null }>;
        };
        rows.push({
          ...(data as Omit<Row, 'brands'>),
          contentVersion: 1,
          revision: 1,
          createdAt: new Date(0),
          updatedAt: new Date(0),
          brands: links.create.map((link) => ({
            brand: {
              key: BRANDS.find((b) => b.id === link.brandId)?.key ?? '',
            },
            active: link.active,
          })),
        });
        return Promise.resolve({ key: data.key });
      },
    },
  };

  const v1 = (query = '', headers: Record<string, string> = {}) =>
    curatedBotTemplatesRoute.GET(
      new Request(`https://canopy.test/api/v1/curated-bot-templates${query}`, {
        headers,
      }),
    );
  const portal = (query = '') =>
    accountBotTemplatesRoute.GET(
      new Request(
        `https://canopy.test/api/account/bot-template-catalog/templates${query}`,
      ),
    );
  const keysOf = async (response: Response) => {
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ key: string }>;
      nextCursor: string | null;
    };
    return body.data.map((entry) => entry.key);
  };
  const row = (key: string) => {
    const found = rows.find((entry) => entry.key === key);
    if (!found) throw new Error(`${key} was seeded`);
    return found;
  };

  beforeEach(() => {
    rows.length = 0;
    findMany.mockReset();
    findMany.mockImplementation(
      ({
        where,
        orderBy,
        take,
      }: {
        where: unknown;
        orderBy: Array<Record<string, 'asc' | 'desc'>>;
        take: number;
      }) =>
        Promise.resolve(
          rows
            .filter((entry) => matches(entry, where))
            .sort(compare(orderBy))
            .slice(0, take),
        ),
    );
    Object.assign(prisma, fakeDb);
    mockUser = person();
    mockSessionUser = person();
    mockBrandKey = 'canopy';
    mockRealKeyCheck = false;
  });

  it('seeds the bundled templates under their ids at version 1, inactive until a brand is linked, and keeps them on a rerun', async () => {
    await expect(seedCuratedBotTemplates()).resolves.toEqual({
      created: [...BOT_TEMPLATES.map((template) => template.id)],
      kept: [],
    });
    for (const template of BOT_TEMPLATES) {
      const seeded = row(template.id);
      const checked = validateBotTemplateContent(seeded.content);
      if (!checked.ok) throw new Error(`${template.id} fails the validator`);
      expect(seeded).toMatchObject({
        active: false,
        brands: [],
        contentVersion: 1,
        contentHash: createHash('sha256').update(checked.json).digest('hex'),
      });
      expect(checked.content).toEqual(bundledBotTemplateContent(template));
    }
    expect(await keysOf(await v1())).toEqual([]);
    rows[0]!.contentHash = 'kept';
    await expect(seedCuratedBotTemplates(['canopy'])).resolves.toMatchObject({
      created: [],
    });
    expect(rows[0]!.contentHash).toBe('kept');
  });

  it('shows a template only to a brand linked to it, on both reads', async () => {
    await seedCuratedBotTemplates(['canopy']);
    const all = await keysOf(await v1());
    expect(all).toHaveLength(BOT_TEMPLATES.length);
    expect(await keysOf(await portal())).toEqual(all);
    mockBrandKey = 'other';
    expect(await keysOf(await v1())).toEqual([]);
    expect(await keysOf(await portal())).toEqual([]);
  });

  it('hides inactive templates unless the link turns one on, and a false link hides an active one', async () => {
    await seedCuratedBotTemplates(['canopy']);
    row('pr-reviewer').active = false;
    row('ci-failures').brands[0]!.active = false;
    row('docs-keeper').active = false;
    row('docs-keeper').brands[0]!.active = true;
    const keys = await keysOf(await v1());
    expect(keys).not.toContain('pr-reviewer');
    expect(keys).not.toContain('ci-failures');
    expect(keys).toContain('docs-keeper');
    expect(keys).toHaveLength(BOT_TEMPLATES.length - 2);
  });

  it('orders popular first, then sortOrder, then key, across pages', async () => {
    await seedCuratedBotTemplates(['canopy']);
    // A tie on sortOrder falls back to the key.
    row('release-notes').sortOrder = row('deploy-watch').sortOrder;
    const expected = [
      'ci-failures',
      'pr-reviewer',
      'daily-standup',
      'project-triage',
      ...BOT_TEMPLATES.map((template) => template.id)
        .filter(
          (id) =>
            ![
              'ci-failures',
              'pr-reviewer',
              'daily-standup',
              'project-triage',
              'release-notes',
            ].includes(id),
        )
        .flatMap((id) =>
          id === 'deploy-watch' ? ['deploy-watch', 'release-notes'] : [id],
        ),
    ];
    expect(await keysOf(await v1())).toEqual(expected);
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string =
        cursor === null ? '?limit=4' : `?limit=4&cursor=${cursor}`;
      const body = (await (await portal(query)).json()) as {
        data: Array<{ key: string }>;
        nextCursor: string | null;
      };
      paged.push(...body.data.map((entry) => entry.key));
      cursor = body.nextCursor;
    } while (cursor !== null);
    expect(paged).toEqual(expected);
    expect(await keysOf(await v1('?q=STANDUP'))).toEqual(['daily-standup']);
  });

  it('answers 401 without a key or a session and reads nothing', async () => {
    await seedCuratedBotTemplates(['canopy']);
    findMany.mockClear();
    mockRealKeyCheck = true;
    mockSessionUser = null;
    expect((await v1()).status).toBe(401);
    expect((await v1('', { Authorization: 'Bearer nope' })).status).toBe(401);
    expect((await portal()).status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('refuses a bad query and leaves out a bad stored row without repeating either', async () => {
    await seedCuratedBotTemplates(['canopy']);
    for (const query of [
      `?${MARKER}=1`,
      `?limit=${MARKER}`,
      `?cursor=${MARKER}`,
      `?q=${MARKER.repeat(8)}`,
      '?limit=1&limit=2',
    ]) {
      const response = await v1(query);
      const text = await response.text();
      expect({
        query,
        status: response.status,
        echoed: text.includes(MARKER),
      }).toEqual({ query, status: 400, echoed: false });
    }
    const tampered = row('pr-reviewer');
    tampered.content = {
      ...bundledBotTemplateContent(BOT_TEMPLATES[0]!),
      job: [`See https://${MARKER}.test`],
    };
    row('ci-failures').contentHash = '0'.repeat(64);
    const response = await v1();
    const text = await response.text();
    expect(text.includes(MARKER)).toBe(false);
    const keys = (
      JSON.parse(text) as { data: Array<{ key: string }> }
    ).data.map((entry) => entry.key);
    expect(keys).not.toContain('pr-reviewer');
    expect(keys).not.toContain('ci-failures');
    expect(keys).toHaveLength(BOT_TEMPLATES.length - 2);
  });
});
