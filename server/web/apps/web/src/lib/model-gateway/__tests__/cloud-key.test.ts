import { randomBytes } from 'node:crypto';

type Row = Record<string, unknown>;
interface GatewayRow extends Row {
  id: number;
  organizationId: number;
  position: number;
}
interface KeyRow extends Row {
  id: number;
  organizationId: number;
  userId: number;
  gatewayId: string;
  apiKeyEnc: string | null;
  revision: number;
}
interface Org {
  id: number;
  externalId: string;
  personalOwnerUserId: number | null;
  members: { userId: number; role: string }[];
}
interface World {
  orgs: Org[];
  configs: Map<number, Row>;
  gateways: GatewayRow[];
  keys: KeyRow[];
  entitled: boolean;
  nextId: number;
}
let world: World;

const PERSONAL = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const URL_A = 'https://gateway.example.com';
const URL_B = 'https://litellm.example.com';
const KEY_A = 'sk-golden-member-a';
const KEY_B = 'sk-golden-member-b';

function orgRow(where: Row) {
  const org = world.orgs.find(
    (each) =>
      each.externalId === where.externalId ||
      each.personalOwnerUserId === where.personalOwnerUserId,
  );
  return org
    ? {
        ...org,
        name: `Org ${org.id}`,
        deletedAt: null,
        users: org.members.filter((member) => member.role === 'OWNER'),
        config: configRow(org.id),
      }
    : null;
}
function configRow(organizationId: number) {
  const config = world.configs.get(organizationId);
  return config
    ? {
        ...config,
        aiGateways: world.gateways
          .filter((row) => row.organizationId === organizationId)
          .sort((a, b) => a.position - b.position)
          .map((row) => ({ ...row })),
      }
    : null;
}
function patchKey(key: KeyRow, data: Row): void {
  Object.assign(key, data, { revision: key.revision + 1 });
}

jest.mock('@/lib/prisma', () => {
  const organization = {
    findUnique: async ({ where }: { where: Row }) => orgRow(where),
    findFirst: async ({ where }: { where: Row }) => orgRow(where),
    findMany: async () => [],
  };
  const readConfig = async ({ where }: { where: { organizationId: number } }) =>
    configRow(where.organizationId);
  const prisma = {
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(prisma),
    $queryRaw: async () => [],
    organization,
    organizationTeam: { findMany: async () => [] },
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
    organizationUser: {
      findMany: async () => [],
      findUnique: async ({
        where: { organizationId_userId: id },
      }: {
        where: {
          organizationId_userId: { organizationId: number; userId: number };
        };
      }) =>
        world.orgs
          .find((org) => org.id === id.organizationId)
          ?.members.find((member) => member.userId === id.userId) ?? null,
      findFirst: async ({
        where,
      }: {
        where: { userId: number; organization: Row };
      }) => {
        const org = orgRow(where.organization);
        const member = org?.members.find(
          (each) => each.userId === where.userId,
        );
        if (!org || !member) return null;
        return {
          organizationId: org.id,
          role: member.role,
          createdAt: new Date(0),
          organization: org,
          cloudAiGatewayKeys: world.keys
            .filter(
              (key) =>
                key.organizationId === org.id && key.userId === where.userId,
            )
            .map((key) => ({ ...key })),
        };
      },
    },
    organizationConfig: {
      findUnique: readConfig,
      findUniqueOrThrow: readConfig,
      upsert: async ({
        where: { organizationId: id },
        update,
      }: {
        where: { organizationId: number };
        update: Row;
      }) => world.configs.set(id, { ...world.configs.get(id), ...update }),
    },
    aiGateway: {
      create: async ({ data }: { data: Omit<GatewayRow, 'id'> }) =>
        world.gateways.push({
          organizationId: 0,
          position: 0,
          ...data,
          id: world.nextId++,
        }),
      update: async ({ where, data }: { where: { id: number }; data: Row }) =>
        Object.assign(
          world.gateways.find((row) => row.id === where.id) ?? {},
          data,
        ),
      deleteMany: async ({ where }: { where: { id: { in: number[] } } }) => {
        world.gateways = world.gateways.filter(
          (row) => !where.id.in.includes(row.id),
        );
      },
    },
    cloudAiGatewayKey: {
      upsert: async ({
        where: { organizationId_userId_gatewayId: id },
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
        create: Row & { apiKeyEnc: string | null };
        update: Row;
      }) => {
        const key = world.keys.find(
          (each) =>
            each.organizationId === id.organizationId &&
            each.userId === id.userId &&
            each.gatewayId === id.gatewayId,
        );
        if (key) patchKey(key, update);
        else
          world.keys.push({
            ...create,
            ...id,
            id: world.nextId++,
            revision: 0,
          });
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          organizationId: number;
          userId?: number;
          gatewayId?: { in: string[] } | { not: string };
        };
        data: Row;
      }) => {
        const { gatewayId: gateway } = where;
        for (const key of world.keys)
          if (
            key.organizationId === where.organizationId &&
            (where.userId ?? key.userId) === key.userId &&
            (gateway === undefined ||
              ('in' in gateway
                ? gateway.in.includes(key.gatewayId)
                : key.gatewayId !== gateway.not))
          )
            patchKey(key, data);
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
    const org = orgRow({ externalId });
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
    capabilities: world.entitled ? ['custom_model_gateway'] : [],
  }),
}));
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

import { modelGatewayAccountFields } from '@canopy/protocol/canopy-server/org-enforced-parsing';
import { buildCanopyAccountResponseForApiUser } from '@/lib/canopy-account-response';
import {
  AAD_FIELD_SEPARATOR,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import {
  removeCloudGatewayKey,
  resolveCloudGatewayKey,
  saveCloudGatewayKey,
} from '../cloud-key';
import {
  createAiGateway,
  listAiGateways,
  makeDefaultAiGateway,
  readOrganizationAiGateways,
  removeAiGateway,
  updateAiGateway,
  type AiGatewayListScope,
} from '../gateway-list-service';
import { readPersonalAiGateway, updatePersonalAiGateway } from '../service';

const OWNER = { id: 1 };
const MEMBER = { id: 2 };
const personal = {
  kind: 'personal',
  expectedOrganizationId: PERSONAL,
} as const;
const team = { kind: 'organization', organizationId: TEAM } as const;
const model = (id: string, label = id) => ({
  id,
  gatewayId: `p/${id}`,
  label,
  harness: 'claude' as const,
  contextWindow: 1000,
  supportedThinkingLevels: [],
  toolSchemaProfile: 'standard' as const,
});
const add = async (
  scope: AiGatewayListScope,
  modelId: string,
  over: object = {},
  user = OWNER,
) =>
  createAiGateway(user, scope, (await listAiGateways(OWNER, scope)).revision, {
    baseUrl: URL_B,
    models: [model(modelId)],
    ...over,
  });
const refused = (code: string) => ({ details: { code } });
const states = (list: {
  gateways: readonly { gatewayId: string; enabled: boolean }[];
}) => list.gateways.map((each) => [each.gatewayId, each.enabled]);
const olderClientSaves = async (
  patch: Omit<
    Parameters<typeof updatePersonalAiGateway>[1],
    'expectedOrganizationId' | 'expectedRevision'
  >,
) => {
  const { gateway } = await readPersonalAiGateway(OWNER);
  return updatePersonalAiGateway(OWNER, {
    expectedOrganizationId: PERSONAL,
    expectedRevision: gateway?.revision ?? '',
    ...patch,
  });
};
const desktopRoutes = async () => {
  const response = await buildCanopyAccountResponseForApiUser({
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
  });
  return modelGatewayAccountFields(
    JSON.parse(JSON.stringify(response)),
  ).personalModelGateways?.map((route) => route.gatewayId);
};
const openTeamKey = (user = OWNER, organizationId = TEAM) =>
  resolveCloudGatewayKey({ userId: user.id, organizationId });

beforeEach(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = randomBytes(32).toString('base64');
  const owner = { userId: 1, role: 'OWNER' };
  world = {
    orgs: [
      {
        id: 10,
        externalId: PERSONAL,
        personalOwnerUserId: 1,
        members: [owner],
      },
      {
        id: 20,
        externalId: TEAM,
        personalOwnerUserId: null,
        members: [owner, { userId: 2, role: 'MEMBER' }],
      },
    ],
    configs: new Map(
      [10, 20].map((id) => [
        id,
        {
          externalId: `00000000-0000-4000-8000-0000000000${id}`,
          enforceMemberModelGateway: true,
          modelGatewayDisplayName: null,
          modelGatewayBaseUrl: URL_A,
          modelGatewayKind: null,
          modelGatewayModels: [model(`m${id}`)],
          modelGatewayEnforced: false,
          modelGatewayPromptCachePassthrough: true,
          useModelGatewayInCloudChats: true,
        },
      ]),
    ),
    gateways: [],
    keys: [],
    entitled: true,
    nextId: 1,
  };
});

describe('a cloud chats key', () => {
  it('is stored sealed and opens only for its own member and organization', async () => {
    await saveCloudGatewayKey(OWNER, TEAM, KEY_A);
    await saveCloudGatewayKey(MEMBER, TEAM, KEY_B);
    const [a, b] = world.keys;
    expect(a.apiKeyEnc).not.toContain(KEY_A);
    expect(await openTeamKey()).toMatchObject({
      ok: true,
      apiKey: KEY_A,
      baseUrl: URL_A,
    });
    const [mine] = (await listAiGateways(OWNER, personal)).gateways;
    world.keys = [
      { ...a, organizationId: 10, gatewayId: mine.gatewayId },
      { ...a, userId: 2 },
      { ...b, userId: 1 },
    ];
    for (const opening of [
      openTeamKey(OWNER, PERSONAL),
      openTeamKey(MEMBER),
      openTeamKey(OWNER),
    ])
      expect(await opening).toEqual({ ok: false, reason: 'decrypt_failed' });
  });

  it('opens only for its own gateway, except one sealed before gateway lists', async () => {
    await saveCloudGatewayKey(OWNER, TEAM, KEY_A);
    const list = await add(team, 't-other');
    const other = list.gateways[1].gatewayId;
    await makeDefaultAiGateway(OWNER, team, other, list.revision);
    Object.assign(world.keys[0], { gatewayId: other, baseUrl: URL_B });
    expect(await openTeamKey()).toEqual({
      ok: false,
      reason: 'decrypt_failed',
    });
    const { envelope, keyVersion } = encryptSecret(
      KEY_A,
      ['cloud-ai-gateway-key', '1', '20'].join(AAD_FIELD_SEPARATOR),
    );
    Object.assign(world.keys[0], { apiKeyEnc: envelope, keyVersion });
    expect(await openTeamKey()).toMatchObject({ ok: true, apiKey: KEY_A });
  });

  it('is saved only for the gateway it was typed for', async () => {
    const { gateways } = await add(personal, 'p-two', {
      baseUrl: URL_A,
      displayName: 'Same URL',
    });
    const save = (index: number) =>
      saveCloudGatewayKey(
        OWNER,
        PERSONAL,
        KEY_A,
        URL_A,
        gateways[index].gatewayId,
      );
    await expect(save(1)).rejects.toMatchObject(refused('gateway_changed'));
    expect(world.keys).toEqual([]);
    expect(await save(0)).toBe('saved');
  });

  it("is removed for every gateway of the organization, leaving other members'", async () => {
    await saveCloudGatewayKey(OWNER, TEAM, KEY_A);
    await saveCloudGatewayKey(MEMBER, TEAM, KEY_B);
    const list = await add(team, 't-other');
    const other = list.gateways[1].gatewayId;
    await makeDefaultAiGateway(OWNER, team, other, list.revision);
    await saveCloudGatewayKey(OWNER, TEAM, KEY_B);
    await removeCloudGatewayKey(OWNER, TEAM);
    expect(
      world.keys.map((key) => [key.userId, key.apiKeyEnc === null]),
    ).toEqual([
      [1, true],
      [2, false],
      [1, true],
    ]);
  });
});

describe('the AI gateway list', () => {
  it('starts with the gateway saved before lists, which an older client can still edit', async () => {
    const { gateways } = await listAiGateways(OWNER, personal);
    expect(gateways).toEqual([
      expect.objectContaining({
        baseUrl: URL_A,
        models: [model('m10')],
        enabled: true,
        isDefault: true,
      }),
    ]);
    const saved = await olderClientSaves({ displayName: 'Mine' });
    const after = await readPersonalAiGateway(OWNER);
    expect(after.gateway?.revision).toBe(saved.gateway.revision);
    expect(after.gateways[0]).toMatchObject({
      gatewayId: gateways[0].gatewayId,
      displayName: 'Mine',
    });
  });

  it('takes ten gateways, each with its own name and model ids', async () => {
    expect(await readOrganizationAiGateways(TEAM)).toMatchObject({
      gateways: [{ baseUrl: URL_A }],
      canAddGateway: true,
    });
    await expect(add(personal, 'm10')).rejects.toMatchObject(
      refused('model_id_conflict'),
    );
    await expect(
      add(personal, 'p-2', { displayName: 'gateway.example.com' }),
    ).rejects.toMatchObject(refused('gateway_name_taken'));
    for (let index = 2; index <= 10; index += 1) {
      const list = await add(personal, `p-${index}`, {
        baseUrl: URL_A,
        displayName: `Gateway ${index}`,
      });
      expect(list.gateways).toHaveLength(index);
      expect(list.canAddGateway).toBe(index < 10);
    }
    await expect(
      add(personal, 'p-11', { displayName: 'Gateway 11' }),
    ).rejects.toMatchObject(refused('gateway_limit'));
    await expect(
      olderClientSaves({ models: [model('m10'), model('p-2')] }),
    ).rejects.toMatchObject(refused('model_id_conflict'));
  });

  it('gives older clients and desktops the chosen default, and the next one once it is switched off', async () => {
    await add(personal, 'p-two', { kind: 'litellm' });
    let list = await add(personal, 'p-three', { displayName: 'Third' });
    const [first, second, third] = list.gateways.map((each) => each.gatewayId);
    list = await makeDefaultAiGateway(OWNER, personal, third, list.revision);
    const order = [third, first, second];
    expect(list.gateways.map((each) => each.gatewayId)).toEqual(order);
    expect(await desktopRoutes()).toEqual(order);
    expect((await readPersonalAiGateway(OWNER)).gateway).toMatchObject({
      displayName: 'Third',
      models: [model('p-three')],
      enabled: true,
    });
    list = await updateAiGateway(
      OWNER,
      personal,
      third,
      list.gateways[0].revision,
      { enabled: false },
    );
    expect(states(list)).toEqual([
      [first, true],
      [third, false],
      [second, true],
    ]);
    expect(list.gateways[2].kind).toBe('litellm');
    expect(await desktopRoutes()).toEqual([first, second]);

    const off = await olderClientSaves({ enabled: false });
    expect(states(off)).toEqual([
      [second, true],
      [first, false],
      [third, false],
    ]);
    expect(off.gateway).toMatchObject({
      models: [model('p-two')],
      enabled: true,
    });
  });

  it('lets an older client clear only the default gateway and its keys', async () => {
    await olderClientSaves({ onlyThisGateway: true });
    const [first, second] = (await add(personal, 'p-two')).gateways;
    await saveCloudGatewayKey(OWNER, PERSONAL, KEY_A);
    world.keys.push({ ...world.keys[0], gatewayId: second.gatewayId });
    const cleared = await olderClientSaves({
      enabled: false,
      onlyThisGateway: false,
      baseUrl: null,
      models: [],
      displayName: null,
    });
    expect(states(cleared)).toEqual([[second.gatewayId, true]]);
    expect(cleared.gateway).toMatchObject({
      baseUrl: URL_B,
      enabled: true,
      onlyThisGateway: true,
    });
    const keys = () =>
      world.keys.map((key) => [key.gatewayId, key.apiKeyEnc === null]);
    expect(keys()).toEqual([
      [first.gatewayId, true],
      [second.gatewayId, false],
    ]);
    const last = await removeAiGateway(
      OWNER,
      personal,
      second.gatewayId,
      cleared.gateways[0].revision,
    );
    expect(last.gateways).toEqual([]);
    expect(keys()[1]).toEqual([second.gatewayId, true]);
    expect((await readPersonalAiGateway(OWNER)).gateway).toMatchObject({
      baseUrl: null,
      enabled: false,
      onlyThisGateway: false,
    });
  });

  it("lets only a team's owner or admin add a gateway, on a plan that has them, but always rename or switch off", async () => {
    await expect(add(team, 't-two', {}, MEMBER)).rejects.toMatchObject({
      status: 403,
    });
    world.entitled = false;
    await expect(add(team, 't-two')).rejects.toMatchObject({ status: 403 });
    let list = await listAiGateways(OWNER, team);
    const [{ gatewayId }] = list.gateways;
    expect(
      await makeDefaultAiGateway(OWNER, team, gatewayId, list.revision),
    ).toMatchObject({ revision: list.revision });
    for (const patch of [
      { displayName: 'Renamed' },
      { enabled: false },
      { models: [] },
    ]) {
      const [{ revision }] = list.gateways;
      list = await updateAiGateway(OWNER, team, gatewayId, revision, patch);
      expect(list.gateways[0]).toMatchObject(patch);
    }
  });

  it('says an offered gateway needs a URL and a model, whatever the plan, and changes nothing', async () => {
    const { updateOrganizationConfig } = jest.requireActual<
      typeof import('@/lib/teams/team-service')
    >('@/lib/teams/team-service');
    world.entitled = false;
    const offer = async (patch: object) => {
      const before = structuredClone(world);
      await expect(
        updateOrganizationConfig(OWNER, TEAM, {
          enforceMemberModelGateway: true,
          ...patch,
        }),
      ).rejects.toMatchObject({
        status: 400,
        message: 'An enabled AI gateway requires a URL and at least one model.',
      });
      expect(world).toEqual(before);
    };
    await offer({ modelGatewayBaseUrl: null });
    Object.assign(world.configs.get(20) ?? {}, {
      enforceMemberModelGateway: false,
      modelGatewayBaseUrl: null,
      modelGatewayModels: [],
    });
    await offer({});
  });

  it('survives damaged stored models, in the copy for older clients or in the list', async () => {
    const list = await add(personal, 'p-two');
    const config = world.configs.get(10) ?? {};
    config.modelGatewayModels = 'not models';
    const read = async () => (await listAiGateways(OWNER, personal)).gateways;
    expect((await read())[0].models).toEqual([model('m10')]);
    world.gateways[0].models = 'not models';
    config.modelGatewayBaseUrl = null;
    expect((await read()).map((each) => each.gatewayId)).toEqual([
      list.gateways[1].gatewayId,
    ]);
  });
});
