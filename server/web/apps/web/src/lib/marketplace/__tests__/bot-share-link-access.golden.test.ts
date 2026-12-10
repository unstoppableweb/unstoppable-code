/**
 * CAN-9526: a Bot share link that no longer exists is not found for
 * everyone. A Bot link is the Bot's id for every audience, and revoking a
 * public link deletes its snapshot. Only a live team or organization Bot asks
 * a guest to sign in or a signed-in account without Remote Control access to
 * connect; a revoked public link, a private Bot or an unknown id answers
 * not-found to a guest, an unentitled account and an entitled one alike.
 *
 * A member Bot is read only after the request's own protected-route gate
 * passes, two-factor included: Next.js reuses the protected layout on a client
 * navigation without running it again, so the resolver can't rely on it.
 * Without the two-factor proof the visitor is sent to `/two-factor`, as the
 * layout sends them, and no Bot field is read.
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
jest.mock('next/headers', () => ({ headers: async () => new Headers() }));

// The protected-route gate's own reads: an ACTIVE account whose two-factor
// proof is present unless a test says otherwise.
let mockTwoFactorSatisfied = true;
jest.mock('@/lib/account/auth-gate-service', () => ({
  getFreshSessionUser: () =>
    Promise.resolve({
      id: 'user-b',
      email: 'b@example.com',
      isAnonymous: false,
      status: 'ACTIVE',
    }),
  hasSatisfiedTwoFactorGate: () => mockTwoFactorSatisfied,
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
import {
  SHARED_BOT_DOCUMENT_VERSION,
  serializeSharedBotForHash,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import { resolveMarketplaceShare } from '../marketplace-detail';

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
  const SHARE_ROW_ID = '33333333-3333-4333-8333-333333333333';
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
      upsert: ({
        create,
      }: {
        create: Omit<PublicShareRow, 'externalId' | 'createdAt' | 'updatedAt'>;
      }) => {
        shareRow = {
          ...create,
          externalId: SHARE_ROW_ID,
          createdAt: T0,
          updatedAt: T0,
        };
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
  // getPublicBotShare's lookups: by the share row's id or by the Bot's id.
  const findPublicShare = ({
    where,
  }: {
    where: { externalId?: string; bot: { externalId?: string } };
  }) => {
    const row = shareRow;
    const matches =
      row !== null &&
      (where.externalId === row.externalId || where.bot.externalId === BOT_ID);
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

  beforeEach(async () => {
    botUpdatedAt = T0;
    shareRow = null;
    mockBots = [{ externalId: BOT_ID, ownerType: 'USER' }];
    Object.assign(prisma, {
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
      customBotPublicShare: { findFirst: findPublicShare },
    });
    mockGetPublicBotShare.mockImplementation(service.getPublicBotShare);
    await service.publishBotPublicShare(owner, BOT_ID);
  });

  test('opens the published snapshot until it is revoked', async () => {
    await expect(
      resolveMarketplaceShare('bot', BOT_ID, 'canopy', guest),
    ).resolves.toMatchObject({
      source: 'public',
      kind: 'bot',
      itemId: BOT_ID,
      data: { externalId: BOT_ID, contentHash: HASH },
    });
  });

  test.each([
    ['a guest', guest],
    ['a signed-in account without access', account(false)],
    ['a signed-in account with access', account(true)],
  ])('is not found for %s once revoked', async (_who, principal) => {
    await service.revokeBotPublicShare(owner, BOT_ID);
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
        callbackURL: `/portal/plugins/bots/${BOT_ID}`,
      }).toString()}`,
    });
    expect(mockGetSharedBot).not.toHaveBeenCalled();
  });
});
