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
 */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/share-analytics/share-analytics-service', () => ({
  recordShareEvent: () => Promise.resolve(),
}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
}));

let mockUser: Record<string, unknown> = {};
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual<object>('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: () => Promise.resolve({ ok: true, user: mockUser }),
}));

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
};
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
import { createHash } from 'crypto';
import { prisma } from '@/lib/prisma';
import type * as BotService from '@/lib/bots/bot-service';
import {
  SHARED_BOT_DOCUMENT_VERSION,
  serializeSharedBotForHash,
  sharedBotIdForCreateKey,
  SHARED_BOT_CREATE_STOPPED_CODE,
  type SharedBotDocument,
} from '@canopy/protocol/bots';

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
      expect(mockService[write.service].mock.calls[0]?.[0]).toBe(mockUser);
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
