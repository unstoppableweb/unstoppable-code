import {
  modelGatewayAccountFields,
  normalizeOrgEnforcedSettingsWithStatus,
} from '@canopy/protocol/canopy-server/org-enforced-parsing';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { normalizePersonalOrganizationId } from '@canopy/protocol/workspace-context';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import {
  evaluateCloudModelPolicy,
  readCloudAccountRecord,
  type CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  daemonGatewayRequirementForOwner,
  daemonLocalModelGatewayProjection,
  daemonModelGatewayAccount,
  effectiveDaemonPersonalModelGateway,
  isDaemonGatewayModelUsableByOwner,
  listDaemonGatewayModels,
  resolveDaemonGatewayModel,
  resolveDaemonModelGatewayIndex,
  type DaemonModelGatewayIndex,
} from '@canopy/core-runtime/node/model-broker';
import {
  getGatewayModelEntries,
  getGatewayModelEntry,
  initAiGatewayModels,
  initModelAliases,
} from '@canopy/execution-engine/model-catalog';
import { initOrgGatewayModelAliases } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  mergeAiGatewayModelCatalog,
  type OrgGatewayCatalogInput,
} from '../../ai-gateway-model-catalog';
import type {
  CanopyCloudAccountPublicState,
  CanopyServerAccountInfo,
} from '../../types';
import {
  effectivePersonalModelGateway,
  gatewayRequirementForOwner,
  isOrgGatewayRouteUsableByOwner,
  localModelGatewayProjection,
  resolveModelGatewayIndex,
  type ModelGatewayIndex,
} from '../org-model-gateway';
import {
  isModelBlocked,
  modelPolicyForOwner,
  resolveModelPolicy,
  resolveModelPolicyIndex,
} from '../model-policy';

/*
 * CAN-10600 (G-4a-2): the migration equivalence of the daemon's gateway index
 * (core-runtime's `gateway-index.ts`, a port) with main's
 * (`org-model-gateway.ts`, `model-policy.ts` and the catalog's gateway rule),
 * over shared raw stored-account fixtures. Each side normalizes the raw entry
 * its own way, so a divergence in the daemon's account projection or its index
 * is the port's. Lives in desktop-shared, the
 * only package that can import both; called by a golden in the same
 * migration suite.
 */

const ACCOUNT_ID = 'acct-gateway-equivalence';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '55555555-5555-4555-8555-555555555555';
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PERSONAL = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';
const GATEWAY_1 = '44444444-4444-4444-8444-444444444444';
const GATEWAY_2 = '66666666-6666-4666-8666-666666666666';
const PERSONAL_1 = '77777777-7777-4777-8777-777777777777';
const PERSONAL_2 = '88888888-8888-4888-8888-888888888888';

function model(
  id: string,
  slug: string,
  harness: 'claude' | 'codex' = 'claude',
): Record<string, unknown> {
  return {
    id,
    gatewayId: slug,
    label: `${id} label`,
    harness,
    contextWindow: 128_000,
    supportedThinkingLevels: ['low', 'high'],
    toolSchemaProfile: 'standard',
  };
}

function gateway(
  extra: Record<string, unknown>,
  models: readonly Record<string, unknown>[],
): Record<string, unknown> {
  return {
    kind: 'model-gateway',
    baseUrl: 'https://a.example.test',
    models,
    enforced: false,
    promptCachePassthrough: true,
    ...extra,
  };
}

const policy = (
  reviewed: string[],
  blocked: string[] = [],
): Record<string, unknown> => ({
  kind: 'model-policy',
  reviewedModelIds: reviewed,
  blockedModelIds: blocked,
});

const personalRoute = (
  gatewayId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> =>
  gateway(
    {
      organizationId: PERSONAL,
      gatewayId,
      baseUrl: `https://${gatewayId.slice(0, 4)}.personal.example.test/v1/`,
      ...extra,
    },
    [model(`p-${gatewayId.slice(0, 4)}`, `personal/${gatewayId.slice(0, 4)}`)],
  );

/** Each account fixture: the raw stored entry fields beyond the identity. */
const ACCOUNTS: Readonly<Record<string, Record<string, unknown>>> = {
  'two organizations, two gateways each way, and policies': {
    personalOrganizationId: PERSONAL,
    enforcedSettings: [
      {
        organizationId: ORG_A.toUpperCase(),
        organizationName: 'Org A',
        policies: [
          gateway(
            {
              gatewayId: GATEWAY_1,
              displayName: 'A LiteLLM',
              enforced: true,
              promptCachePassthrough: false,
            },
            [
              model('opus', 'anthropic/claude-opus-5'),
              model('sonnet', 'anthropic/claude-sonnet-5'),
              model('shared', 'shared/a'),
              model('ollama-qwen', 'qwen'),
              model('gpt', 'openai/gpt-6', 'codex'),
            ],
          ),
          gateway(
            {
              gatewayId: GATEWAY_2,
              baseUrl: 'https://bob.example.test',
              gatewayKind: 'ibm-bob',
            },
            [model('opus', 'bob/opus'), model('bob-only', 'bob/only')],
          ),
          // A repeated gateway id is the same gateway.
          gateway({ gatewayId: GATEWAY_1, baseUrl: 'https://dup.test' }, [
            model('dup', 'dup/model'),
          ]),
          // Reviews B's own model, so B's routes it under the union.
          policy(['anthropic/claude-sonnet-5', 'b/only']),
        ],
      },
      {
        organizationId: ORG_B,
        organizationName: 'Org B',
        policies: [
          gateway({ baseUrl: 'https://b.example.test' }, [
            model('shared', 'shared/b'),
            model('b-only', 'b/only'),
          ]),
          policy(
            ['anthropic/claude-sonnet-5', 'b/only', 'bob/only'],
            ['shared/b'],
          ),
        ],
      },
      // A second row for B keeps what the first held.
      {
        organizationId: ORG_B,
        organizationName: 'Org B again',
        policies: [policy(['b/only'])],
      },
      { organizationId: ORG_C, organizationName: 'Org C', policies: [] },
    ],
    personalModelGateway: personalRoute(PERSONAL_1),
    personalModelGateways: [
      personalRoute(PERSONAL_1),
      personalRoute(PERSONAL_2),
    ],
  },
  'an enforced Personal gateway whose list disagrees': {
    personalOrganizationId: PERSONAL,
    enforcedSettings: [
      {
        organizationId: ORG_A,
        organizationName: 'Org A',
        policies: [
          gateway({ gatewayId: GATEWAY_1 }, [model('opus', 'anthropic/opus')]),
          policy([]),
        ],
      },
    ],
    personalModelGateway: personalRoute(PERSONAL_1, {
      enforced: true,
      displayName: 'Mine',
    }),
    personalModelGateways: [
      personalRoute(PERSONAL_2),
      personalRoute(PERSONAL_1),
    ],
  },
  'an organization whose gateway policy did not parse': {
    personalOrganizationId: PERSONAL,
    enforcedSettings: [
      {
        organizationId: ORG_A,
        organizationName: 'Org A',
        policies: [{ kind: 'model-gateway', baseUrl: 'http://insecure.test' }],
      },
      {
        organizationId: ORG_B,
        organizationName: 'Org B',
        policies: [gateway({ enforced: true }, [model('b', 'b/b')])],
      },
    ],
  },
  'a Personal gateway that did not parse': {
    personalOrganizationId: PERSONAL,
    personalModelGateway: { kind: 'model-gateway', organizationId: PERSONAL },
    enforcedSettings: [],
  },
  // What a refresh saves for that gateway: the flag, the gateway dropped.
  'a saved Personal flag without its gateway': {
    personalOrganizationId: PERSONAL,
    personalModelGatewayEnforcementUnavailable: true,
    enforcedSettings: [],
  },
  // The same flag while this computer's gateway is the Personal one.
  'a saved Personal flag without a Personal organization': {
    personalModelGatewayEnforcementUnavailable: true,
    enforcedSettings: [],
  },
  'no Personal organization': {
    enforcedSettings: [
      {
        organizationId: ORG_B,
        organizationName: 'Org B',
        policies: [
          gateway({ enforced: true, baseUrl: 'https://b.example.test' }, [
            model('b-only', 'b/only'),
          ]),
        ],
      },
    ],
  },
};

const DEVICE_MODELS: PersonalAiGatewayConfig['models'] = [
  {
    id: 'device',
    gatewayId: 'device/model',
    label: 'Device',
    harness: 'claude',
    contextWindow: 64_000,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'flat',
  },
];

const device = (
  overrides: Partial<PersonalAiGatewayConfig> = {},
): PersonalAiGatewayConfig => ({
  organizationId: DEVICE,
  displayName: '',
  baseUrl: 'https://device.example.test',
  models: DEVICE_MODELS,
  enabled: true,
  onlyThisGateway: false,
  promptCachePassthrough: true,
  revision: 'r1',
  ...overrides,
});

const DEVICES: ReadonlyArray<
  readonly [string, PersonalAiGatewayConfig | null, AiGatewayKind | null]
> = [
  ['no device gateway', null, null],
  ['a device gateway', device({ displayName: 'Desk' }), 'litellm'],
  ['an enforced device gateway', device({ onlyThisGateway: true }), null],
  ['a switched-off device gateway', device({ enabled: false }), null],
  ['a device gateway without a URL', device({ baseUrl: null }), null],
  [
    'a device gateway with an upper-case id',
    device({ organizationId: DEVICE.toUpperCase() }),
    null,
  ],
];

const OPT_OUTS: ReadonlyArray<ReadonlySet<string> | undefined> = [
  undefined,
  new Set<string>(),
  new Set([PERSONAL]),
];

const OWNERS: ReadonlyArray<WorkOwner | undefined> = [
  undefined,
  { kind: 'personal' },
  { kind: 'organization', organizationId: ORG_A },
  { kind: 'organization', organizationId: ORG_B.toUpperCase() },
  { kind: 'organization', organizationId: ORG_C },
  { kind: 'organization', organizationId: DEVICE },
];

const ACCOUNT_INFO: CanopyServerAccountInfo = {
  id: ACCOUNT_ID,
  name: 'Equivalence',
  email: 'equivalence@example.test',
  role: 'DEVELOPER',
};

/** The raw stored account entry both stores read. */
function storedEntry(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    apiKey: 'csk_equivalence',
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    account: { ...ACCOUNT_INFO },
    organizations: [ORG_A, ORG_B, ORG_C].map((id) => ({
      id,
      name: id,
      role: 'MEMBER',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })),
    ...fields,
  };
}

function record(raw: Record<string, unknown>): CloudAccountRecord {
  const read = readCloudAccountRecord(raw);
  if (read === null) throw new Error('Invalid equivalence account fixture');
  return read;
}

type MainAccount = Pick<
  CanopyCloudAccountPublicState,
  | 'account'
  | 'enforcedSettings'
  | 'modelGatewayEnforcementUnavailable'
  | 'personalOrganizationId'
  | 'personalModelGateway'
  | 'personalModelGateways'
  | 'personalModelGatewayEnforcementUnavailable'
>;

/**
 * Main's account input from the raw stored entry, never from the daemon's
 * projection: main's account store normalizes the entry
 * (`normalizeStoredAccountEntry`) and projects it
 * (`toPublicCanopyCloudAccountState`) with these parsers. Its account-info
 * normalizer is main-private, so the account is the fixture's own.
 */
function mainAccount(raw: Record<string, unknown>): MainAccount {
  const personalOrganizationId = normalizePersonalOrganizationId(
    raw.personalOrganizationId,
  );
  const enforcement = normalizeOrgEnforcedSettingsWithStatus(
    raw.enforcedSettings,
  );
  const entry = {
    ...modelGatewayAccountFields(raw),
    ...(raw.personalModelGatewayEnforcementUnavailable === true
      ? { personalModelGatewayEnforcementUnavailable: true }
      : {}),
    ...(personalOrganizationId ? { personalOrganizationId } : {}),
  };
  const personal = modelGatewayAccountFields(entry);
  return {
    account: { ...ACCOUNT_INFO },
    enforcedSettings: enforcement.settings,
    modelGatewayEnforcementUnavailable:
      raw.modelGatewayEnforcementUnavailable === true ||
      enforcement.modelGatewayEnforcementUnavailable,
    ...(personalOrganizationId ? { personalOrganizationId } : {}),
    ...(personal.personalModelGateway
      ? { personalModelGateway: personal.personalModelGateway }
      : {}),
    ...(personal.personalModelGateways
      ? { personalModelGateways: personal.personalModelGateways }
      : {}),
    ...(personal.personalModelGatewayEnforcementUnavailable ||
    entry.personalModelGatewayEnforcementUnavailable
      ? { personalModelGatewayEnforcementUnavailable: true }
      : {}),
  };
}

/** An index as plain data, its organizations in insertion order. */
function plain(index: ModelGatewayIndex | DaemonModelGatewayIndex): unknown {
  return {
    accountId: index.accountId,
    accountUnavailable: index.accountUnavailable,
    personalOrganizationId: index.personalOrganizationId,
    personalUnavailable: index.personalUnavailable,
    byOrganization: [...index.byOrganization].map(([id, entry]) => {
      const data: unknown = JSON.parse(JSON.stringify(entry));
      return [id, data];
    }),
  };
}

/** Main's `catalogGateways`, every Personal route counted as keyed. */
function catalogInputs(index: ModelGatewayIndex): OrgGatewayCatalogInput[] {
  const inputs: OrgGatewayCatalogInput[] = [];
  index.byOrganization.forEach((entry, organizationId) => {
    if (entry.unavailable || !entry.baseUrl) return;
    entry.gateways.forEach((route, position) => {
      if (!route.baseUrl) return;
      inputs.push({
        organizationId,
        personal: organizationId === index.personalOrganizationId,
        organizationName: entry.organizationName,
        ...(route.gatewayId ? { gatewayId: route.gatewayId } : {}),
        isDefault: position === 0,
        baseUrl: route.baseUrl,
        ...(route.gatewayKind ? { gatewayKind: route.gatewayKind } : {}),
        models: route.models,
        promptCachePassthrough: entry.promptCachePassthrough,
      });
    });
  });
  return inputs;
}

/** Install main's catalog for this index, as main's model config applies it. */
function installMainCatalog(index: ModelGatewayIndex): Record<string, string> {
  const gateways = catalogInputs(index);
  const merged = mergeAiGatewayModelCatalog({
    packageConfig: { claudeModels: [], codexModels: [], modelAliases: {} },
    orgGateways: gateways,
  });
  initAiGatewayModels(merged.aiGatewayModels, merged.gatewayRoutes);
  initOrgGatewayModelAliases(
    merged.orgGatewayModelAliases,
    gateways.find((input) => input.personal)?.organizationId,
  );
  initModelAliases(merged.modelAliases);
  return merged.modelAliases;
}

/** Every model id a fixture names, bare and `<id>@<orgId>`, routable or not. */
function candidateIds(index: DaemonModelGatewayIndex): string[] {
  const ids = new Set<string>(['missing', `missing@${ORG_A}`]);
  index.byOrganization.forEach((entry, organizationId) => {
    for (const route of entry.gateways)
      for (const listed of route.models) {
        ids.add(listed.id);
        ids.add(`${listed.id}@${organizationId}`);
        ids.add(`${listed.id}@${organizationId.toUpperCase()}`);
      }
  });
  return [...ids];
}

export function registerDaemonGatewayIndexEquivalenceSuite(): void {
  describe("daemon gateway index equals main's (CAN-10600 G-4a-2)", () => {
    afterAll(() => {
      initAiGatewayModels([], []);
      initOrgGatewayModelAliases({});
      initModelAliases({});
    });

    it("projects the device gateway as main's account projection does", () => {
      for (const [, config, kind] of DEVICES)
        for (const gatewayKind of [kind, undefined, 'ibm-bob' as const])
          expect(
            daemonLocalModelGatewayProjection(config, gatewayKind),
          ).toEqual(localModelGatewayProjection(config, gatewayKind));
      expect(daemonLocalModelGatewayProjection(undefined)).toBeNull();
    });

    it("reads main's side from the raw entry, not the daemon's projection", () => {
      // Fixed facts, so main's side can't drift along with the port's.
      const index = (name: string): ModelGatewayIndex =>
        resolveModelGatewayIndex(
          mainAccount(storedEntry(ACCOUNTS[name] ?? {})),
          null,
        );
      const noPersonal = index('no Personal organization');
      expect(noPersonal.accountId).toBe(ACCOUNT_ID);
      expect(noPersonal.personalOrganizationId).toBeUndefined();
      expect([...noPersonal.byOrganization.keys()]).toEqual([ORG_B]);
      expect(noPersonal.byOrganization.get(ORG_B)?.enforced).toBe(true);
      const unparsed = index(
        'an organization whose gateway policy did not parse',
      );
      expect(unparsed.accountUnavailable).toBe(true);
      expect(unparsed.byOrganization.get(ORG_A)?.unavailable).toBe(true);
      expect(index('a saved Personal flag without its gateway')).toMatchObject({
        personalOrganizationId: PERSONAL,
        personalUnavailable: true,
      });
    });

    const accounts: ReadonlyArray<
      readonly [string, Record<string, unknown> | null]
    > = [...Object.entries(ACCOUNTS), ['signed out', null]];
    for (const [accountName, fields] of accounts)
      for (const [deviceName, config, kind] of DEVICES)
        it(`builds the same index, requirements and gateway models: ${accountName}, ${deviceName}`, () => {
          const raw = fields === null ? null : storedEntry(fields);
          const daemon =
            raw === null ? null : daemonModelGatewayAccount(record(raw));
          const main = raw === null ? null : mainAccount(raw);
          const local = localModelGatewayProjection(config, kind);
          for (const optOuts of OPT_OUTS) {
            expect(
              effectiveDaemonPersonalModelGateway(daemon, local, optOuts),
            ).toEqual(effectivePersonalModelGateway(main, local, optOuts));
            const mainIndex = resolveModelGatewayIndex(main, local, optOuts);
            const port = resolveDaemonModelGatewayIndex(daemon, local, optOuts);
            expect(plain(port)).toEqual(plain(mainIndex));
            for (const owner of OWNERS)
              expect(daemonGatewayRequirementForOwner(port, owner)).toEqual(
                gatewayRequirementForOwner(mainIndex, owner),
              );

            const aliases = installMainCatalog(mainIndex);
            const mainModels = getGatewayModelEntries()
              .filter((entry) => entry.origin === 'org-gateway')
              .map((entry) => ({
                modelId: entry.modelId,
                slug: entry.gatewayId,
                organizationId: entry.organizationId,
                baseUrl: entry.baseUrl,
                aiGatewayId: entry.aiGatewayId,
                harness: entry.recommendedHarness,
                promptCachePassthrough: entry.promptCachePassthrough,
              }));
            expect(
              listDaemonGatewayModels(port).map((entry) => ({
                modelId: entry.modelId,
                slug: entry.model.gatewayId,
                organizationId: entry.organizationId,
                baseUrl: entry.route.baseUrl,
                aiGatewayId: entry.route.gatewayId,
                harness: entry.model.harness,
                promptCachePassthrough: entry.promptCachePassthrough,
              })),
            ).toEqual(mainModels);

            for (const id of candidateIds(port)) {
              // A bare id resolves through main's aliases, one hop.
              const mainEntry = getGatewayModelEntry(id);
              expect({
                id,
                resolved: resolveDaemonGatewayModel(port, id)?.modelId,
              }).toEqual({
                id,
                resolved:
                  mainEntry?.origin === 'org-gateway'
                    ? (aliases[id] ?? id)
                    : undefined,
              });
              for (const owner of OWNERS)
                expect({
                  id,
                  owner,
                  usable: isDaemonGatewayModelUsableByOwner(port, id, owner),
                }).toEqual({
                  id,
                  owner,
                  usable: isOrgGatewayRouteUsableByOwner(
                    id,
                    owner,
                    mainIndex.personalOrganizationId,
                  ),
                });
            }
          }
        });

    it('agrees on an organization flagged unavailable while the account is not', () => {
      // A record always raises the account flag with an organization's; the
      // index takes the two apart, so both readers are held to it.
      const raw = storedEntry(
        ACCOUNTS['an organization whose gateway policy did not parse'] ?? {},
      );
      const daemon = {
        ...daemonModelGatewayAccount(record(raw)),
        modelGatewayEnforcementUnavailable: false,
      };
      const port = resolveDaemonModelGatewayIndex(daemon, null);
      const mainIndex = resolveModelGatewayIndex(
        { ...mainAccount(raw), modelGatewayEnforcementUnavailable: false },
        null,
      );
      expect(plain(port)).toEqual(plain(mainIndex));
      for (const owner of OWNERS)
        expect(daemonGatewayRequirementForOwner(port, owner)).toEqual(
          gatewayRequirementForOwner(mainIndex, owner),
        );
      expect(daemonGatewayRequirementForOwner(port)).toEqual({
        kind: 'blocked',
        reason: 'organization-unavailable',
      });
    });

    it('blocks Personal work on a saved flag whose gateway the refresh dropped', () => {
      const blocked = { kind: 'blocked', reason: 'organization-unavailable' };
      for (const accountName of [
        'a saved Personal flag without its gateway',
        'a saved Personal flag without a Personal organization',
      ]) {
        const raw = storedEntry(ACCOUNTS[accountName] ?? {});
        const daemon = daemonModelGatewayAccount(record(raw));
        const main = mainAccount(raw);
        for (const [, config, kind] of DEVICES) {
          const local = localModelGatewayProjection(config, kind);
          expect(
            daemonGatewayRequirementForOwner(
              resolveDaemonModelGatewayIndex(daemon, local),
              { kind: 'personal' },
            ),
          ).toEqual(blocked);
          expect(
            gatewayRequirementForOwner(resolveModelGatewayIndex(main, local), {
              kind: 'personal',
            }),
          ).toEqual(blocked);
        }
      }
    });

    for (const [accountName, fields] of Object.entries(ACCOUNTS))
      it(`governs each gateway model as main's model policy does: ${accountName}`, () => {
        const raw = storedEntry(fields);
        const stored = record(raw);
        const daemon = daemonModelGatewayAccount(stored);
        const main = mainAccount(raw);
        const mainIndex = resolveModelGatewayIndex(main, null);
        installMainCatalog(mainIndex);
        const port = resolveDaemonModelGatewayIndex(daemon, null);
        const read = {
          kind: 'ok' as const,
          record: stored,
          credentialGeneration: 1,
          sessionExpired: false,
          provenance: {
            credentialGeneration: 1,
            credential: 'accepted' as const,
            membership: true,
            policy: true,
          },
        };
        const policyIndex = resolveModelPolicyIndex(main);
        // The owners a route of the model can carry: the route authority
        // refuses any other's work on that gateway.
        const routeOwner = (organizationId: string): WorkOwner =>
          organizationId === port.personalOrganizationId
            ? { kind: 'personal' }
            : { kind: 'organization', organizationId };
        const models = listDaemonGatewayModels(port);
        for (const routed of models)
          for (const [scope, owner] of [
            ['union', routeOwner(routed.organizationId)],
            ['owner', routeOwner(routed.organizationId)],
          ] as const) {
            const mainBlocked = isModelBlocked(
              routed.modelId,
              scope === 'union'
                ? resolveModelPolicy(main)
                : modelPolicyForOwner(policyIndex, owner),
            );
            // The port's check: the slug, its own organization exempt.
            const answer = evaluateCloudModelPolicy({
              read,
              owner,
              scope,
              governedModelId: routed.model.gatewayId,
              exemptOrganizationId: routed.organizationId,
            });
            expect({
              id: routed.modelId,
              scope,
              owner,
              blocked: answer.kind !== 'allowed',
            }).toEqual({
              id: routed.modelId,
              scope,
              owner,
              blocked: mainBlocked,
            });
          }
      });
  });
}
