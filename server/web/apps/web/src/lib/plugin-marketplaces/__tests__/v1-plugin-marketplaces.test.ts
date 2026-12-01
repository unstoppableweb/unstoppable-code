import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';

const OWNER_ID = 7;
const MARKETPLACE_ID = '11111111-2222-4333-8444-555555555555';

const user: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'OAUTH_DESKTOP',
  id: OWNER_ID,
  externalId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  name: 'Owner',
  email: 'owner@example.com',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  personalOrganizationId: null,
  personalOrganizationExternalId: null,
  organizationIds: [3],
  organizationTeamIds: [],
  organizationExternalIds: ['org-3'],
  organizationTeamExternalIds: [],
};

let caller: CurrentCanopyApiUser = user;
let marketplace: {
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION' | 'SYSTEM';
  ownerUserId: number | null;
  createdByUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
} | null = null;
const syncs: string[] = [];
const created: Array<Record<string, unknown>> = [];

jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  cloudRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/feature-flags/plugin-marketplaces', () => ({
  isCloudPluginMarketplacesEnabled: async () => true,
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual<object>('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: async () => ({ ok: true, user: caller }),
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    pluginMarketplace: {
      findUnique: async () =>
        marketplace === null ? null : { id: 9, ...marketplace },
      create: async (args: { data: Record<string, unknown> }) => {
        created.push(args.data);
        return { id: 9, externalId: MARKETPLACE_ID };
      },
    },
  },
}));
jest.mock('@/app/api/cloud/plugin-marketplaces/_lib', () => ({
  resolveMarketplaceRouteContext: async () => ({
    user: caller,
    brandExternalId: 'canopy',
  }),
}));
jest.mock('@/lib/plugin-marketplaces/sync-service', () => ({
  ...jest.requireActual<object>('@/lib/plugin-marketplaces/sync-service'),
  syncPluginMarketplaceInDb: async (id: number) => {
    syncs.push(String(id));
    return { status: 'preview' };
  },
}));

import { POST as v1Sync } from '@/app/api/v1/plugin-marketplaces/[id]/sync/route';
import { POST as cloudSync } from '@/app/api/cloud/plugin-marketplaces/[id]/sync/route';

const syncRequest = (): Request =>
  new Request(
    `https://example.test/api/v1/plugin-marketplaces/${MARKETPLACE_ID}/sync`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
const params = { params: Promise.resolve({ id: MARKETPLACE_ID }) };

beforeEach(() => {
  caller = user;
  syncs.length = 0;
  created.length = 0;
});

describe('the desktop-key marketplace sync reaches only the caller’s own marketplaces (CAN-6176)', () => {
  it('syncs a marketplace the caller owns personally', async () => {
    marketplace = {
      ownerType: 'USER',
      ownerUserId: OWNER_ID,
      createdByUserId: OWNER_ID,
      ownerOrganizationTeamId: null,
      ownerOrganizationId: null,
    };
    const response = await v1Sync(syncRequest(), params);
    expect(response.status).toBe(200);
    expect(syncs).toEqual(['9']);
  });

  it('refuses an organization-owned marketplace the caller created, which the cloud route syncs', async () => {
    marketplace = {
      ownerType: 'ORGANIZATION',
      ownerUserId: null,
      createdByUserId: OWNER_ID,
      ownerOrganizationTeamId: null,
      ownerOrganizationId: 3,
    };
    const response = await v1Sync(syncRequest(), params);
    expect(response.status).toBe(404);
    expect(syncs).toEqual([]);
    // The session route keeps its creator rule; only the v1 check stops it.
    expect((await cloudSync(syncRequest(), params)).status).toBe(200);
    expect(syncs).toEqual(['9']);
  });

  it('refuses a team-owned marketplace and another user’s marketplace', async () => {
    for (const row of [
      {
        ownerType: 'TEAM' as const,
        ownerUserId: null,
        createdByUserId: OWNER_ID,
        ownerOrganizationTeamId: 5,
        ownerOrganizationId: 3,
      },
      {
        ownerType: 'USER' as const,
        ownerUserId: 99,
        createdByUserId: 99,
        ownerOrganizationTeamId: null,
        ownerOrganizationId: null,
      },
    ]) {
      marketplace = row;
      const response = await v1Sync(syncRequest(), params);
      expect(response.status).toBe(404);
    }
    marketplace = null;
    expect((await v1Sync(syncRequest(), params)).status).toBe(404);
    expect(syncs).toEqual([]);
  });

  it('refuses a guest key before reading any marketplace', async () => {
    caller = { ...user, isAnonymous: true };
    marketplace = {
      ownerType: 'USER',
      ownerUserId: OWNER_ID,
      createdByUserId: OWNER_ID,
      ownerOrganizationTeamId: null,
      ownerOrganizationId: null,
    };
    expect((await v1Sync(syncRequest(), params)).status).toBe(401);
    expect(syncs).toEqual([]);
  });
});
