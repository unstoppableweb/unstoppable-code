import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import type { CloudAccountAuthorityRead } from '../../cloud-account/authority';
import {
  readCloudAccountRecord,
  type CloudAccountRecord,
} from '../../cloud-account/record';
import type { ModelGatewayCustody } from '../../vault/model-gateway-custody';
import {
  LOOPBACK_BROKER_SECRET_ENV,
  LOOPBACK_BROKER_SECRET_HEADER,
} from '../broker-routes';
import type {
  DaemonGatewayRouteQuery,
  DaemonGatewayRouteRead,
} from '../gateway-broker';
import {
  daemonGatewayClaudeChildValues,
  daemonGatewayCodexChildValues,
  daemonGatewayRouteModels,
} from '../gateway-child-env';
import {
  daemonGatewayRequirementForOwner,
  daemonModelGatewayAccount,
  isDaemonGatewayModelUsableByOwner,
  listDaemonGatewayModels,
  resolveDaemonGatewayModel,
  resolveDaemonModelGatewayIndex,
  type DaemonGatewayModel,
  type DaemonModelGatewayIndex,
} from '../gateway-index';
import {
  createDaemonGatewayRouteAuthority,
  type DaemonGatewayDeviceUseReader,
} from '../gateway-route-authority';

const ACCOUNT_ID = 'acct-gateway-index';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '55555555-5555-4555-8555-555555555555';
const PERSONAL = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';
const LITELLM = '44444444-4444-4444-8444-444444444444';
const BOB = '66666666-6666-4666-8666-666666666666';
const PERSONAL_GATEWAY = '77777777-7777-4777-8777-777777777777';
const B_GATEWAY = '88888888-8888-4888-8888-888888888888';
const A_URL = 'https://a.example.test';
const BOB_URL = 'https://bob.example.test';
const PERSONAL_URL = 'https://personal.example.test';
const DEVICE_HOST = 'https://device.example.test';

const OPUS = 'anthropic/claude-opus-5.5';
const OPUS_OLD = 'anthropic/claude-opus-4.7';
const SONNET = 'anthropic/claude-sonnet-5';
const HAIKU = 'anthropic/claude-haiku-5';
const GPT = 'openai/gpt-6';

const model = (
  id: string,
  gatewayId: string,
  harness: 'claude' | 'codex' = 'claude',
): PersonalAiGatewayConfig['models'][number] => ({
  id,
  gatewayId,
  label: id,
  harness,
  contextWindow: 200_000,
  supportedThinkingLevels: [],
  toolSchemaProfile: 'standard',
});

type Entry = Record<string, unknown>;

const gateway = (
  gatewayId: string,
  baseUrl: string,
  models: readonly ReturnType<typeof model>[],
  extra: Entry = {},
): Entry => ({
  kind: 'model-gateway',
  gatewayId,
  baseUrl,
  models,
  enforced: true,
  promptCachePassthrough: false,
  ...extra,
});

const reviewed = (ids: string[], blocked: string[] = []): Entry => ({
  kind: 'model-policy',
  reviewedModelIds: ids,
  blockedModelIds: blocked,
});

const setting = (organizationId: string, ...policies: Entry[]): Entry => ({
  organizationId,
  organizationName: 'Organization',
  policies,
});

const UNREADABLE = { kind: 'model-gateway', baseUrl: 'http://insecure.test' };
const LITELLM_GATEWAY = gateway(LITELLM, A_URL, [
  model('opus', OPUS),
  model('opus-old', OPUS_OLD),
  model('sonnet', SONNET),
  model('haiku', HAIKU),
  model('gpt', GPT, 'codex'),
  model('ollama-llama', 'llama3'),
]);
const SETTING_A = setting(
  ORG_A,
  LITELLM_GATEWAY,
  gateway(BOB, BOB_URL, [model('bob-opus', 'bob/opus')], {
    gatewayKind: 'ibm-bob',
  }),
  reviewed([]),
);
const SETTINGS = [SETTING_A, setting(ORG_B, reviewed([SONNET]))];

const personalGateway = (enforced: boolean): Entry => ({
  personalModelGateway: gateway(
    PERSONAL_GATEWAY,
    PERSONAL_URL,
    [model('personal-sonnet', SONNET)],
    { organizationId: PERSONAL, enforced, promptCachePassthrough: true },
  ),
});

function account(entry: Entry = {}): CloudAccountRecord {
  const at = '2026-12-01T00:00:00.000Z';
  const record = readCloudAccountRecord({
    apiKey: 'csk_gateway_index',
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: [],
    createdAt: at,
    updatedAt: at,
    account: {
      id: ACCOUNT_ID,
      name: 'Gateway account',
      email: 'gateway@example.test',
      role: 'DEVELOPER',
    },
    personalOrganizationId: PERSONAL,
    organizations: [ORG_A, ORG_B].map((id) => ({
      id,
      name: id,
      role: 'MEMBER',
      createdAt: at,
      updatedAt: at,
    })),
    enforcedSettings: SETTINGS,
    ...entry,
  });
  if (record === null) throw new Error('Invalid test account entry');
  return record;
}

const read = (
  record: CloudAccountRecord | null,
): CloudAccountAuthorityRead => ({
  kind: 'ok',
  record,
  credentialGeneration: 1,
  sessionExpired: false,
});

const signedIn = (entry?: Entry): CloudAccountAuthorityRead => ({
  kind: 'ok',
  record: account(entry),
  credentialGeneration: 1,
  sessionExpired: false,
  provenance: {
    credentialGeneration: 1,
    credential: 'accepted',
    membership: true,
    policy: true,
  },
});
const NO_PERSONAL = { personalOrganizationId: undefined };
const guest = (enforcedSettings: Entry[]): CloudAccountAuthorityRead =>
  read(
    account({
      ...NO_PERSONAL,
      enforcedSettings,
      authMode: 'guest',
      credentialSource: 'guest',
    }),
  );
const SIGNED_OUT = read(null);

type DeviceRead = Awaited<ReturnType<ModelGatewayCustody['readDevice']>>;

const device = (
  overrides: Partial<PersonalAiGatewayConfig> | null = {},
): DeviceRead => ({
  kind: 'ok',
  organizationId: DEVICE,
  gateway: overrides && {
    organizationId: DEVICE,
    displayName: 'Device gateway',
    baseUrl: `${DEVICE_HOST}/v1`,
    models: [model('device-sonnet', SONNET)],
    enabled: true,
    onlyThisGateway: false,
    promptCachePassthrough: true,
    revision: 'r1',
    ...overrides,
  },
  gatewayKind: null,
  revision: 'r1',
  endpointHosts: [],
});

interface World {
  readonly cloud?: CloudAccountAuthorityRead;
  readonly device?: DeviceRead;
  readonly deviceUse?: DaemonGatewayDeviceUseReader | undefined;
}

const optOuts = (...ids: string[]): DaemonGatewayDeviceUseReader => ({
  read: () => Promise.resolve(new Set(ids)),
});

const route = (
  query: DaemonGatewayRouteQuery,
  world: World = {},
): Promise<DaemonGatewayRouteRead> => {
  const { cloud, deviceUse } = { deviceUse: optOuts(), ...world };
  return createDaemonGatewayRouteAuthority({
    cloudAccount: { read: () => Promise.resolve(cloud ?? signedIn()) },
    custody: { readDevice: () => Promise.resolve(world.device ?? device()) },
    ...(deviceUse ? { deviceUse } : {}),
  }).read(query);
};

const ORG_A_OWNER: WorkOwner = { kind: 'organization', organizationId: ORG_A };
const PERSONAL_OWNER: WorkOwner = { kind: 'personal' };

const ofAccount = (
  gatewayOverrides: {
    [Key in 'accountId' | 'organizationId' | 'gatewayId']?: string;
  } = {},
  overrides: Partial<DaemonGatewayRouteQuery> = {},
): DaemonGatewayRouteQuery => ({
  owner: ORG_A_OWNER,
  gateway: {
    kind: 'account',
    accountId: ACCOUNT_ID,
    organizationId: ORG_A,
    gatewayId: LITELLM,
    ...gatewayOverrides,
  },
  baseUrl: A_URL,
  policyScope: 'union',
  ...overrides,
});
const OF_LITELLM = ofAccount();
const OF_BOB = ofAccount({ gatewayId: BOB }, { baseUrl: `${BOB_URL}/v1/` });
const OF_PERSONAL = ofAccount(
  { organizationId: PERSONAL, gatewayId: PERSONAL_GATEWAY },
  { owner: PERSONAL_OWNER, baseUrl: PERSONAL_URL, policyScope: 'owner' },
);
const OF_DEVICE: DaemonGatewayRouteQuery = {
  owner: PERSONAL_OWNER,
  gateway: { kind: 'device', organizationId: DEVICE },
  baseUrl: DEVICE_HOST,
  policyScope: 'union',
};
const ownerScoped = (
  query: DaemonGatewayRouteQuery,
): DaemonGatewayRouteQuery => ({ ...query, policyScope: 'owner' });

const governed = (id: string, organizationId = ORG_A): string =>
  `${id}@${organizationId}`;

const indexOf = (entry?: Entry): DaemonModelGatewayIndex =>
  resolveDaemonModelGatewayIndex(daemonModelGatewayAccount(account(entry)));

function bound(
  index: DaemonModelGatewayIndex,
  modelId: string,
): DaemonGatewayModel {
  const resolved = resolveDaemonGatewayModel(index, modelId);
  if (resolved === undefined) throw new Error(`No gateway model ${modelId}`);
  return resolved;
}

const settings = (...enforcedSettings: Entry[]): World => ({
  cloud: signedIn({ enforcedSettings }),
});
const signedOut = { cloud: SIGNED_OUT };
const inactive: World = { cloud: { kind: 'inactive' } };
const optional = { cloud: signedIn(personalGateway(false)) };
const enforced = { cloud: signedIn(personalGateway(true)) };
const noPersonal = { cloud: signedIn(NO_PERSONAL) };
const optedOut = { deviceUse: optOuts(PERSONAL) };
const optOutsUnknown = { deviceUse: undefined };
const optOutsFail = {
  deviceUse: {
    read: (): Promise<never> => Promise.reject(new Error('stopped')),
  },
};
const PERSONAL_UNKNOWN = { personalModelGatewayEnforcementUnavailable: true };
const ORG_B_OWNER: WorkOwner = { kind: 'organization', organizationId: ORG_B };

type RouteRow = [string, DaemonGatewayRouteQuery, World?];

const ROUTED: RouteRow[] = [
  ["an organization's gateway", OF_LITELLM],
  ["an organization's second gateway", OF_BOB],
  ['an opt-out for Personal work', OF_LITELLM, { ...optional, ...optedOut }],
  ['the Personal gateway', OF_PERSONAL, optional],
  ['enforced over an opt-out', OF_PERSONAL, { ...enforced, ...optedOut }],
  ['enforced, unknown', OF_PERSONAL, { ...enforced, ...optOutsUnknown }],
  ['a signed-out device', OF_DEVICE, signedOut],
  ['a device with no active account', OF_DEVICE, inactive],
];

const REFUSED: Record<string, RouteRow[]> = {
  'endpoint-changed': [
    ['moved', ofAccount({}, { baseUrl: 'https://moved.example.test' })],
  ],
  'account-changed': [
    ['another account', ofAccount({ accountId: 'acct-other' })],
    ['signed out', OF_LITELLM, signedOut],
    ['no active account', OF_LITELLM, inactive],
  ],
  'opted-out': [['', OF_PERSONAL, { ...optional, ...optedOut }]],
  'opt-outs-unknown': [
    ['no reader', OF_PERSONAL, { ...optional, ...optOutsUnknown }],
    ['a failing reader', OF_PERSONAL, { ...optional, ...optOutsFail }],
  ],
  'gateway-unavailable': [
    ['no such gateway', ofAccount({ gatewayId: B_GATEWAY })],
    ["another organization's work", ofAccount({}, { owner: ORG_B_OWNER })],
    ['Personal work', ofAccount({}, { owner: PERSONAL_OWNER })],
    [
      'an unreadable account',
      OF_LITELLM,
      { cloud: { kind: 'unavailable', reason: 'busy' } },
    ],
    [
      'an unreadable rule',
      OF_LITELLM,
      settings(setting(ORG_A, LITELLM_GATEWAY, UNREADABLE)),
    ],
    [
      "another organization's unreadable rule",
      OF_LITELLM,
      settings(SETTING_A, setting(ORG_B, UNREADABLE)),
    ],
    [
      'an unreadable Personal gateway',
      OF_PERSONAL,
      {
        cloud: signedIn({
          personalModelGateway: { ...UNREADABLE, organizationId: PERSONAL },
        }),
      },
    ],
    [
      'an unknown Personal rule',
      OF_PERSONAL,
      { cloud: signedIn({ ...personalGateway(true), ...PERSONAL_UNKNOWN }) },
    ],
    [
      'an unknown Personal rule without a saved gateway',
      OF_PERSONAL,
      { cloud: signedIn(PERSONAL_UNKNOWN) },
    ],
    [
      'an unknown Personal rule on this device',
      OF_DEVICE,
      { cloud: signedIn({ ...NO_PERSONAL, ...PERSONAL_UNKNOWN }) },
    ],
    ['a device whose account has a Personal organization', OF_DEVICE],
    ['off', OF_DEVICE, { ...signedOut, device: device({ enabled: false }) }],
    ['none saved', OF_DEVICE, { ...signedOut, device: device(null) }],
    ['not served', OF_DEVICE, { ...signedOut, device: { kind: 'notServed' } }],
    [
      'an unreadable device',
      OF_DEVICE,
      { ...signedOut, device: { kind: 'storageUnavailable' } },
    ],
    [
      "another owner's device gateway",
      { ...OF_DEVICE, gateway: { kind: 'device', organizationId: ORG_A } },
      signedOut,
    ],
    [
      "an organization's work on a device gateway",
      { ...OF_DEVICE, owner: ORG_A_OWNER },
      signedOut,
    ],
  ],
};

type ModelRow = [string, DaemonGatewayRouteQuery, string, string, World?];

const remapped = settings(
  setting(
    ORG_A,
    gateway(LITELLM, A_URL, [model('opus', SONNET)]),
    reviewed([]),
  ),
  setting(ORG_B, reviewed([SONNET])),
);
const ownLitellm = ownerScoped(OF_LITELLM);
const DEVICE_SONNET = governed('device-sonnet', DEVICE);
const PERSONAL_SONNET = governed('personal-sonnet', PERSONAL);

const MODELS: Record<'allowed' | 'blocked', ModelRow[]> = {
  allowed: [
    ['reviewed by everyone', OF_LITELLM, governed('sonnet'), SONNET],
    ["the gateway's own organization", ownLitellm, governed('opus'), OPUS],
    ['Bob', ownerScoped(OF_BOB), governed('bob-opus'), 'bob/opus'],
    ['the slug asked for', OF_LITELLM, governed('opus'), SONNET, remapped],
    ['Personal', OF_PERSONAL, PERSONAL_SONNET, SONNET, optional],
    ['a signed-out device', OF_DEVICE, DEVICE_SONNET, SONNET, signedOut],
    [
      'a device under Personal rules only',
      ownerScoped(OF_DEVICE),
      DEVICE_SONNET,
      SONNET,
      noPersonal,
    ],
    [
      'a guest with no model rules',
      OF_DEVICE,
      DEVICE_SONNET,
      SONNET,
      { cloud: guest([]) },
    ],
  ],
  blocked: [
    ['not reviewed elsewhere', OF_LITELLM, governed('opus'), OPUS],
    ['Bob under union policy', OF_BOB, governed('bob-opus'), 'bob/opus'],
    [
      'a team model on this device',
      OF_DEVICE,
      governed('sonnet'),
      SONNET,
      signedOut,
    ],
    [
      'blocked elsewhere',
      OF_LITELLM,
      governed('sonnet'),
      SONNET,
      settings(SETTING_A, setting(ORG_B, reviewed([SONNET], [SONNET]))),
    ],
    [
      'unknown rules',
      OF_LITELLM,
      governed('sonnet'),
      SONNET,
      { cloud: signedIn({ modelPolicyEnforcementUnavailable: true }) },
    ],
    ["the other gateway's", ownLitellm, governed('bob-opus'), 'bob/opus'],
    ["the first gateway's", OF_BOB, governed('sonnet'), SONNET],
    ['a local model', ownLitellm, governed('ollama-llama'), 'llama3'],
    ["another organization's", ownLitellm, governed('sonnet', ORG_B), SONNET],
    ['missing', ownLitellm, governed('missing'), 'missing'],
    ['a bare id', ownLitellm, 'sonnet', SONNET],
    ['a bare slug', ownLitellm, SONNET, SONNET],
    ['remapped since launch', ownLitellm, governed('opus'), OPUS, remapped],
    ['a governed device', OF_DEVICE, DEVICE_SONNET, SONNET, noPersonal],
    [
      'a guest with model rules',
      OF_DEVICE,
      DEVICE_SONNET,
      SONNET,
      { cloud: guest(SETTINGS) },
    ],
  ],
};

export function registerGatewayRouteAuthoritySuite(): void {
  describe('daemon gateway route authority', () => {
    it("routes work to its owner's gateway, and refuses any other route with its reason", async () => {
      expect(
        daemonGatewayRequirementForOwner(
          indexOf({
            enforcedSettings: [setting(ORG_A, LITELLM_GATEWAY, UNREADABLE)],
          }),
          ORG_A_OWNER,
        ),
      ).toEqual({ kind: 'blocked', reason: 'account-unavailable' });
      expect(
        daemonGatewayRequirementForOwner(
          indexOf(PERSONAL_UNKNOWN),
          PERSONAL_OWNER,
        ),
      ).toEqual({ kind: 'blocked', reason: 'organization-unavailable' });

      let reads = 0;
      const deviceUse: DaemonGatewayDeviceUseReader = {
        read: (): Promise<Set<string>> => {
          reads += 1;
          return Promise.resolve(new Set([PERSONAL]));
        },
      };
      for (const [query, world] of [
        [OF_PERSONAL, enforced],
        [OF_LITELLM, optional],
      ] as const)
        expect((await route(query, { ...world, deviceUse })).kind).toBe(
          'routed',
        );
      expect(reads).toBe(0);
      for (const [name, query, world] of ROUTED)
        expect([name, (await route(query, world)).kind]).toEqual([
          name,
          'routed',
        ]);
      for (const [reason, rows] of Object.entries(REFUSED))
        for (const [name, query, world] of rows)
          expect([name, await route(query, world)]).toEqual([
            name,
            { kind: 'refused', reason },
          ]);
    });

    it.each(['allowed', 'blocked'] as const)(
      "answers %s for a gateway's models by what it serves and who governs the work",
      async (expected) => {
        for (const [name, query, id, slug, world] of MODELS[expected]) {
          const answer = await route(query, world);
          if (answer.kind !== 'routed') throw new Error(answer.reason);
          for (const mode of ['admission', 'presentation'] as const)
            expect([name, mode, answer.modelPolicy(id, mode, slug)]).toEqual([
              name,
              mode,
              expected,
            ]);
        }
      },
    );

    it('holds a gateway at every spelling of its endpoint, and refuses any other', async () => {
      const at = (
        baseUrl: string,
        stored: string,
      ): Promise<DaemonGatewayRouteRead> =>
        route(
          { ...OF_DEVICE, baseUrl },
          { cloud: SIGNED_OUT, device: device({ baseUrl: stored }) },
        );
      const spellings = ['', '/', '/v1', '/v1/', '/v1/v1/v1/'].map(
        (path) => ` ${DEVICE_HOST}${path} `,
      );
      for (const stored of [DEVICE_HOST, `${DEVICE_HOST}/v1/v1`]) {
        for (const baseUrl of spellings)
          expect([baseUrl, (await at(baseUrl, stored)).kind]).toEqual([
            baseUrl,
            'routed',
          ]);
        for (const baseUrl of [
          `${DEVICE_HOST}/v2`,
          `${DEVICE_HOST}/v1/moved`,
          `${DEVICE_HOST}:8443`,
          `${DEVICE_HOST}/v1?key=1`,
          'http://device.example.test/v1',
          '',
        ])
          expect([baseUrl, await at(baseUrl, stored)]).toEqual([
            baseUrl,
            { kind: 'refused', reason: 'endpoint-changed' },
          ]);
      }
      for (const suffix of ['', '/v1', '/v1/v1', '/v1/v1/v1/'])
        expect(
          (await route({ ...OF_LITELLM, baseUrl: A_URL + suffix })).kind,
        ).toBe('routed');
      for (const baseUrl of [A_URL + '/v1/moved', 'http://a.example.test/v1'])
        expect(await route({ ...OF_LITELLM, baseUrl })).toEqual({
          kind: 'refused',
          reason: 'endpoint-changed',
        });
      const insecure = 'http://device.example.test';
      expect(await at(insecure, insecure)).toEqual({
        kind: 'refused',
        reason: 'endpoint-changed',
      });
    });

    it('lists each gateway model under its organization, and takes a bare id only while it is unambiguous', () => {
      const index = indexOf({
        enforcedSettings: [
          SETTING_A,
          setting(
            ORG_B,
            gateway(B_GATEWAY, 'https://b.example.test', [
              model('sonnet', 'b/sonnet'),
              model('b-only', 'b/only'),
            ]),
          ),
        ],
      });
      expect(
        listDaemonGatewayModels(index).map(({ modelId }) => modelId),
      ).toEqual([
        governed('opus'),
        governed('opus-old'),
        governed('sonnet'),
        governed('haiku'),
        governed('gpt'),
        governed('bob-opus'),
        governed('sonnet', ORG_B),
        governed('b-only', ORG_B),
      ]);
      expect(bound(index, 'b-only').modelId).toBe(governed('b-only', ORG_B));
      expect(resolveDaemonGatewayModel(index, 'sonnet')).toBeUndefined();
      expect(resolveDaemonGatewayModel(index, 'ollama-llama')).toBeUndefined();
      expect(
        resolveDaemonGatewayModel(index, 'opus', (id) => id === 'opus'),
      ).toBeUndefined();
      for (const [id, owner, usable] of [
        [governed('opus'), ORG_A_OWNER, true],
        [governed('opus'), PERSONAL_OWNER, false],
        [SONNET, PERSONAL_OWNER, true],
      ] as const)
        expect(isDaemonGatewayModelUsableByOwner(index, id, owner)).toBe(
          usable,
        );

      const repeated = indexOf({
        enforcedSettings: [
          setting(
            ORG_A,
            gateway(LITELLM, A_URL, [model('opus', OPUS)]),
            gateway(BOB, BOB_URL, [model('opus', 'bob/opus')]),
          ),
        ],
      });
      expect(bound(repeated, governed('opus')).route.baseUrl).toBe(A_URL);
      expect(resolveDaemonGatewayModel(repeated, 'opus')).toBeUndefined();
    });

    it("gives a Claude child side models only from its own gateway's allowed Claude models", () => {
      const index = indexOf();
      const sideModels = (
        id: string,
        ...refused: string[]
      ): ReturnType<typeof daemonGatewayRouteModels> =>
        daemonGatewayRouteModels({
          index,
          bound: bound(index, governed(id)),
          allowed: (candidate) =>
            !refused.map((x) => governed(x)).includes(candidate),
        });
      const tiers = (haiku: string, sonnet: string, opus: string): object => ({
        ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
        ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet,
        ANTHROPIC_DEFAULT_OPUS_MODEL: opus,
        ANTHROPIC_SMALL_FAST_MODEL: haiku,
      });
      expect(sideModels('sonnet')).toEqual({
        claudeSideModels: tiers(HAIKU, SONNET, OPUS),
        requestModels: {
          [SONNET]: governed('sonnet'),
          [HAIKU]: governed('haiku'),
          [OPUS]: governed('opus'),
        },
      });
      expect(sideModels('sonnet', 'opus', 'haiku')).toEqual({
        claudeSideModels: tiers(SONNET, SONNET, OPUS_OLD),
        requestModels: {
          [SONNET]: governed('sonnet'),
          [OPUS_OLD]: governed('opus-old'),
        },
      });
      expect(sideModels('bob-opus')).toEqual({
        claudeSideModels: tiers('bob/opus', 'bob/opus', 'bob/opus'),
        requestModels: { 'bob/opus': governed('bob-opus') },
      });
      expect(sideModels('gpt')).toEqual({
        requestModels: { [GPT]: governed('gpt') },
      });
    });

    it('gives a child only the loopback route and its secret, never the gateway', () => {
      const index = indexOf(personalGateway(false));
      const child = {
        baseUrl: 'http://127.0.0.1:4100/route',
        authToken: 'loopback-token',
        routeSecret: 'route-secret',
      };
      const sideModels = {
        ANTHROPIC_DEFAULT_HAIKU_MODEL: HAIKU,
        ANTHROPIC_DEFAULT_SONNET_MODEL: SONNET,
        ANTHROPIC_DEFAULT_OPUS_MODEL: OPUS,
        ANTHROPIC_SMALL_FAST_MODEL: HAIKU,
      };
      const claude = (
        modelId: string,
      ): ReturnType<typeof daemonGatewayClaudeChildValues> =>
        daemonGatewayClaudeChildValues({
          child,
          bound: bound(index, modelId),
          sideModels,
        });
      expect(claude(governed('sonnet'))).toEqual({
        env: {
          ANTHROPIC_BASE_URL: child.baseUrl,
          ANTHROPIC_AUTH_TOKEN: child.authToken,
          ANTHROPIC_API_KEY: '',
          CLAUDE_CODE_INLINE_TOOLS: 'false',
          ANTHROPIC_CUSTOM_HEADERS: `${LOOPBACK_BROKER_SECRET_HEADER}: ${child.routeSecret}`,
          ...sideModels,
          DISABLE_PROMPT_CACHING: '1',
        },
      });
      expect(claude(governed('bob-opus')).env).toMatchObject({
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
      });
      expect(
        claude(governed('personal-sonnet', PERSONAL)).env,
      ).not.toHaveProperty('DISABLE_PROMPT_CACHING');
      expect(
        daemonGatewayCodexChildValues({
          child,
          bound: bound(index, governed('gpt')),
        }),
      ).toEqual({
        env: { [LOOPBACK_BROKER_SECRET_ENV]: child.routeSecret },
        codexConfig: {
          model_provider: 'canopy_org_gateway',
          model: GPT,
          model_providers: {
            canopy_org_gateway: {
              name: 'Organization Gateway',
              base_url: child.baseUrl,
              wire_api: 'responses',
              requires_openai_auth: false,
              env_key: LOOPBACK_BROKER_SECRET_ENV,
            },
          },
        },
      });
    });
  });
}
