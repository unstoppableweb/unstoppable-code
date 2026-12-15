/**
 * CAN-9526: a Bot share link that no longer exists is not found for
 * everyone. A team or organization Bot's link is the Bot's id; a public
 * Bot's link is its share row's id, new on each publish (CAN-9780), and
 * revoking a public link deletes its snapshot, so its link never opens
 * again and the Bot's id never opens the public snapshot. Only a live team or organization Bot asks
 * a guest to sign in or a signed-in account without Remote Control access to
 * connect; a revoked public link, a private Bot or an unknown id answers
 * not-found to a guest, an unentitled account and an entitled one alike.
 *
 * A member Bot is read only after the request's own protected-route gate
 * passes, two-factor included: Next.js reuses the protected layout on a client
 * navigation without running it again, so the resolver can't rely on it.
 * Without the two-factor proof the visitor is sent to `/two-factor`, as the
 * layout sends them, and no Bot field is read.
 *
 * CAN-10052: the Bot page left `(protected)` for its compact landing. Its
 * route runs the same gates itself, so a guest on a team link is still sent
 * to sign in and an account that can't read the Bot still gets a 404.
 */
jest.mock('server-only', () => ({}));

interface StoredBot {
  externalId: string;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
}
let mockBots: StoredBot[] = [];
jest.mock('@/lib/prisma', () => ({
  prisma: {
    customBot: {
      findFirst: ({
        where,
      }: {
        where: { externalId: string; ownerType: { in: string[] } };
      }) =>
        Promise.resolve(
          mockBots.find(
            (bot) =>
              bot.externalId === where.externalId &&
              where.ownerType.in.includes(bot.ownerType),
          ) ?? null,
        ),
    },
  },
}));

const mockGetSharedBot = jest.fn();
const mockGetPublicBotShare = jest.fn();
jest.mock('@/lib/bots/bot-service', () => ({
  ...jest.requireActual<object>('@/lib/bots/bot-service'),
  getPublicBotShare: (...args: unknown[]) => mockGetPublicBotShare(...args),
  getSharedBot: (...args: unknown[]) => mockGetSharedBot(...args),
}));
jest.mock('@/lib/share-analytics/share-analytics-service', () => ({
  recordShareEvent: () => Promise.resolve(),
}));
jest.mock('@/lib/plans/plan-web-session', () => ({
  getCanopyApiUserForWebSession: () =>
    Promise.resolve({ email: 'b@example.com', isAnonymous: false }),
}));
let mockRequestHeaders = new Headers();
jest.mock('next/headers', () => ({ headers: async () => mockRequestHeaders }));

// The protected-route gate's own reads: an ACTIVE account whose two-factor
// proof is present unless a test says otherwise.
let mockTwoFactorSatisfied = true;
const mockActiveUser = {
  id: 'user-b',
  email: 'b@example.com',
  isAnonymous: false,
  status: 'ACTIVE',
};
let mockSessionUser: typeof mockActiveUser | null = mockActiveUser;
jest.mock('@/lib/account/auth-gate-service', () => ({
  getFreshSessionUser: () => Promise.resolve(mockSessionUser),
  hasSatisfiedTwoFactorGate: () => mockTwoFactorSatisfied,
}));
// The route page's principal: the request's session, as the plugins layout
// reads it.
let mockPrincipal: RemoteControlPluginsPrincipal = { kind: 'guest' };
jest.mock('@/app/(protected)/portal/plugins/plugins-access', () => ({
  resolvePortalPluginsPrincipal: () => Promise.resolve(mockPrincipal),
}));
jest.mock('@/lib/feature-flags/signed-out-composer', () => ({
  isSignedOutComposerEnabledForAnonymous: () => Promise.resolve(false),
}));
class RedirectSignal extends Error {
  constructor(readonly location: string) {
    super(`redirect ${location}`);
  }
}
jest.mock('next/navigation', () => ({
  ...jest.requireActual<object>('next/navigation'),
  redirect: (location: string) => {
    throw new RedirectSignal(location);
  },
}));

import { createHash } from 'crypto';
import type { RemoteControlPluginsPrincipal } from '@/app/(protected)/portal/plugins/plugins-access';
import type * as BotService from '@/lib/bots/bot-service';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  botSharePath,
  SHARED_BOT_DOCUMENT_VERSION,
  SHARED_BOT_READER_VERSION,
  serializeSharedBotForHash,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import { resolveMarketplaceShare } from '../marketplace-detail';
import { marketplaceSharePath } from '../marketplace-params';
import { marketplaceRedirects } from '../marketplace-redirects';
import { isPublicMarketplacePath } from '@/lib/routes/public-routes';

const BOT_ID = '11111111-2222-4333-8444-555555555555';
const guest: RemoteControlPluginsPrincipal = { kind: 'guest' };
function account(
  remoteControlEntitled: boolean,
): RemoteControlPluginsPrincipal {
  return {
    kind: 'account',
    remoteControlEntitled,
    user: {
      id: 'user-b',
      email: 'b@example.com',
      emailVerified: true,
      name: 'B',
      image: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      role: 'user',
      status: 'active',
      isAnonymous: false,
      isServiceAccount: false,
      twoFactorEnabled: false,
      authGeneration: 'session-b',
    },
  };
}

beforeEach(() => {
  mockBots = [];
  mockTwoFactorSatisfied = true;
  mockSessionUser = mockActiveUser;
  mockRequestHeaders = new Headers();
  // The public snapshot lookup misses unless a test publishes one.
  mockGetPublicBotShare.mockReset().mockResolvedValue(null);
  mockGetSharedBot
    .mockReset()
    .mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
});

describe.each([
  ['a revoked public link', null],
  ['a private Bot', 'USER'],
] as const)('%s', (_name, ownerType) => {
  beforeEach(() => {
    if (ownerType !== null) mockBots = [{ externalId: BOT_ID, ownerType }];
  });

  test.each([
    ['a guest', guest],
    ['a signed-in account without access', account(false)],
    ['a signed-in account with access', account(true)],
  ])('is not found for %s', async (_who, principal) => {
    await expect(
      resolveMarketplaceShare('bot', BOT_ID, 'canopy', principal),
    ).resolves.toEqual({ source: 'not-found' });
  });
});

/**
 * Revoking is what makes a public link revoked: the Bot service deletes the
 * public-share row and keeps the Bot. The link resolves to the published
 * snapshot first, then to not-found for everyone once it is revoked.
 */
describe('a live Bot whose public link is revoked through the Bot service', () => {
  const service = jest.requireActual<typeof BotService>(
    '@/lib/bots/bot-service',
  );
  const T0 = new Date('2026-12-07T09:00:00.000Z');
  const document: SharedBotDocument = {
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: 'bot_01m989c9m0zc6vwdz24r4730bx',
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
  const owner: CurrentCanopyApiUser = {
    apiKeyId: 1,
    apiKeySource: 'MANUAL',
    id: 7,
    externalId: 'user-7',
    name: 'A',
    email: 'a@example.com',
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
  interface PublicShareRow {
    externalId: string;
    botId: number;
    pinnedBot: unknown;
    pinnedContentHash: string;
    pinnedName: string;
    publishedByUserId: number;
    createdAt: Date;
    updatedAt: Date;
  }
  // One USER-owned Bot row (id 1) that stays, and its public-share row.
  let botUpdatedAt = T0;
  let shareRow: PublicShareRow | null = null;
  const botRow = () => ({
    id: 1,
    externalId: BOT_ID,
    name: document.name,
    description: null,
    contentHash: HASH,
    createdAt: T0,
    updatedAt: botUpdatedAt,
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
    publicShare: shareRow,
    rawBot: document,
  });
  const tx = {
    $executeRaw: () => Promise.resolve(1),
    customBot: {
      findUnique: ({ where }: { where: { externalId: string } }) =>
        Promise.resolve(where.externalId === BOT_ID ? botRow() : null),
      update: ({ data }: { data: { updatedAt: Date } }) => {
        botUpdatedAt = data.updatedAt;
        return Promise.resolve(botRow());
      },
    },
    customBotPublicShare: {
      // As production: `create` carries the new link id; an update of a
      // live row keeps its id.
      upsert: ({
        create,
        update,
      }: {
        create: Omit<PublicShareRow, 'createdAt' | 'updatedAt'>;
        update: Partial<PublicShareRow>;
      }) => {
        shareRow =
          shareRow === null
            ? { ...create, createdAt: T0, updatedAt: T0 }
            : { ...shareRow, ...update };
        return Promise.resolve(shareRow);
      },
      deleteMany: ({ where }: { where: { botId: number } }) => {
        const count = shareRow?.botId === where.botId ? 1 : 0;
        if (count > 0) shareRow = null;
        return Promise.resolve({ count });
      },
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
  // The share table as it answers a lookup: by the share row's id, by its
  // Bot's id, or both.
  let shareReads = 0;
  const findPublicShare = ({
    where,
  }: {
    where: { externalId?: string; bot: { externalId?: string } };
  }) => {
    shareReads += 1;
    const row = shareRow;
    const matches =
      row !== null &&
      (where.externalId === undefined || where.externalId === row.externalId) &&
      (where.bot.externalId === undefined || where.bot.externalId === BOT_ID);
    return Promise.resolve(
      matches
        ? {
            bot: { externalId: BOT_ID },
            pinnedBot: row.pinnedBot,
            pinnedContentHash: row.pinnedContentHash,
            updatedAt: row.updatedAt,
            publishedByUser: null,
          }
        : null,
    );
  };
  let link = '';

  beforeEach(async () => {
    botUpdatedAt = T0;
    shareRow = null;
    mockBots = [{ externalId: BOT_ID, ownerType: 'USER' }];
    Object.assign(prisma, {
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
      customBotPublicShare: { findFirst: findPublicShare },
    });
    Object.assign(prisma.customBot, { findUnique: tx.customBot.findUnique });
    mockGetPublicBotShare.mockImplementation(service.getPublicBotShare);
    const published = await service.publishBotPublicShare(owner, BOT_ID);
    link = published.publicShare.externalId;
  });

  test('opens the published snapshot by its link id until it is revoked', async () => {
    expect(link).not.toBe(BOT_ID);
    expect(isUuid(link)).toBe(true);
    await expect(
      resolveMarketplaceShare('bot', link.toUpperCase(), 'canopy', guest),
    ).resolves.toMatchObject({
      source: 'public',
      kind: 'bot',
      // The page's canonical link is the link, never the Bot.
      itemId: link,
      // Counters key on the Bot.
      data: { externalId: BOT_ID, contentHash: HASH },
    });
  });

  test('renders for a signed-out visitor through its route, outside (protected) (CAN-10052)', async () => {
    mockSessionUser = null;
    mockPrincipal = guest;
    mockRequestHeaders = new Headers({
      'x-canopy-pathname': `/portal/bots/${link}`,
    });
    const { default: Page } = await import('@/app/portal/bots/[botId]/page');
    // No sign-in redirect: the public Bot renders, its Add asks a guest to
    // log in, and Add opens the link it came from (CAN-9780).
    await expect(
      Page({ params: Promise.resolve({ botId: link }) }),
    ).resolves.toMatchObject({
      props: {
        children: {
          props: {
            isGuest: true,
            children: { props: { externalId: link, audience: 'PUBLIC' } },
          },
        },
      },
    });
  });

  test("never opens the public snapshot by the Bot's own id", async () => {
    await expect(
      resolveMarketplaceShare('bot', BOT_ID, 'canopy', guest),
    ).resolves.toEqual({ source: 'not-found' });
  });

  test('publish, revoke and publish again gives a new link; the old one stays not found', async () => {
    const first = link;
    await service.revokeBotPublicShare(owner, BOT_ID);
    const again = await service.publishBotPublicShare(owner, BOT_ID);
    const second = again.publicShare.externalId;
    expect(second).not.toBe(first);
    expect(again.publicShare.sharePath).toBe(`/portal/bots/${second}`);
    for (const id of [first, BOT_ID])
      await expect(
        resolveMarketplaceShare('bot', id, 'canopy', guest),
      ).resolves.toEqual({ source: 'not-found' });
    await expect(
      resolveMarketplaceShare('bot', second, 'canopy', guest),
    ).resolves.toMatchObject({ source: 'public', itemId: second });
  });

  test('an update of a live link keeps its link', async () => {
    const again = await service.publishBotPublicShare(owner, BOT_ID);
    expect(again.publicShare.externalId).toBe(link);
  });

  test("the owner's read gives the link's path, not the Bot's", async () => {
    const detail = await service.getSharedBot(
      owner,
      BOT_ID,
      SHARED_BOT_READER_VERSION,
    );
    expect(detail.publicShare).toMatchObject({
      externalId: link,
      sharePath: `/portal/bots/${link}`,
    });
  });

  test('an unknown or malformed id reads nothing that tells it apart', async () => {
    await expect(
      service.getPublicBotShare(
        '44444444-4444-4444-8444-444444444444',
        SHARED_BOT_READER_VERSION,
      ),
    ).resolves.toBeNull();
    shareReads = 0;
    // Not a link id at all: refused before any read.
    await expect(
      service.getPublicBotShare(`${link}' OR 1=1`, SHARED_BOT_READER_VERSION),
    ).resolves.toBeNull();
    expect(shareReads).toBe(0);
  });

  test.each([
    ['a guest', guest],
    ['a signed-in account without access', account(false)],
    ['a signed-in account with access', account(true)],
  ])('is not found for %s once revoked', async (_who, principal) => {
    await service.revokeBotPublicShare(owner, BOT_ID);
    await expect(
      resolveMarketplaceShare('bot', link, 'canopy', principal),
    ).resolves.toEqual({ source: 'not-found' });
    expect(shareRow).toBeNull();
    // The Bot itself stays: only its public-share row is gone.
    await expect(
      tx.customBot.findUnique({ where: { externalId: BOT_ID } }),
    ).resolves.toMatchObject({ externalId: BOT_ID, publicShare: null });
    await expect(
      resolveMarketplaceShare('bot', BOT_ID, 'canopy', principal),
    ).resolves.toEqual({ source: 'not-found' });
  });
});

describe.each(['TEAM', 'ORGANIZATION'] as const)(
  'a live %s Bot',
  (ownerType) => {
    beforeEach(() => {
      mockBots = [{ externalId: BOT_ID, ownerType }];
    });

    test('asks a guest to sign in and come back to the link', async () => {
      const result = await resolveMarketplaceShare(
        'bot',
        BOT_ID,
        'canopy',
        guest,
      );
      expect(result).toMatchObject({ source: 'sign-in' });
      expect('location' in result && result.location).toContain(BOT_ID);
    });

    test('asks a signed-in account without access to connect', async () => {
      await expect(
        resolveMarketplaceShare('bot', BOT_ID, 'canopy', account(false)),
      ).resolves.toEqual({ source: 'unentitled' });
      expect(mockGetSharedBot).not.toHaveBeenCalled();
    });
  },
);

describe('a live TEAM Bot opened by a signed-in account with access', () => {
  const teamBot = {
    id: BOT_ID,
    shareScope: 'team',
    bot: { name: 'Release Notes Bot' },
  };
  beforeEach(() => {
    mockBots = [{ externalId: BOT_ID, ownerType: 'TEAM' }];
    mockGetSharedBot.mockReset().mockResolvedValue(teamBot);
  });

  test('reads the Bot once the two-factor proof passes', async () => {
    await expect(
      resolveMarketplaceShare('bot', BOT_ID, 'canopy', account(true)),
    ).resolves.toEqual({ source: 'scoped', kind: 'bot', data: teamBot });
  });

  test('sends the visitor to two-factor and reads no Bot field without the proof', async () => {
    mockTwoFactorSatisfied = false;
    const outcome = resolveMarketplaceShare(
      'bot',
      BOT_ID,
      'canopy',
      account(true),
    );
    await expect(outcome).rejects.toBeInstanceOf(RedirectSignal);
    await expect(outcome).rejects.toMatchObject({
      location: `/two-factor?${new URLSearchParams({
        callbackURL: `/portal/bots/${BOT_ID}`,
      }).toString()}`,
    });
    expect(mockGetSharedBot).not.toHaveBeenCalled();
  });
});

describe('the Bot page route, outside (protected) (CAN-10052)', () => {
  const path = `/portal/bots/${BOT_ID}`;
  const openPage = async (): Promise<unknown> => {
    const { default: Page } = await import('@/app/portal/bots/[botId]/page');
    return Page({ params: Promise.resolve({ botId: BOT_ID }) });
  };
  beforeEach(() => {
    mockBots = [{ externalId: BOT_ID, ownerType: 'TEAM' }];
    mockRequestHeaders = new Headers({ 'x-canopy-pathname': path });
  });

  test('sends a signed-out guest on a team link to sign in and come back', async () => {
    mockSessionUser = null;
    mockPrincipal = guest;
    const outcome = openPage();
    await expect(outcome).rejects.toBeInstanceOf(RedirectSignal);
    await expect(outcome).rejects.toMatchObject({
      location: expect.stringMatching(/^\/login\?/),
    });
    await expect(outcome).rejects.toMatchObject({
      location: expect.stringContaining(BOT_ID),
    });
    expect(mockGetSharedBot).not.toHaveBeenCalled();
  });

  test('is not found for a signed-in account that cannot read the Bot', async () => {
    mockPrincipal = account(true);
    // The member read answers 404: this account has no access.
    await expect(openPage()).rejects.toMatchObject({
      digest: expect.stringContaining('404'),
    });
    expect(mockGetSharedBot).toHaveBeenCalled();
  });
});

describe('the short Bot link, /portal/bots/<id> (CAN-10095)', () => {
  test('every builder gives the short form', () => {
    expect(botSharePath(BOT_ID)).toBe(`/portal/bots/${BOT_ID}`);
    expect(marketplaceSharePath('bot', BOT_ID)).toBe(`/portal/bots/${BOT_ID}`);
  });

  test('the old path redirects permanently to it, one segment only', () => {
    const rules = marketplaceRedirects().filter((rule) =>
      rule.source.startsWith('/portal/plugins/bots'),
    );
    // Next keeps the query string on a redirect, and the destination takes
    // nothing from input but the one id segment under a fixed prefix.
    expect(rules).toEqual([
      {
        source: '/portal/plugins/bots/:id',
        destination: '/portal/bots/:id',
        statusCode: 308,
      },
    ]);
    expect(
      marketplaceRedirects().some((rule) =>
        rule.source.startsWith('/portal/bots'),
      ),
    ).toBe(false);
  });

  test('a guest reaches both shapes without a sign-in bounce, and nothing deeper', () => {
    for (const prefix of ['/portal/bots', '/portal/plugins/bots']) {
      expect(isPublicMarketplacePath(`${prefix}/${BOT_ID}?ref=x`)).toBe(true);
      expect(isPublicMarketplacePath(`${prefix}/${BOT_ID}/more`)).toBe(false);
    }
    expect(isPublicMarketplacePath('/portal/bots')).toBe(false);
  });
});
