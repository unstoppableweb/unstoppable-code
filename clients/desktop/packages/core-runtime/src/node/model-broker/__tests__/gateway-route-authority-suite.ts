import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import type { CloudAccountAuthorityRead } from '../../cloud-account/authority';
import { evaluateCloudModelPolicy } from '../../cloud-account/availability';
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

const ACCOUNT_ID = 'acct-gateway-index-10600';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '55555555-5555-4555-8555-555555555555';
const PERSONAL = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';
const LITELLM = '44444444-4444-4444-8444-444444444444';
const BOB = '66666666-6666-4666-8666-666666666666';
const PERSONAL_GATEWAY = '77777777-7777-4777-8777-777777777777';
const A_URL = 'https://a.example.test';
const BOB_URL = 'https://bob.example.test';
const PERSONAL_URL = 'https://personal.example.test';
const DEVICE_URL = 'https://device.example.test/v1';

const OPUS = 'anthropic/claude-opus-5.5';
const OPUS_OLD = 'anthropic/claude-opus-4.7';
const SONNET = 'anthropic/claude-sonnet-5';
const HAIKU = 'anthropic/claude-haiku-5';
const GPT = 'openai/gpt-6';

function model(
  id: string,
  slug: string,
  harness: 'claude' | 'codex' = 'claude',
): Record<string, unknown> {
  return {
    id,
    gatewayId: slug,
    label: id,
    harness,
    contextWindow: 200_000,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'standard',
  };
}

const A_MODELS = [
  model('opus', OPUS),
  model('opus-old', OPUS_OLD),
  model('sonnet', SONNET),
  model('haiku', HAIKU),
  model('gpt', GPT, 'codex'),
  model('ollama-llama', 'llama3'),
];

function gatewayPolicy(
  gatewayId: string,
  baseUrl: string,
  models: readonly Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: 'model-gateway',
    gatewayId,
    baseUrl,
    models,
    enforced: true,
    promptCachePassthrough: false,
    ...extra,
  };
}

const policyRow = (
  reviewed: readonly string[],
  blocked: string[] = [],
): Record<string, unknown> => ({
  kind: 'model-policy',
  reviewedModelIds: reviewed,
  blockedModelIds: blocked,
});

interface AccountOptions {
  readonly accountId?: string;
  readonly personalOrganization?: boolean;
  readonly personalGateway?: { readonly enforced: boolean };
  readonly settings?: readonly Record<string, unknown>[];
  readonly entry?: Record<string, unknown>;
}

function defaultSettings(
  aPolicies: readonly Record<string, unknown>[] = [policyRow([])],
): Record<string, unknown>[] {
  return [
    {
      organizationId: ORG_A,
      organizationName: 'Org A',
      policies: [
        gatewayPolicy(LITELLM, A_URL, A_MODELS),
        gatewayPolicy(BOB, BOB_URL, [model('bob-opus', 'bob/opus')], {
          gatewayKind: 'ibm-bob',
        }),
        ...aPolicies,
      ],
    },
    {
      organizationId: ORG_B,
      organizationName: 'Org B',
      policies: [policyRow([SONNET])],
    },
  ];
}

function account(options: AccountOptions = {}): CloudAccountRecord {
  const personal =
    options.personalGateway === undefined
      ? {}
      : {
          personalModelGateway: {
            kind: 'model-gateway',
            organizationId: PERSONAL,
            gatewayId: PERSONAL_GATEWAY,
            baseUrl: PERSONAL_URL,
            models: [model('personal-sonnet', SONNET)],
            enforced: options.personalGateway.enforced,
            promptCachePassthrough: true,
          },
        };
  const record = readCloudAccountRecord({
    apiKey: 'csk_gateway_index',
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    account: {
      id: options.accountId ?? ACCOUNT_ID,
      name: 'Gateway account',
      email: 'gateway@example.test',
      role: 'DEVELOPER',
    },
    ...(options.personalOrganization === false
      ? {}
      : { personalOrganizationId: PERSONAL }),
    ...personal,
    organizations: [ORG_A, ORG_B].map((id) => ({
      id,
      name: id,
      role: 'MEMBER',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })),
    enforcedSettings: options.settings ?? defaultSettings(),
    ...options.entry,
  });
  if (record === null) throw new Error('Invalid test account entry');
  return record;
}

function verified(
  record: CloudAccountRecord | null,
): CloudAccountAuthorityRead {
  return {
    kind: 'ok',
    record,
    credentialGeneration: 1,
    sessionExpired: false,
    provenance: {
      credentialGeneration: 1,
      credential: 'accepted',
      membership: true,
      policy: true,
    },
  };
}

const deviceConfig = (
  overrides: Partial<PersonalAiGatewayConfig> = {},
): PersonalAiGatewayConfig => ({
  organizationId: DEVICE,
  displayName: 'Device gateway',
  baseUrl: DEVICE_URL,
  models: [
    {
      id: 'device-sonnet',
      gatewayId: SONNET,
      label: 'Device Sonnet',
      harness: 'claude',
      contextWindow: 200_000,
      supportedThinkingLevels: [],
      toolSchemaProfile: 'standard',
    },
  ],
  enabled: true,
  onlyThisGateway: false,
  promptCachePassthrough: true,
  revision: 'r1',
  ...overrides,
});

type DeviceRead = Awaited<ReturnType<ModelGatewayCustody['readDevice']>>;

const deviceRead = (
  gateway: PersonalAiGatewayConfig | null = deviceConfig(),
): DeviceRead => ({
  kind: 'ok',
  organizationId: DEVICE,
  gateway,
  gatewayKind: null,
  revision: 'r1',
  endpointHosts: [],
});

interface World {
  cloud: CloudAccountAuthorityRead;
  device: DeviceRead;
  deviceUse?: DaemonGatewayDeviceUseReader;
}

function read(
  world: World,
  query: DaemonGatewayRouteQuery,
): Promise<DaemonGatewayRouteRead> {
  return createDaemonGatewayRouteAuthority({
    cloudAccount: { read: () => Promise.resolve(world.cloud) },
    custody: { readDevice: () => Promise.resolve(world.device) },
    ...(world.deviceUse ? { deviceUse: world.deviceUse } : {}),
  }).read(query);
}

const optOuts = (...ids: string[]): DaemonGatewayDeviceUseReader => ({
  read: () => Promise.resolve(new Set(ids)),
});

const ORG_A_OWNER: WorkOwner = { kind: 'organization', organizationId: ORG_A };
const PERSONAL_OWNER: WorkOwner = { kind: 'personal' };

const accountQuery = (
  overrides: Partial<DaemonGatewayRouteQuery> & {
    readonly organizationId?: string;
    readonly gatewayId?: string;
  } = {},
): DaemonGatewayRouteQuery => ({
  owner: overrides.owner ?? ORG_A_OWNER,
  gateway: {
    kind: 'account',
    accountId: ACCOUNT_ID,
    organizationId: overrides.organizationId ?? ORG_A,
    gatewayId: overrides.gatewayId ?? LITELLM,
  },
  baseUrl: overrides.baseUrl ?? A_URL,
  policyScope: overrides.policyScope ?? 'union',
});

const personalQuery = (
  overrides: Partial<DaemonGatewayRouteQuery> = {},
): DaemonGatewayRouteQuery =>
  accountQuery({
    owner: PERSONAL_OWNER,
    organizationId: PERSONAL,
    gatewayId: PERSONAL_GATEWAY,
    baseUrl: PERSONAL_URL,
    ...overrides,
  });

const deviceQuery = (
  overrides: Partial<DaemonGatewayRouteQuery> = {},
): DaemonGatewayRouteQuery => ({
  owner: PERSONAL_OWNER,
  gateway: { kind: 'device', organizationId: DEVICE },
  baseUrl: DEVICE_URL,
  policyScope: 'union',
  ...overrides,
});

function routed(
  answer: DaemonGatewayRouteRead,
): Extract<DaemonGatewayRouteRead, { kind: 'routed' }> {
  if (answer.kind !== 'routed')
    throw new Error(`Expected a routed read, got ${answer.reason}`);
  return answer;
}

const governed = (id: string, organizationId = ORG_A): string =>
  `${id}@${organizationId}`;

function indexOf(
  record: CloudAccountRecord | null,
  local: PersonalAiGatewayConfig | null = null,
): DaemonModelGatewayIndex {
  return resolveDaemonModelGatewayIndex(
    record === null ? null : daemonModelGatewayAccount(record),
    local === null
      ? null
      : {
          kind: 'model-gateway',
          organizationId: DEVICE,
          baseUrl: local.baseUrl ?? '',
          models: local.models,
          enforced: local.onlyThisGateway,
          promptCachePassthrough: local.promptCachePassthrough,
        },
  );
}

function bound(
  index: DaemonModelGatewayIndex,
  modelId: string,
): DaemonGatewayModel {
  const resolved = resolveDaemonGatewayModel(index, modelId);
  if (resolved === undefined) throw new Error(`No gateway model ${modelId}`);
  return resolved;
}

export function registerGatewayRouteAuthoritySuite(): void {
  describe('daemon gateway route authority (CAN-10600 G-4a-2)', () => {
    let world: World;
    beforeEach(() => {
      world = {
        cloud: verified(account()),
        device: deviceRead(),
        deviceUse: optOuts(),
      };
    });

    it("routes an organization's own gateway and refuses what main's index no longer routes", async () => {
      expect((await read(world, accountQuery())).kind).toBe('routed');
      expect(
        (
          await read(
            world,
            accountQuery({ gatewayId: BOB, baseUrl: `${BOB_URL}/v1/` }),
          )
        ).kind,
      ).toBe('routed');
      expect(
        await read(
          world,
          accountQuery({ gatewayId: '99999999-9999-4999-8999-999999999999' }),
        ),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      expect(
        await read(
          world,
          accountQuery({ baseUrl: 'https://moved.example.test' }),
        ),
      ).toEqual({ kind: 'refused', reason: 'endpoint-changed' });
      expect(
        await read(
          { ...world, cloud: verified(account({ accountId: 'acct-other' })) },
          accountQuery(),
        ),
      ).toEqual({ kind: 'refused', reason: 'account-changed' });
      expect(
        await read({ ...world, cloud: verified(null) }, accountQuery()),
      ).toEqual({ kind: 'refused', reason: 'account-changed' });
      expect(
        await read({ ...world, cloud: { kind: 'inactive' } }, accountQuery()),
      ).toEqual({ kind: 'refused', reason: 'account-changed' });
      expect(
        await read(
          { ...world, cloud: { kind: 'unavailable', reason: 'busy' } },
          accountQuery(),
        ),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
    });

    it('refuses by the owner rule and the gateway requirement, never routing work to another owner', async () => {
      for (const owner of [
        { kind: 'organization', organizationId: ORG_B } as const,
        PERSONAL_OWNER,
      ])
        expect(await read(world, accountQuery({ owner }))).toEqual({
          kind: 'refused',
          reason: 'gateway-unavailable',
        });
      const unreadable = account({
        settings: [
          {
            organizationId: ORG_A,
            organizationName: 'Org A',
            policies: [
              gatewayPolicy(LITELLM, A_URL, A_MODELS),
              { kind: 'model-gateway', baseUrl: 'http://insecure.test' },
            ],
          },
        ],
      });
      expect(unreadable.modelGatewayEnforcementUnavailable).toBe(true);
      expect(
        await read({ ...world, cloud: verified(unreadable) }, accountQuery()),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      const otherUnreadable = account({
        settings: [
          ...defaultSettings(),
          {
            organizationId: ORG_B,
            organizationName: 'Org B',
            policies: [
              { kind: 'model-gateway', baseUrl: 'http://insecure.test' },
            ],
          },
        ],
      });
      expect(
        await read(
          { ...world, cloud: verified(otherUnreadable) },
          accountQuery(),
        ),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      expect(
        daemonGatewayRequirementForOwner(indexOf(unreadable), ORG_A_OWNER),
      ).toEqual({ kind: 'blocked', reason: 'account-unavailable' });
    });

    it("governs a gateway model by its slug, exempting the gateway's own organization", async () => {
      const union = routed(await read(world, accountQuery()));
      expect(union.modelPolicy(governed('sonnet'), 'admission', SONNET)).toBe(
        'allowed',
      );
      expect(union.modelPolicy(governed('opus'), 'admission', OPUS)).toBe(
        'blocked',
      );
      expect(union.modelPolicy(governed('opus'), 'presentation', OPUS)).toBe(
        'blocked',
      );
      const owner = routed(
        await read(world, accountQuery({ policyScope: 'owner' })),
      );
      expect(owner.modelPolicy(governed('opus'), 'admission', OPUS)).toBe(
        'allowed',
      );
      expect(
        evaluateCloudModelPolicy({
          read: world.cloud,
          owner: ORG_A_OWNER,
          scope: 'owner',
          governedModelId: OPUS,
        }).kind,
      ).toBe('blocked');
      const denied = verified(
        account({
          settings: defaultSettings().map((setting) =>
            setting.organizationId === ORG_B
              ? { ...setting, policies: [policyRow([SONNET], [SONNET])] }
              : setting,
          ),
        }),
      );
      expect(
        routed(
          await read({ ...world, cloud: denied }, accountQuery()),
        ).modelPolicy(governed('sonnet'), 'admission', SONNET),
      ).toBe('blocked');
      const unknown = verified(
        account({ entry: { modelPolicyEnforcementUnavailable: true } }),
      );
      expect(
        routed(
          await read({ ...world, cloud: unknown }, accountQuery()),
        ).modelPolicy(governed('sonnet'), 'admission', SONNET),
      ).toBe('blocked');
    });

    it("refuses a model the route's gateway doesn't serve", async () => {
      const litellm = routed(await read(world, accountQuery()));
      for (const [id, slug] of [
        [governed('bob-opus'), 'bob/opus'],
        ['sonnet', SONNET],
        [governed('ollama-llama'), 'llama3'],
        [governed('sonnet', ORG_B), SONNET],
        [governed('missing'), 'missing'],
        [SONNET, SONNET],
      ] as const)
        expect(litellm.modelPolicy(id, 'admission', slug)).toBe('blocked');
      const bob = routed(
        await read(world, accountQuery({ gatewayId: BOB, baseUrl: BOB_URL })),
      );
      expect(
        bob.modelPolicy(governed('bob-opus'), 'admission', 'bob/opus'),
      ).toBe('blocked');
      expect(
        routed(
          await read(
            world,
            accountQuery({
              gatewayId: BOB,
              baseUrl: BOB_URL,
              policyScope: 'owner',
            }),
          ),
        ).modelPolicy(governed('bob-opus'), 'admission', 'bob/opus'),
      ).toBe('allowed');
      expect(bob.modelPolicy(governed('sonnet'), 'admission', SONNET)).toBe(
        'blocked',
      );
    });

    it('refuses a governed id the catalog remapped away from the slug launch bound', async () => {
      const remapped = verified(
        account({
          settings: defaultSettings().map((setting) =>
            setting.organizationId === ORG_A
              ? {
                  ...setting,
                  policies: [
                    gatewayPolicy(LITELLM, A_URL, [model('opus', SONNET)]),
                    policyRow([]),
                  ],
                }
              : setting,
          ),
        }),
      );
      const route = routed(
        await read({ ...world, cloud: remapped }, accountQuery()),
      );
      expect(route.modelPolicy(governed('opus'), 'admission', OPUS)).toBe(
        'blocked',
      );
      expect(route.modelPolicy(governed('opus'), 'presentation', OPUS)).toBe(
        'blocked',
      );
      const owner = routed(
        await read(
          { ...world, cloud: remapped },
          accountQuery({ policyScope: 'owner' }),
        ),
      );
      expect(owner.modelPolicy(governed('opus'), 'admission', OPUS)).toBe(
        'blocked',
      );
      expect(route.modelPolicy(governed('opus'), 'admission', SONNET)).toBe(
        'allowed',
      );
    });

    it("reads this computer's opt-outs only for an unenforced account Personal gateway, and refuses while they're unknown", async () => {
      const personalWorld = (
        enforced: boolean,
        deviceUse?: DaemonGatewayDeviceUseReader,
      ): World => ({
        cloud: verified(account({ personalGateway: { enforced } })),
        device: deviceRead(),
        ...(deviceUse ? { deviceUse } : {}),
      });
      expect(
        (await read(personalWorld(false, optOuts()), personalQuery())).kind,
      ).toBe('routed');
      expect(
        await read(personalWorld(false, optOuts(PERSONAL)), personalQuery()),
      ).toEqual({ kind: 'refused', reason: 'opted-out' });
      expect(await read(personalWorld(false), personalQuery())).toEqual({
        kind: 'refused',
        reason: 'opt-outs-unknown',
      });
      const failing: DaemonGatewayDeviceUseReader = {
        read: () => Promise.reject(new Error('stopped')),
      };
      expect(
        await read(personalWorld(false, failing), personalQuery()),
      ).toEqual({ kind: 'refused', reason: 'opt-outs-unknown' });
      let reads = 0;
      const counted: DaemonGatewayDeviceUseReader = {
        read: () => {
          reads += 1;
          return Promise.resolve(new Set([PERSONAL]));
        },
      };
      expect(
        (await read(personalWorld(true, counted), personalQuery())).kind,
      ).toBe('routed');
      expect((await read(personalWorld(true), personalQuery())).kind).toBe(
        'routed',
      );
      expect(
        (await read({ ...personalWorld(false, counted) }, accountQuery())).kind,
      ).toBe('routed');
      expect(reads).toBe(0);
      const personal = routed(
        await read(
          personalWorld(false, optOuts()),
          personalQuery({ policyScope: 'owner' }),
        ),
      );
      expect(
        personal.modelPolicy(
          governed('personal-sonnet', PERSONAL),
          'admission',
          SONNET,
        ),
      ).toBe('allowed');
      const unreadable = account({
        entry: {
          personalModelGateway: {
            kind: 'model-gateway',
            organizationId: PERSONAL,
            baseUrl: 'http://insecure.example.test',
            enforced: true,
          },
        },
      });
      expect(
        await read(
          { ...personalWorld(false, optOuts()), cloud: verified(unreadable) },
          personalQuery(),
        ),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      const flagged = account({
        entry: { personalModelGatewayEnforcementUnavailable: true },
      });
      expect(flagged.entry.personalModelGateway).toBeUndefined();
      expect(
        daemonGatewayRequirementForOwner(indexOf(flagged), PERSONAL_OWNER),
      ).toEqual({ kind: 'blocked', reason: 'organization-unavailable' });
      expect(
        await read(
          { ...personalWorld(false, optOuts()), cloud: verified(flagged) },
          personalQuery(),
        ),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
    });

    it("routes this computer's gateway only while the account names no Personal organization", async () => {
      const signedOut: World = { ...world, cloud: verified(null) };
      const device = routed(await read(signedOut, deviceQuery()));
      expect(
        device.modelPolicy(
          governed('device-sonnet', DEVICE),
          'admission',
          SONNET,
        ),
      ).toBe('allowed');
      expect(device.modelPolicy(governed('sonnet'), 'admission', SONNET)).toBe(
        'blocked',
      );
      expect(
        (
          await read(
            { ...signedOut, cloud: { kind: 'inactive' } },
            deviceQuery(),
          )
        ).kind,
      ).toBe('routed');
      const noPersonal: World = {
        ...world,
        cloud: verified(account({ personalOrganization: false })),
      };
      expect(
        routed(await read(noPersonal, deviceQuery())).modelPolicy(
          governed('device-sonnet', DEVICE),
          'admission',
          SONNET,
        ),
      ).toBe('blocked');
      expect(
        routed(
          await read(noPersonal, deviceQuery({ policyScope: 'owner' })),
        ).modelPolicy(governed('device-sonnet', DEVICE), 'admission', SONNET),
      ).toBe('allowed');
      expect(
        await read(
          {
            ...world,
            cloud: verified(
              account({
                personalOrganization: false,
                entry: { personalModelGatewayEnforcementUnavailable: true },
              }),
            ),
          },
          deviceQuery(),
        ),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      const guest = (settings: readonly Record<string, unknown>[]): World => ({
        ...world,
        cloud: {
          kind: 'ok',
          record: account({
            personalOrganization: false,
            settings,
            entry: { authMode: 'guest', credentialSource: 'guest' },
          }),
          credentialGeneration: 1,
          sessionExpired: false,
        },
      });
      expect(
        routed(await read(guest([]), deviceQuery())).modelPolicy(
          governed('device-sonnet', DEVICE),
          'admission',
          SONNET,
        ),
      ).toBe('allowed');
      expect(
        routed(await read(guest(defaultSettings()), deviceQuery())).modelPolicy(
          governed('device-sonnet', DEVICE),
          'admission',
          SONNET,
        ),
      ).toBe('blocked');
      expect(await read(world, deviceQuery())).toEqual({
        kind: 'refused',
        reason: 'gateway-unavailable',
      });
      for (const device of [
        deviceRead(deviceConfig({ enabled: false })),
        deviceRead(null),
        { kind: 'storageUnavailable' } as const,
        { kind: 'notServed' } as const,
      ])
        expect(await read({ ...signedOut, device }, deviceQuery())).toEqual({
          kind: 'refused',
          reason: 'gateway-unavailable',
        });
      expect(
        await read(
          signedOut,
          deviceQuery({
            gateway: { kind: 'device', organizationId: ORG_A },
          }),
        ),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      expect(
        await read(signedOut, deviceQuery({ owner: ORG_A_OWNER })),
      ).toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
    });

    it('holds a device or account route at every spelling of its endpoint, repeated trailing /v1 segments included, and refuses another endpoint or a URL that resolves to none (CAN-10708)', async () => {
      const signedOut: World = { ...world, cloud: verified(null) };
      const host = 'https://device.example.test';
      const spellings = [
        host,
        `${host}/`,
        `${host}/v1`,
        `${host}/v1/`,
        `${host}/v1/v1`,
        `${host}/v1/v1/v1/`,
        ` ${host}/v1/v1 `,
      ];
      const elsewhere = [
        'https://moved.example.test',
        `${host}/v2`,
        `${host}/v1/moved`,
        `${host}:8443`,
        'http://device.example.test/v1',
        `${host}/v1?key=1`,
        '',
      ];
      for (const stored of [host, DEVICE_URL, `${host}/v1/v1`]) {
        const stores: World = {
          ...signedOut,
          device: deviceRead(deviceConfig({ baseUrl: stored })),
        };
        for (const baseUrl of spellings) {
          const answer = await read(stores, deviceQuery({ baseUrl }));
          expect([stored, baseUrl, answer.kind]).toEqual([
            stored,
            baseUrl,
            'routed',
          ]);
          expect(
            routed(answer).modelPolicy(
              governed('device-sonnet', DEVICE),
              'admission',
              SONNET,
            ),
          ).toBe('allowed');
        }
        for (const baseUrl of elsewhere)
          expect([
            stored,
            baseUrl,
            await read(stores, deviceQuery({ baseUrl })),
          ]).toEqual([
            stored,
            baseUrl,
            { kind: 'refused', reason: 'endpoint-changed' },
          ]);
      }
      const unresolved: World = {
        ...signedOut,
        device: deviceRead(
          deviceConfig({ baseUrl: 'http://device.example.test' }),
        ),
      };
      for (const baseUrl of ['http://device.example.test', ...spellings])
        expect(await read(unresolved, deviceQuery({ baseUrl }))).toEqual({
          kind: 'refused',
          reason: 'endpoint-changed',
        });
      for (const baseUrl of [
        A_URL,
        `${A_URL}/v1`,
        `${A_URL}/v1/v1`,
        `${A_URL}/v1/v1/v1/`,
      ])
        expect((await read(world, accountQuery({ baseUrl }))).kind).toBe(
          'routed',
        );
      for (const baseUrl of [`${A_URL}/v1/moved`, 'http://a.example.test/v1'])
        expect(await read(world, accountQuery({ baseUrl }))).toEqual({
          kind: 'refused',
          reason: 'endpoint-changed',
        });
    });

    it("resolves gateway model ids as main's catalog does, bare ids only while unambiguous", () => {
      const index = indexOf(
        account({
          settings: [
            ...defaultSettings(),
            {
              organizationId: ORG_B,
              organizationName: 'Org B',
              policies: [
                gatewayPolicy(
                  '88888888-8888-4888-8888-888888888888',
                  'https://b.example.test',
                  [model('sonnet', 'b/sonnet'), model('b-only', 'b/only')],
                  { enforced: false },
                ),
              ],
            },
          ],
        }),
      );
      const listed = listDaemonGatewayModels(index).map(
        (entry) => entry.modelId,
      );
      expect(listed).toEqual([
        governed('opus'),
        governed('opus-old'),
        governed('sonnet'),
        governed('haiku'),
        governed('gpt'),
        governed('bob-opus'),
        governed('sonnet', ORG_B),
        governed('b-only', ORG_B),
      ]);
      expect(resolveDaemonGatewayModel(index, 'b-only')?.modelId).toBe(
        governed('b-only', ORG_B),
      );
      expect(resolveDaemonGatewayModel(index, 'opus')?.model.gatewayId).toBe(
        OPUS,
      );
      expect(resolveDaemonGatewayModel(index, 'sonnet')).toBeUndefined();
      expect(
        resolveDaemonGatewayModel(index, 'opus', (id) => id === 'opus'),
      ).toBeUndefined();
      expect(resolveDaemonGatewayModel(index, 'ollama-llama')).toBeUndefined();
      const repeated = indexOf(
        account({
          settings: [
            {
              organizationId: ORG_A,
              organizationName: 'Org A',
              policies: [
                gatewayPolicy(LITELLM, A_URL, [model('opus', OPUS)]),
                gatewayPolicy(BOB, BOB_URL, [model('opus', 'bob/opus')]),
              ],
            },
          ],
        }),
      );
      expect(
        resolveDaemonGatewayModel(repeated, governed('opus'))?.route.baseUrl,
      ).toBe(A_URL);
      expect(resolveDaemonGatewayModel(repeated, 'opus')).toBeUndefined();
      expect(
        isDaemonGatewayModelUsableByOwner(index, governed('opus'), ORG_A_OWNER),
      ).toBe(true);
      expect(
        isDaemonGatewayModelUsableByOwner(
          index,
          governed('opus'),
          PERSONAL_OWNER,
        ),
      ).toBe(false);
      expect(
        isDaemonGatewayModelUsableByOwner(index, SONNET, PERSONAL_OWNER),
      ).toBe(true);
    });

    it("builds a Claude child's side models from the same gateway's allowed Claude models", () => {
      const index = indexOf(account());
      const sonnet = bound(index, governed('sonnet'));
      const all = daemonGatewayRouteModels({
        index,
        bound: sonnet,
        allowed: () => true,
      });
      expect(all.claudeSideModels).toEqual({
        ANTHROPIC_DEFAULT_HAIKU_MODEL: HAIKU,
        ANTHROPIC_DEFAULT_SONNET_MODEL: SONNET,
        ANTHROPIC_DEFAULT_OPUS_MODEL: OPUS,
        ANTHROPIC_SMALL_FAST_MODEL: HAIKU,
      });
      expect(all.requestModels).toEqual({
        [SONNET]: governed('sonnet'),
        [HAIKU]: governed('haiku'),
        [OPUS]: governed('opus'),
      });
      const blocked = daemonGatewayRouteModels({
        index,
        bound: sonnet,
        allowed: (id) => id !== governed('opus') && id !== governed('haiku'),
      });
      expect(blocked.claudeSideModels).toEqual({
        ANTHROPIC_DEFAULT_HAIKU_MODEL: SONNET,
        ANTHROPIC_DEFAULT_SONNET_MODEL: SONNET,
        ANTHROPIC_DEFAULT_OPUS_MODEL: OPUS_OLD,
        ANTHROPIC_SMALL_FAST_MODEL: SONNET,
      });
      expect(blocked.requestModels).toEqual({
        [SONNET]: governed('sonnet'),
        [OPUS_OLD]: governed('opus-old'),
      });
      const bob = daemonGatewayRouteModels({
        index,
        bound: bound(index, governed('bob-opus')),
        allowed: () => true,
      });
      expect(bob.claudeSideModels).toEqual({
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'bob/opus',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'bob/opus',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'bob/opus',
        ANTHROPIC_SMALL_FAST_MODEL: 'bob/opus',
      });
      expect(bob.requestModels).toEqual({ 'bob/opus': governed('bob-opus') });
      expect(
        daemonGatewayRouteModels({
          index,
          bound: bound(index, governed('gpt')),
          allowed: () => true,
        }),
      ).toEqual({ requestModels: { [GPT]: governed('gpt') } });
    });

    it("configures the child for the loopback route only, as main configures a gateway's", () => {
      const index = indexOf(account());
      const child = {
        baseUrl: 'http://127.0.0.1:4100/route',
        authToken: 'loopback-token',
        routeSecret: 'route-secret',
      };
      const sonnet = bound(index, governed('sonnet'));
      const { claudeSideModels } = daemonGatewayRouteModels({
        index,
        bound: sonnet,
        allowed: () => true,
      });
      if (claudeSideModels === undefined) throw new Error('No side models');
      const claude = daemonGatewayClaudeChildValues({
        child,
        bound: sonnet,
        sideModels: claudeSideModels,
      });
      expect(claude).toEqual({
        env: {
          ANTHROPIC_BASE_URL: child.baseUrl,
          ANTHROPIC_AUTH_TOKEN: child.authToken,
          ANTHROPIC_API_KEY: '',
          CLAUDE_CODE_INLINE_TOOLS: 'false',
          ANTHROPIC_CUSTOM_HEADERS: `${LOOPBACK_BROKER_SECRET_HEADER}: ${child.routeSecret}`,
          ...claudeSideModels,
          DISABLE_PROMPT_CACHING: '1',
        },
      });
      expect(Object.keys(claude.env ?? {})).not.toContain(
        'CLAUDE_CODE_SUBAGENT_MODEL',
      );
      const bob = bound(index, governed('bob-opus'));
      expect(
        daemonGatewayClaudeChildValues({
          child,
          bound: bob,
          sideModels: claudeSideModels,
        }).env,
      ).toMatchObject({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' });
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
      expect(LOOPBACK_BROKER_SECRET_ENV).toBe('CANOPY_MODEL_BROKER_SECRET');
      const personal = indexOf(
        account({ personalGateway: { enforced: false } }),
      );
      expect(
        daemonGatewayClaudeChildValues({
          child,
          bound: bound(personal, governed('personal-sonnet', PERSONAL)),
          sideModels: claudeSideModels,
        }).env,
      ).not.toHaveProperty('DISABLE_PROMPT_CACHING');
    });
  });
}
