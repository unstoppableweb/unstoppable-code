import { randomBytes } from 'node:crypto';

// Persistence contract for AI gateways and their cloud chats keys. CAN-5809:
// a stored key decrypts only for the member, organization and (CAN-10011)
// gateway it was saved for. CAN-10011: an owner's gateway list keeps today's
// single gateway as its default, mirrored for older clients, and every write
// path holds the list rules.
type KeyRow = {
  id: number;
  organizationId: number;
  userId: number;
  gatewayId: string;
  apiKeyEnc: string | null;
  keyVersion: string | null;
  baseUrl: string | null;
  lastRejectedAt: null;
  revision: number;
};
type GatewayRow = {
  id: number;
  externalId: string;
  organizationId: number;
  position: number;
  displayName: string | null;
  baseUrl: string;
  kind: string | null;
  models: unknown;
  enabled: boolean;
};
type Config = Record<string, unknown> & { externalId: string };
type Org = {
  id: number;
  externalId: string;
  personalOwnerUserId: number | null;
  members: { userId: number; role: string }[];
};

const mockStore: {
  orgs: Org[];
  configs: Map<number, Config>;
  gateways: GatewayRow[];
  keys: KeyRow[];
  nextId: number;
} = { orgs: [], configs: new Map(), gateways: [], keys: [], nextId: 1 };
let mockEntitled = true;

/** A config's UUID; a legacy default gateway takes it as its id. */
function mockConfigId(organizationId: number): string {
  return `00000000-0000-4000-8000-${String(organizationId).padStart(12, '0')}`;
}

function mockConfigWithGateways(organizationId: number) {
  const config = mockStore.configs.get(organizationId);
  if (!config) return null;
  return {
    ...config,
    aiGateways: mockStore.gateways
      .filter((row) => row.organizationId === organizationId)
      .sort((a, b) => a.position - b.position || a.id - b.id)
      .map((row) => ({ ...row })),
  };
}

/** Prisma's `{ increment: 1 }` applies separately. */
function mockWithoutRevision(data: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(data).filter(([field]) => field !== 'revision'),
  );
}

function mockOrgBy(where: Record<string, unknown>): Org | undefined {
  return mockStore.orgs.find(
    (org) =>
      (where.externalId === undefined || org.externalId === where.externalId) &&
      (where.personalOwnerUserId === undefined ||
        org.personalOwnerUserId === where.personalOwnerUserId),
  );
}

jest.mock('@/lib/prisma', () => {
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    $queryRaw: async () => [],
    user: {
      findUnique: async ({ where }: { where: { id: number } }) => ({
        id: where.id,
        email: `u${where.id}@example.test`,
        externalId: `user-${where.id}`,
        isAnonymous: false,
        isServiceAccount: false,
        status: 'ACTIVE',
      }),
    },
    organization: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        const org = mockOrgBy(where);
        return org
          ? {
              id: org.id,
              externalId: org.externalId,
              deletedAt: null,
              users: org.members.filter((member) => member.role === 'OWNER'),
              config: mockConfigWithGateways(org.id),
            }
          : null;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const org = mockOrgBy(where);
        return org ? { config: mockConfigWithGateways(org.id) } : null;
      },
      findMany: async () => [],
    },
    organizationTeam: { findMany: async () => [] },
    organizationUser: {
      findMany: async () => [],
      findUnique: async ({
        where,
      }: {
        where: {
          organizationId_userId: { organizationId: number; userId: number };
        };
      }) => {
        const { organizationId, userId } = where.organizationId_userId;
        return (
          mockStore.orgs
            .find((org) => org.id === organizationId)
            ?.members.find((member) => member.userId === userId) ?? null
        );
      },
      findFirst: async ({
        where,
      }: {
        where: { userId: number; organization: { externalId: string } };
      }) => {
        const org = mockOrgBy({ externalId: where.organization.externalId });
        if (!org?.members.some((member) => member.userId === where.userId))
          return null;
        const member = org.members.find((each) => each.userId === where.userId);
        return {
          organizationId: org.id,
          role: member?.role,
          createdAt: new Date(0),
          cloudAiGatewayKeys: mockStore.keys
            .filter(
              (key) =>
                key.organizationId === org.id && key.userId === where.userId,
            )
            .map((key) => ({ ...key })),
          organization: {
            id: org.id,
            name: `Org ${org.id}`,
            externalId: org.externalId,
            personalOwnerUserId: org.personalOwnerUserId,
            config: mockConfigWithGateways(org.id),
          },
        };
      },
    },
    organizationConfig: {
      findUnique: async ({ where }: { where: { organizationId: number } }) =>
        mockConfigWithGateways(where.organizationId),
      findUniqueOrThrow: async ({
        where,
      }: {
        where: { organizationId: number };
      }) => {
        const config = mockConfigWithGateways(where.organizationId);
        if (!config) throw new Error('missing config');
        return config;
      },
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { organizationId: number };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const current = mockStore.configs.get(where.organizationId);
        mockStore.configs.set(
          where.organizationId,
          current
            ? { ...current, ...update }
            : { externalId: mockConfigId(where.organizationId), ...create },
        );
      },
    },
    aiGateway: {
      create: async ({ data }: { data: Omit<GatewayRow, 'id'> }) => {
        mockStore.gateways.push({ id: mockStore.nextId++, ...data });
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Partial<GatewayRow>;
      }) => {
        const row = mockStore.gateways.find((each) => each.id === where.id);
        if (row) Object.assign(row, data);
      },
      deleteMany: async ({ where }: { where: { id: { in: number[] } } }) => {
        mockStore.gateways = mockStore.gateways.filter(
          (row) => !where.id.in.includes(row.id),
        );
      },
    },
    cloudAiGatewayKey: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: {
          organizationId_userId_gatewayId: {
            organizationId: number;
            userId: number;
            gatewayId: string;
          };
        };
        create: Omit<KeyRow, 'id' | 'revision' | 'lastRejectedAt'>;
        update: Partial<KeyRow> & { revision?: unknown };
      }) => {
        const match = where.organizationId_userId_gatewayId;
        const row = mockStore.keys.find(
          (key) =>
            key.organizationId === match.organizationId &&
            key.userId === match.userId &&
            key.gatewayId === match.gatewayId,
        );
        if (!row) {
          mockStore.keys.push({
            id: mockStore.nextId++,
            revision: 0,
            lastRejectedAt: null,
            ...create,
          });
          return;
        }
        Object.assign(row, mockWithoutRevision(update), {
          revision: row.revision + 1,
        });
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          organizationId: number;
          userId?: number;
          apiKeyEnc?: { not: null };
          gatewayId?: { in: string[] } | { not: string };
        };
        data: Partial<KeyRow> & { revision?: unknown };
      }) => {
        const fields = mockWithoutRevision(data);
        const gateway = where.gatewayId;
        for (const key of mockStore.keys)
          if (
            key.organizationId === where.organizationId &&
            (where.userId === undefined || key.userId === where.userId) &&
            (where.apiKeyEnc === undefined || key.apiKeyEnc !== null) &&
            (gateway === undefined ||
              ('in' in gateway
                ? gateway.in.includes(key.gatewayId)
                : key.gatewayId !== gateway.not))
          )
            Object.assign(key, fields, { revision: key.revision + 1 });
      },
    },
  };
  return { prisma };
});
jest.mock('@/lib/feature-flags/ai-gateway', () => ({
  isCloudAiGatewayEnabled: async () => true,
}));
jest.mock('@/lib/model-gateway/discovery', () => ({
  discoverPublicGateway: async ({ baseUrl }: { baseUrl: string }) => ({
    status: 'connected',
    baseUrl,
    models: [],
  }),
}));
jest.mock('@/lib/teams/team-service', () => ({
  requireMembership: async (userId: number, externalId: string) => {
    const org = mockOrgBy({ externalId });
    const member = org?.members.find((each) => each.userId === userId);
    if (!org || !member) throw new Error('not a member');
    return {
      orgId: org.id,
      orgExternalId: org.externalId,
      isPersonal: org.personalOwnerUserId !== null,
      role: member.role,
    };
  },
  resolveEnforcedSettingsForUser: async () => [],
}));
jest.mock('@/lib/billing/entitlements', () => ({
  resolveOrgEntitlements: async () => ({
    capabilities: mockEntitled ? ['custom_model_gateway'] : [],
  }),
}));
// The rest of buildCanopyAccountResponseForApiUser's dependencies, so the
// golden can read the account response a desktop routes from. A new
// dependency of that builder needs a stub here.
jest.mock('@/lib/feature-flags/model-routing', () => ({
  applyModelRoutingCapability: (capabilities: string[]) => capabilities,
  isModelRoutingEnabledForApiUser: async () => false,
}));
jest.mock('@/lib/feature-flags/memory-sync', () => ({
  applyMemorySyncCapabilities: (capabilities: string[]) => capabilities,
  isMemorySyncEnabledForApiUser: async () => false,
}));
jest.mock('@/lib/feature-flags/model-library', () => ({
  isModelLibraryRequiresPurchaseForApiUser: async () => false,
}));
jest.mock('@/lib/billing/model-library-access', () => ({
  createModelLibraryAccessResolver: () => async () => ({}),
}));
jest.mock('@/lib/memory/config', () => ({
  isMemorySearchAllowed: async () => false,
}));

// eslint-disable-next-line import/first
import {
  AAD_FIELD_SEPARATOR,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
// eslint-disable-next-line import/first
import {
  removeCloudGatewayKey,
  resolveCloudGatewayKey,
  saveCloudGatewayKey,
} from '../cloud-key';
// eslint-disable-next-line import/first
import {
  createAiGateway,
  listAiGateways,
  makeDefaultAiGateway,
  readOrganizationAiGateways,
  removeAiGateway,
  updateAiGateway,
} from '../gateway-list-service';
// eslint-disable-next-line import/first
import { readPersonalAiGateway, updatePersonalAiGateway } from '../service';
// eslint-disable-next-line import/first
import { buildCanopyAccountResponseForApiUser } from '@/lib/canopy-account-response';
// eslint-disable-next-line import/first
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
// eslint-disable-next-line import/first
import { modelGatewayAccountFields } from '@canopy/protocol/canopy-server/org-enforced-parsing';

const PERSONAL = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const URL_A = 'https://gateway.example.com';
const URL_B = 'https://litellm.example.com';
const KEY_A = 'sk-golden-member-a';
const KEY_B = 'sk-golden-member-b';

const model = (id: string, label = id.toUpperCase()) => ({
  id,
  gatewayId: `p/${id}`,
  label,
  harness: 'claude' as const,
  contextWindow: 1000,
  supportedThinkingLevels: [],
  toolSchemaProfile: 'standard' as const,
});

/** An owner with one gateway, stored the way a server before lists left it. */
function seedLegacyOwners(): void {
  mockStore.orgs = [
    {
      id: 10,
      externalId: PERSONAL,
      personalOwnerUserId: 1,
      members: [{ userId: 1, role: 'OWNER' }],
    },
    {
      id: 20,
      externalId: TEAM,
      personalOwnerUserId: null,
      members: [
        { userId: 1, role: 'OWNER' },
        { userId: 2, role: 'MEMBER' },
      ],
    },
  ];
  mockStore.configs = new Map();
  for (const id of [10, 20])
    mockStore.configs.set(id, {
      externalId: mockConfigId(id),
      enforceMemberModelGateway: true,
      modelGatewayDisplayName: null,
      modelGatewayBaseUrl: URL_A,
      modelGatewayKind: null,
      modelGatewayModels: [model(`m${id}`)],
      modelGatewayEnforced: false,
      modelGatewayPromptCachePassthrough: true,
      useModelGatewayInCloudChats: true,
    });
  mockStore.gateways = [];
  mockStore.keys = [];
}

const personal = {
  kind: 'personal',
  expectedOrganizationId: PERSONAL,
} as const;

async function personalList() {
  return listAiGateways({ id: 1 }, { kind: 'personal' });
}

const OWNER_KEY: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'OAUTH_DESKTOP',
  id: 1,
  externalId: '33333333-3333-4333-8333-333333333333',
  name: 'Owner',
  email: 'u1@example.test',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  personalOrganizationId: 10,
  personalOrganizationExternalId: PERSONAL,
  organizationIds: [10],
  organizationTeamIds: [],
  organizationExternalIds: [PERSONAL],
  organizationTeamExternalIds: [],
};

/** The Personal gateways a desktop routes, as it parses the account response. */
async function desktopPersonalRoutes() {
  const response = await buildCanopyAccountResponseForApiUser(OWNER_KEY);
  const parsed = modelGatewayAccountFields(
    JSON.parse(JSON.stringify(response)),
  );
  return parsed.personalModelGateways?.map((route) => route.gatewayId);
}

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = randomBytes(32).toString('base64');
});

describe('cloud chats keys', () => {
  beforeEach(async () => {
    seedLegacyOwners();
    await saveCloudGatewayKey({ id: 1 }, TEAM, KEY_A);
    await saveCloudGatewayKey({ id: 2 }, TEAM, KEY_B);
  });

  it('stores an envelope and decrypts it for the same member and organization', async () => {
    expect(mockStore.keys[0].apiKeyEnc).not.toContain(KEY_A);
    await expect(
      resolveCloudGatewayKey({ userId: 1, organizationId: TEAM }),
    ).resolves.toMatchObject({ ok: true, apiKey: KEY_A, baseUrl: URL_A });
  });

  it('never decrypts a key for another member, another organization, or a swapped row', async () => {
    const [a, b] = mockStore.keys;
    const personalDefault = (await personalList()).gateways[0].gatewayId;
    mockStore.keys = [
      { ...a, organizationId: 10, gatewayId: personalDefault },
      { ...a, id: 98, userId: 2 },
      { ...b, id: 99, userId: 1 },
    ];
    mockStore.orgs[0].members.push({ userId: 2, role: 'MEMBER' });
    for (const target of [
      { userId: 1, organizationId: PERSONAL },
      { userId: 2, organizationId: TEAM },
      { userId: 1, organizationId: TEAM },
    ])
      await expect(resolveCloudGatewayKey(target)).resolves.toEqual({
        ok: false,
        reason: 'decrypt_failed',
      });
  });

  it('binds a key to its gateway and still opens one sealed before gateway lists', async () => {
    const teamDefault = mockStore.keys[0].gatewayId;
    // The same envelope under the organization's other gateway, once that
    // gateway is the default, never decrypts.
    const team = { kind: 'organization', organizationId: TEAM } as const;
    const created = await createAiGateway(
      { id: 1 },
      team,
      (await listAiGateways({ id: 1 }, team)).revision,
      { baseUrl: URL_B, models: [model('t-other')] },
    );
    const other = created.gateways[1].gatewayId;
    const moved = await makeDefaultAiGateway(
      { id: 1 },
      team,
      other,
      created.revision,
    );
    expect(moved.gateways.map((each) => each.gatewayId)).toEqual([
      other,
      teamDefault,
    ]);
    mockStore.keys = [
      { ...mockStore.keys[0], gatewayId: other, baseUrl: URL_B },
    ];
    await expect(
      resolveCloudGatewayKey({ userId: 1, organizationId: TEAM }),
    ).resolves.toEqual({ ok: false, reason: 'decrypt_failed' });

    // A key saved before CAN-10011 keeps its AAD and its key version.
    const legacy = encryptSecret(
      KEY_A,
      ['cloud-ai-gateway-key', '1', '20'].join(AAD_FIELD_SEPARATOR),
    );
    mockStore.keys = [
      {
        ...mockStore.keys[0],
        apiKeyEnc: legacy.envelope,
        keyVersion: legacy.keyVersion,
      },
    ];
    await expect(
      resolveCloudGatewayKey({ userId: 1, organizationId: TEAM }),
    ).resolves.toMatchObject({ ok: true, apiKey: KEY_A, baseUrl: URL_B });
  });
});

it("removes a member's keys for every gateway of the organization", async () => {
  seedLegacyOwners();
  const team = { kind: 'organization', organizationId: TEAM } as const;
  await saveCloudGatewayKey({ id: 1 }, TEAM, KEY_A);
  const list = await createAiGateway(
    { id: 1 },
    team,
    (await listAiGateways({ id: 1 }, team)).revision,
    { baseUrl: URL_B, models: [model('t-other')] },
  );
  await makeDefaultAiGateway(
    { id: 1 },
    team,
    list.gateways[1].gatewayId,
    list.revision,
  );
  await saveCloudGatewayKey({ id: 1 }, TEAM, KEY_B);
  expect(mockStore.keys.filter((key) => key.apiKeyEnc !== null)).toHaveLength(
    2,
  );
  await removeCloudGatewayKey({ id: 1 }, TEAM);
  // The former default's key can't come back when it is the default again.
  expect(mockStore.keys.every((key) => key.apiKeyEnc === null)).toBe(true);
});

describe('AI gateway lists (CAN-10011)', () => {
  beforeEach(() => {
    seedLegacyOwners();
    mockEntitled = true;
  });

  it('reads an existing gateway back unchanged as the only, default gateway', async () => {
    const before = await readPersonalAiGateway({ id: 1 });
    const list = await personalList();
    expect(list.gateways).toEqual([
      expect.objectContaining({
        baseUrl: URL_A,
        models: [model('m10')],
        enabled: true,
        isDefault: true,
      }),
    ]);
    expect(before.gateways).toEqual(list.gateways);
    // A single-gateway save stores the row and keeps the legacy revision.
    const saved = await updatePersonalAiGateway(
      { id: 1 },
      {
        expectedOrganizationId: PERSONAL,
        expectedRevision: before.gateway?.revision ?? '',
        displayName: 'Mine',
      },
    );
    const after = await readPersonalAiGateway({ id: 1 });
    expect(after.gateway?.revision).toBe(saved.gateway.revision);
    expect(after.gateways[0]).toMatchObject({
      gatewayId: list.gateways[0].gatewayId,
      displayName: 'Mine',
    });
  });

  it('offers a second gateway and enforces the list rules', async () => {
    const one = await personalList();
    expect(one.canAddGateway).toBe(true);
    // The cloud agent's organization read offers one too.
    const team = await readOrganizationAiGateways(TEAM);
    expect(team.gateways).toHaveLength(1);
    expect(team.canAddGateway).toBe(true);
    // Model IDs are unique across the owner's gateways, and names too.
    await expect(
      createAiGateway({ id: 1 }, personal, one.revision, {
        baseUrl: URL_B,
        models: [model('m10', 'Other label')],
      }),
    ).rejects.toMatchObject({ details: { code: 'model_id_conflict' } });
    await expect(
      createAiGateway({ id: 1 }, personal, one.revision, {
        baseUrl: URL_B,
        displayName: 'gateway.example.com',
        models: [model('p-two')],
      }),
    ).rejects.toMatchObject({ details: { code: 'gateway_name_taken' } });
    let list = await createAiGateway({ id: 1 }, personal, one.revision, {
      baseUrl: URL_A,
      displayName: 'Same URL',
      models: [model('p-two')],
    });
    expect(list.gateways.map((each) => each.isDefault)).toEqual([true, false]);
    // An older client's save names a model the second gateway owns: refused.
    const legacy = await readPersonalAiGateway({ id: 1 });
    await expect(
      updatePersonalAiGateway(
        { id: 1 },
        {
          expectedOrganizationId: PERSONAL,
          expectedRevision: legacy.gateway?.revision ?? '',
          models: [model('m10'), model('p-two', 'Two')],
        },
      ),
    ).rejects.toMatchObject({ details: { code: 'model_id_conflict' } });
    for (let index = 3; index <= 10; index += 1)
      list = await createAiGateway({ id: 1 }, personal, list.revision, {
        baseUrl: URL_B,
        displayName: `LiteLLM ${index}`,
        models: [model(`p-${index}`)],
      });
    expect(list.gateways).toHaveLength(10);
    expect(list.canAddGateway).toBe(false);
    await expect(
      createAiGateway({ id: 1 }, personal, list.revision, {
        baseUrl: URL_B,
        displayName: 'LiteLLM 11',
        models: [model('p-11')],
      }),
    ).rejects.toMatchObject({ details: { code: 'gateway_limit' } });
  });

  it('makes a gateway the default, promotes the next on switch-off, and mirrors the default', async () => {
    const one = await personalList();
    const [first] = one.gateways;
    let list = await createAiGateway({ id: 1 }, personal, one.revision, {
      baseUrl: URL_B,
      kind: 'litellm',
      models: [model('p-two')],
    });
    list = await createAiGateway({ id: 1 }, personal, list.revision, {
      baseUrl: URL_B,
      displayName: 'Third',
      models: [model('p-three')],
    });
    const [, second, third] = list.gateways;
    list = await makeDefaultAiGateway(
      { id: 1 },
      personal,
      third.gatewayId,
      list.revision,
    );
    // The others keep the order they were added in.
    expect(list.gateways.map((each) => each.gatewayId)).toEqual([
      third.gatewayId,
      first.gatewayId,
      second.gatewayId,
    ]);
    // A desktop routes every gateway in that order, the default first.
    await expect(desktopPersonalRoutes()).resolves.toEqual([
      third.gatewayId,
      first.gatewayId,
      second.gatewayId,
    ]);
    let legacy = await readPersonalAiGateway({ id: 1 });
    expect(legacy.gateway).toMatchObject({
      displayName: 'Third',
      models: [model('p-three')],
      enabled: true,
    });
    // Switching the default off makes the next switched-on one the default.
    list = await updateAiGateway(
      { id: 1 },
      personal,
      third.gatewayId,
      list.gateways[0].revision,
      { enabled: false },
    );
    expect(list.gateways.map((each) => [each.gatewayId, each.enabled])).toEqual(
      [
        [first.gatewayId, true],
        [third.gatewayId, false],
        [second.gatewayId, true],
      ],
    );
    legacy = await readPersonalAiGateway({ id: 1 });
    expect(legacy.gateway?.baseUrl).toBe(URL_A);
    expect(list.gateways[2].kind).toBe('litellm');
    await expect(desktopPersonalRoutes()).resolves.toEqual([
      first.gatewayId,
      second.gatewayId,
    ]);
  });

  it('lets an older client clear only the default and its keys', async () => {
    const one = await personalList();
    await updatePersonalAiGateway(
      { id: 1 },
      {
        expectedOrganizationId: PERSONAL,
        expectedRevision:
          (await readPersonalAiGateway({ id: 1 })).gateway?.revision ?? '',
        onlyThisGateway: true,
      },
    );
    const created = await createAiGateway(
      { id: 1 },
      personal,
      (await personalList()).revision,
      { baseUrl: URL_B, models: [model('p-two')] },
    );
    const second = created.gateways[1].gatewayId;
    await saveCloudGatewayKey({ id: 1 }, PERSONAL, KEY_A);
    mockStore.keys.push({
      ...mockStore.keys[0],
      id: 77,
      gatewayId: second,
      baseUrl: URL_B,
    });
    // The single-gateway editor's Remove.
    const legacy = await readPersonalAiGateway({ id: 1 });
    const cleared = await updatePersonalAiGateway(
      { id: 1 },
      {
        expectedOrganizationId: PERSONAL,
        expectedRevision: legacy.gateway?.revision ?? '',
        enabled: false,
        onlyThisGateway: false,
        baseUrl: null,
        models: [],
        displayName: null,
      },
    );
    expect(cleared.gateways.map((each) => each.gatewayId)).toEqual([second]);
    expect(cleared.gateway).toMatchObject({
      baseUrl: URL_B,
      enabled: true,
      // Owner-level switches stay: the older client knew of one gateway.
      onlyThisGateway: true,
    });
    const keys = mockStore.keys.filter((key) => key.organizationId === 10);
    expect(keys.map((key) => [key.gatewayId, key.apiKeyEnc === null])).toEqual([
      [one.gateways[0].gatewayId, true],
      [second, false],
    ]);
    // Removing the last one clears everything, its keys too.
    const last = await removeAiGateway(
      { id: 1 },
      personal,
      second,
      cleared.gateways[0].revision,
    );
    expect(last.gateways).toEqual([]);
    expect(mockStore.keys.every((key) => key.apiKeyEnc === null)).toBe(true);
    expect((await readPersonalAiGateway({ id: 1 })).gateway).toMatchObject({
      baseUrl: null,
      enabled: false,
      onlyThisGateway: false,
    });
  });

  it('saves a cloud chats key only for the gateway it was entered for', async () => {
    // Two gateways at one URL: the URL alone can't tell the default from the
    // other, so a key entered for the other is refused before any probe.
    const one = await personalList();
    const created = await createAiGateway({ id: 1 }, personal, one.revision, {
      baseUrl: URL_A,
      displayName: 'Same URL',
      models: [model('p-two')],
    });
    const [defaultGateway, other] = created.gateways;
    await expect(
      saveCloudGatewayKey({ id: 1 }, PERSONAL, KEY_A, URL_A, other.gatewayId),
    ).rejects.toMatchObject({
      status: 409,
      details: { code: 'gateway_changed' },
    });
    await expect(
      saveCloudGatewayKey(
        { id: 1 },
        PERSONAL,
        KEY_A,
        URL_A,
        defaultGateway.gatewayId,
      ),
    ).resolves.toBe('saved');
  });

  it('promotes the next gateway when an older client switches the default off', async () => {
    // Decision 13: an older desktop or settings screen knows only the
    // default, and its switch is the default's. Off, the next gateway that's
    // on becomes the default, as a switch-off in the list does.
    const one = await personalList();
    const first = one.gateways[0].gatewayId;
    const created = await createAiGateway({ id: 1 }, personal, one.revision, {
      baseUrl: URL_A,
      displayName: 'Same URL',
      models: [model('p-two')],
    });
    const second = created.gateways[1].gatewayId;
    const legacy = await readPersonalAiGateway({ id: 1 });
    const off = await updatePersonalAiGateway(
      { id: 1 },
      {
        expectedOrganizationId: PERSONAL,
        expectedRevision: legacy.gateway?.revision ?? '',
        enabled: false,
      },
    );
    expect(off.gateways.map((each) => [each.gatewayId, each.enabled])).toEqual([
      [second, true],
      [first, false],
    ]);
    // What older clients see next is the new default, still on.
    expect(off.gateway).toMatchObject({
      displayName: 'Same URL',
      models: [model('p-two')],
      enabled: true,
    });
    expect((await personalList()).gateways[0]).toMatchObject({
      gatewayId: second,
      isDefault: true,
    });
  });

  it("keeps an organization's gateways to its owners and admins and its plan", async () => {
    const team = { kind: 'organization', organizationId: TEAM } as const;
    const list = await listAiGateways({ id: 1 }, team);
    mockStore.orgs[1].members[1].role = 'MEMBER';
    await expect(
      createAiGateway({ id: 2 }, team, list.revision, {
        baseUrl: URL_B,
        models: [model('t-two')],
      }),
    ).rejects.toMatchObject({ status: 403 });
    mockEntitled = false;
    await expect(
      createAiGateway({ id: 1 }, team, list.revision, {
        baseUrl: URL_B,
        models: [model('t-two')],
      }),
    ).rejects.toMatchObject({ status: 403 });
    // Making the current default the default again changes nothing.
    await expect(
      makeDefaultAiGateway(
        { id: 1 },
        team,
        list.gateways[0].gatewayId,
        list.revision,
      ),
    ).resolves.toMatchObject({ revision: list.revision });
    // Taking something away needs no plan: a rename, then switching it off.
    const renamed = await updateAiGateway(
      { id: 1 },
      team,
      list.gateways[0].gatewayId,
      list.gateways[0].revision,
      { displayName: 'Renamed' },
    );
    expect(renamed.gateways[0].displayName).toBe('Renamed');
    const off = await updateAiGateway(
      { id: 1 },
      team,
      renamed.gateways[0].gatewayId,
      renamed.gateways[0].revision,
      { enabled: false },
    );
    expect(off.gateways[0].enabled).toBe(false);
    // While offered, a switched-off gateway may hold no models.
    mockEntitled = true;
    const empty = await updateAiGateway(
      { id: 1 },
      team,
      off.gateways[0].gatewayId,
      off.gateways[0].revision,
      { models: [] },
    );
    expect(empty.gateways[0]).toMatchObject({ enabled: false, models: [] });
  });

  // CAN-10041: the organization settings save. Asking for Offer to members
  // with no gateway left to offer is the configuration's 400, not the plan's
  // 403, and stores nothing.
  it('refuses Offer to members with no gateway left with a 400, before the plan check', async () => {
    // The real team service, which resolves membership from the store
    // itself; the module mock above serves the list service.
    const { updateOrganizationConfig } = jest.requireActual<
      typeof import('@/lib/teams/team-service')
    >('@/lib/teams/team-service');
    mockEntitled = false;
    const stored = (): string =>
      JSON.stringify([[...mockStore.configs], mockStore.gateways]);
    const refusal = {
      status: 400,
      message: 'An enabled AI gateway requires a URL and at least one model.',
    };
    const before = stored();
    // Clearing the only gateway's URL removes it while Offer is asked on.
    await expect(
      updateOrganizationConfig({ id: 1 }, TEAM, {
        enforceMemberModelGateway: true,
        modelGatewayBaseUrl: null,
      }),
    ).rejects.toMatchObject(refusal);
    expect(stored()).toBe(before);
    // An organization with no gateway turning Offer on.
    const config = mockStore.configs.get(20);
    if (config)
      Object.assign(config, {
        enforceMemberModelGateway: false,
        modelGatewayBaseUrl: null,
        modelGatewayModels: [],
      });
    const empty = stored();
    await expect(
      updateOrganizationConfig({ id: 1 }, TEAM, {
        enforceMemberModelGateway: true,
      }),
    ).rejects.toMatchObject(refusal);
    expect(stored()).toBe(empty);
  });

  it("keeps the default's models when the mirrored models no longer parse", async () => {
    await createAiGateway(
      { id: 1 },
      personal,
      (await personalList()).revision,
      {
        baseUrl: URL_B,
        models: [model('p-two')],
      },
    );
    const config = mockStore.configs.get(10);
    if (config) config.modelGatewayModels = 'not models';
    expect((await personalList()).gateways[0].models).toEqual([model('m10')]);
  });

  it('keeps the default when a stored row no longer parses', async () => {
    const one = await personalList();
    const list = await createAiGateway({ id: 1 }, personal, one.revision, {
      baseUrl: URL_B,
      models: [model('p-two')],
    });
    // A corrupt default row and an older server's clear of the default: the
    // second gateway, not a shifted one, is what remains.
    mockStore.gateways[0].models = 'not models';
    const config = mockStore.configs.get(10);
    if (config) config.modelGatewayBaseUrl = null;
    expect((await personalList()).gateways.map((g) => g.gatewayId)).toEqual([
      list.gateways[1].gatewayId,
    ]);
  });
});
