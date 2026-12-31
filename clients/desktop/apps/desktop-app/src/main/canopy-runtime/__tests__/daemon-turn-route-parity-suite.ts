import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CLAUDE_MODEL } from '@canopy/desktop-shared/types';
import { initAiGatewayModels } from '@canopy/execution-engine/model-catalog';
import {
  accountProxySettings,
  chatTurnBillingChoice,
  WorkerAgentTurnChatRoutingSchema,
  type AccountProxyPinState,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { createDaemonTurnCredentials } from '../../../../../core-daemon/src/chat-turn-credentials';
import { createDaemonChatTurnFacts } from '../../../../../core-daemon/src/chat-turn-facts';
import {
  CREDITS_MODEL,
  gatewayModelsFor,
  ORG_A,
  ORG_B,
  TEAM_MODEL,
  teamModelOf,
} from '../../../../../core-daemon/src/__tests__/gateway-models-fixtures';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type * as GatewayModelsModule from '@canopy/execution-engine/lib/gateway-model-availability';
import type * as AiCreditsRoutingModule from '../../agents/ai-credits-routing';
import type { ChatPinsModule } from '../../account-proxy/chat-pins-lazy';
import type * as DaemonOwnerModule from '../electron-daemon-owner';
import {
  createDaemonTurnCredentialIssuer,
  createTurnRouting,
  turnCredentialRefusalReason,
} from '../daemon-turn-credentials';

const SCOPE = { projectId: 'ws-1', worktreeId: 'wt-1' };
const CHAT_KEY = 'ws-1/wt-1/chat-1';

const BROKER_ENV = {
  ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'d'.repeat(48)}`,
  ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
  ANTHROPIC_API_KEY: '',
};

const PROXY_ON: Partial<PreferencesData> = {
  accountProxyEnabled: true,
  accountProxyConnection: {
    id: 'conn-1',
    kind: 'server',
    url: 'https://proxy.example.test',
  },
};
const CREDITS_ON: Partial<PreferencesData> = { aiCreditsRoutingMode: 'on' };

const CHAT_CREDITS = {
  aiCreditsRouting: { active: true, scope: 'persistent', activatedAt: 1 },
};
const MY_SUBSCRIPTION = { subscriptionBillingOverride: true };

const UNSERVED_MODEL = 'claude-opus-4-8';
const CREDITS_ONLY_MODEL = 'claude-parity-credits-only';

const NO_PINS: AccountProxyPinState = { pins: [], direct: [], pending: [] };
const CLAUDE_LOGIN: AccountProxyPinState = {
  ...NO_PINS,
  direct: [{ key: CHAT_KEY, value: { harness: 'claude', chosenAt: 1 } }],
};
const pending = (
  current: AccountProxyPinState,
  kind: 'direct' | 'automatic',
): AccountProxyPinState => ({
  ...current,
  pending: [
    {
      key: CHAT_KEY,
      value: {
        harness: 'claude',
        requestedAt: 2,
        chat: { ...SCOPE, chatId: 'chat-1' },
        choice: { kind },
      },
    },
  ],
});

const SHOWN_AS = {
  native: 'subscription',
  aiCredits: 'ai_credits',
  accountProxy: 'account_proxy',
  modelGateway: 'model_gateway',
} as const;

interface RouteCase {
  readonly name: string;
  readonly preferences?: Partial<PreferencesData>;
  readonly tab?: Record<string, unknown>;
  readonly pins?: AccountProxyPinState;
  readonly route: keyof typeof SHOWN_AS;
  readonly credits?: 'no balance' | 'signed out';
  readonly model?: string;
  readonly noComposer?: true;
  readonly organization?: string;
  readonly gateway?: 'no key' | 'only its models';
  readonly signedOut?: true;
}

interface RefusedCase extends RouteCase {
  readonly shown: keyof typeof SHOWN_AS;
  readonly asked: readonly WorkerAgentTurnCredentialRoute[];
  readonly refusal: string | undefined;
  readonly mainGone?: true;
  readonly atLimit?: true;
}

const CASES: readonly RouteCase[] = [
  { name: 'a native chat', route: 'native' },
  {
    name: 'a chat set to AI Credits',
    tab: CHAT_CREDITS,
    route: 'aiCredits',
  },
  {
    name: 'AI Credits for every chat',
    preferences: CREDITS_ON,
    route: 'aiCredits',
  },
  { name: 'the account proxy', preferences: PROXY_ON, route: 'accountProxy' },
  {
    name: 'a native chat in mode on-quota, with quota left',
    preferences: { aiCreditsRoutingMode: 'on-quota' },
    route: 'native',
  },
  {
    name: 'a native chat after AI Credits were picked in another chat',
    preferences: { lastChatBillingFramework: 'ai-credits' },
    route: 'native',
  },
  {
    name: 'a proxy chat after AI Credits were picked in another chat',
    preferences: { ...PROXY_ON, lastChatBillingFramework: 'ai-credits' },
    route: 'accountProxy',
  },
  {
    name: 'AI Credits for every chat, with the proxy on',
    preferences: { ...PROXY_ON, ...CREDITS_ON },
    route: 'aiCredits',
  },
  {
    name: 'a chat set to AI Credits, with the proxy on',
    preferences: PROXY_ON,
    tab: CHAT_CREDITS,
    route: 'aiCredits',
  },
  {
    name: 'a chat on its Claude login, with the proxy on',
    preferences: PROXY_ON,
    pins: CLAUDE_LOGIN,
    route: 'native',
  },
  {
    name: 'a chat on its Claude login, with the proxy and AI Credits on',
    preferences: { ...PROXY_ON, ...CREDITS_ON },
    tab: CHAT_CREDITS,
    pins: CLAUDE_LOGIN,
    route: 'native',
  },
  {
    name: 'a chat whose Claude login choice waits while the proxy is off',
    preferences: CREDITS_ON,
    pins: CLAUDE_LOGIN,
    route: 'aiCredits',
  },
  {
    name: 'a chat that chose its Claude login during its last reply',
    preferences: PROXY_ON,
    pins: pending(NO_PINS, 'direct'),
    route: 'native',
  },
  {
    name: 'a chat that left its Claude login during its last reply',
    preferences: PROXY_ON,
    pins: pending(CLAUDE_LOGIN, 'automatic'),
    route: 'accountProxy',
  },
  {
    name: 'a "My subscription" chat, with AI Credits on for every chat',
    preferences: CREDITS_ON,
    tab: MY_SUBSCRIPTION,
    route: 'native',
  },
  {
    name: 'a "My subscription" chat, with the proxy on',
    preferences: PROXY_ON,
    tab: MY_SUBSCRIPTION,
    route: 'accountProxy',
  },
  {
    name: 'a "My subscription" chat, with the proxy and AI Credits on',
    preferences: { ...PROXY_ON, ...CREDITS_ON },
    tab: MY_SUBSCRIPTION,
    route: 'accountProxy',
  },
  {
    name: 'a "My subscription" chat that still stores AI Credits, with the proxy on',
    preferences: PROXY_ON,
    tab: { ...CHAT_CREDITS, ...MY_SUBSCRIPTION },
    route: 'native',
  },
  {
    name: 'a "My subscription" chat on its Claude login, with the proxy on',
    preferences: PROXY_ON,
    tab: MY_SUBSCRIPTION,
    pins: CLAUDE_LOGIN,
    route: 'native',
  },
];

const APP_READ_CASES: readonly RouteCase[] = [
  {
    name: 'a model only credits serve, in a chat that chose nothing',
    model: CREDITS_ONLY_MODEL,
    route: 'aiCredits',
  },
  {
    name: 'a person signed out of Claude in mode on-quota',
    preferences: { aiCreditsRoutingMode: 'on-quota' },
    signedOut: true,
    route: 'aiCredits',
  },
];

const UNPAID: readonly Pick<RouteCase, 'name' | 'credits' | 'model'>[] = [
  { name: 'no balance', credits: 'no balance' },
  { name: 'the Canopy account signed out', credits: 'signed out' },
  { name: "a model credits don't serve", model: UNSERVED_MODEL },
];
const UNPAID_CASES: readonly RouteCase[] = UNPAID.flatMap(
  ({ name, ...unpaid }) => [
    {
      name: `AI Credits for every chat, with ${name}`,
      preferences: CREDITS_ON,
      route: 'native' as const,
      ...unpaid,
    },
    {
      name: `AI Credits for every chat, with ${name} and the proxy on`,
      preferences: { ...PROXY_ON, ...CREDITS_ON },
      route: 'native' as const,
      ...unpaid,
    },
  ],
);

const REFUSED_CASES: readonly RefusedCase[] = [
  {
    name: 'a chat set to AI Credits, with no balance',
    preferences: CREDITS_ON,
    tab: CHAT_CREDITS,
    credits: 'no balance',
    route: 'native',
    shown: 'aiCredits',
    asked: ['aiCredits'],
    refusal: 'billing_ai_credits_unavailable',
  },
  {
    name: 'a chat set to AI Credits without a composer, with no balance',
    preferences: CREDITS_ON,
    tab: CHAT_CREDITS,
    credits: 'no balance',
    noComposer: true,
    route: 'native',
    shown: 'aiCredits',
    asked: ['aiCredits'],
    refusal: 'billing_ai_credits_unavailable',
  },
  {
    name: 'credits shown, and main now says the subscription',
    preferences: CREDITS_ON,
    credits: 'no balance',
    route: 'native',
    shown: 'aiCredits',
    asked: ['aiCredits'],
    refusal: 'billing_ai_credits_unavailable',
  },
  {
    name: 'the subscription shown, and main now says credits',
    preferences: CREDITS_ON,
    route: 'aiCredits',
    shown: 'native',
    asked: ['native'],
    refusal: 'billing_choice_changed',
  },
  {
    name: 'the subscription shown and at its limit, and main now says credits',
    preferences: CREDITS_ON,
    route: 'aiCredits',
    shown: 'native',
    asked: ['native'],
    refusal: 'billing_choice_changed',
    atLimit: true,
  },
  {
    name: 'a person signed out of Claude, sent without a composer',
    preferences: { aiCreditsRoutingMode: 'on-quota' },
    signedOut: true,
    noComposer: true,
    route: 'aiCredits',
    shown: 'aiCredits',
    asked: ['native'],
    refusal: undefined,
  },
  {
    name: 'a gateway shown that main does not use',
    route: 'native',
    shown: 'modelGateway',
    asked: ['modelGateway'],
    refusal: 'billing_model_gateway_unavailable',
  },
  {
    name: 'the subscription shown, and main cannot answer',
    preferences: CREDITS_ON,
    credits: 'no balance',
    route: 'native',
    shown: 'native',
    asked: ['native'],
    refusal: undefined,
    mainGone: true,
  },
];

const ORG_CHAT = { executionContext: `org:${ORG_A}` };
const ORG_MODEL = {
  model: teamModelOf(ORG_A),
  tab: ORG_CHAT,
  organization: ORG_A,
};
const GATEWAY_CASES: readonly RouteCase[] = [
  { name: "an organization's model", ...ORG_MODEL, route: 'modelGateway' },
  {
    name: "an organization's model, with the proxy on",
    ...ORG_MODEL,
    preferences: PROXY_ON,
    route: 'modelGateway',
  },
  {
    name: "an organization's model, with AI Credits on for every chat",
    ...ORG_MODEL,
    preferences: CREDITS_ON,
    route: 'modelGateway',
  },
  {
    name: 'an organization\'s model in a "My subscription" chat',
    ...ORG_MODEL,
    tab: { ...ORG_CHAT, ...MY_SUBSCRIPTION },
    route: 'modelGateway',
  },
  {
    name: "an organization's model where only its models are allowed",
    ...ORG_MODEL,
    gateway: 'only its models',
    route: 'modelGateway',
  },
  ...(
    [
      ['a native chat', {}],
      ['a "My subscription" chat', { tab: MY_SUBSCRIPTION }],
      ['a chat with the proxy on', { preferences: PROXY_ON }],
      [
        'a chat on its Claude login, with the proxy on',
        { preferences: PROXY_ON, pins: CLAUDE_LOGIN },
      ],
      ['a chat set to AI Credits', { tab: CHAT_CREDITS }],
    ] as const
  ).map(([name, chat]) => ({
    name: `a gateway-only model in ${name}`,
    model: CREDITS_MODEL,
    route: 'aiCredits' as const,
    ...chat,
  })),
  {
    name: 'a model only credits serve, sent without a composer',
    model: CREDITS_ONLY_MODEL,
    noComposer: true,
    route: 'aiCredits',
  },
];

const GATEWAY_REFUSED_CASES: readonly (RouteCase & {
  readonly asked: readonly WorkerAgentTurnCredentialRoute[];
  readonly refusal: string;
  readonly shown?: RefusedCase['shown'];
})[] = [
  {
    name: 'a model only credits serve, with the subscription shown',
    model: CREDITS_ONLY_MODEL,
    route: 'aiCredits',
    shown: 'native',
    asked: [],
    refusal: 'billing_choice_changed',
  },
  {
    name: "an organization's model without its key",
    ...ORG_MODEL,
    gateway: 'no key',
    route: 'modelGateway',
    asked: ['modelGateway'],
    refusal: 'billing_organization_refused',
  },
  {
    name: "another organization's model",
    ...ORG_MODEL,
    model: teamModelOf(ORG_B),
    route: 'modelGateway',
    asked: ['modelGateway'],
    refusal: 'billing_organization_refused',
  },
  {
    name: 'a gateway-only model with no balance',
    model: CREDITS_MODEL,
    credits: 'no balance',
    route: 'aiCredits',
    asked: ['aiCredits'],
    refusal: 'billing_ai_credits_unavailable',
  },
  {
    name: 'a gateway-only model where an organization allows only its own',
    model: CREDITS_MODEL,
    tab: ORG_CHAT,
    organization: ORG_A,
    gateway: 'only its models',
    route: 'aiCredits',
    asked: [],
    refusal: 'billing_model_gateway_unavailable',
  },
];

const ORG_IDS = [ORG_A, ORG_B];
const GATEWAY_MODEL = {
  family: 'custom',
  recommendedHarness: 'claude' as const,
  contextWindow: 200_000,
  supportsPromptCaching: true,
  supportedThinkingLevels: [],
  toolSchemaProfile: 'standard' as const,
};
const GATEWAY_ENTRIES = [...ORG_IDS.map(teamModelOf), CREDITS_MODEL].map(
  (id) => ({ ...GATEWAY_MODEL, id, label: id }),
);
const GATEWAY_ROUTES = [
  ...ORG_IDS.map((organizationId) => ({
    ...GATEWAY_MODEL,
    modelId: teamModelOf(organizationId),
    gatewayId: 'team/sonnet',
    gatewayOnly: true,
    origin: 'org-gateway' as const,
    baseUrl: 'https://gateway.example.test',
    organizationId,
  })),
  {
    ...GATEWAY_MODEL,
    modelId: CREDITS_MODEL,
    gatewayId: 'hosted/only',
    gatewayOnly: true,
  },
];

const ROUTING = '../../agents/ai-credits-routing';
const CODEX_PROXY = '../../agents/codex-gateway-proxy-service';
const MOCKED = [
  ROUTING,
  CODEX_PROXY,
  '../../account-proxy/quota-recovery',
  '../../account-proxy/quota-wait',
  '../../account-proxy/service',
  '../../agents/user-supplied-credential',
  '../../agents/work-owner',
  '../../auth/provider-auth-state',
  '../../canopy-cloud/config',
  '../../ipc/settings',
  '../../lib/canopy-cloud-account-store',
  '../../lib/daemon-account-proxy-route',
  '../../lib/model-gateway-credential-store',
  '../../lib/model-gateway-device-use',
  '../../lib/model-gateway-state',
  '../../lib/model-policy-state',
  '../../lib/preferences-store',
  '../../lib/sidebar-items',
  '../../lib/workspace-persistence',
  '../model-gateway-custody-callers',
  '@canopy/core-runtime/node/agent/providers/codex',
  '@canopy/core-runtime/node/agent/session',
] as const;

const storedPins = ({
  direct,
  pending: waiting,
}: AccountProxyPinState): string =>
  JSON.stringify({
    version: 1,
    pins: {},
    direct: Object.fromEntries(direct.map(({ key, value }) => [key, value])),
    pending: Object.fromEntries(waiting.map(({ key, value }) => [key, value])),
  });

interface World {
  credits?: RouteCase['credits'];
  signedOut?: boolean;
  preferences: Partial<PreferencesData>;
  pins: AccountProxyPinState;
  owner: WorkOwner;
  gateway?: RouteCase['gateway'];
}

function claudeProxy(
  world: World,
): PreferencesData['accountProxyConnection'] | null {
  const settings = accountProxySettings(world.preferences);
  return settings.optedIn && settings.routeClaude ? settings.connection : null;
}

function mockMainReads(world: World): void {
  jest.doMock('../../account-proxy/quota-recovery', () => ({
    canResumeAccountProxyChat: (): boolean => false,
  }));
  jest.doMock('../../account-proxy/quota-wait', () => ({
    waitForAccountProxyCapacity: (): Promise<void> => Promise.resolve(),
  }));
  jest.doMock('../../account-proxy/service', () => ({
    accountProxyRoutesHarnessNow: (harness: string): boolean =>
      harness === 'claude' && Boolean(claudeProxy(world)),
    accountProxyConnectionRouting: (): Promise<unknown> =>
      Promise.resolve(claudeProxy(world) ?? null),
    getAccountProxyRouteTarget: (): Promise<unknown> => {
      const connection = claudeProxy(world);
      return Promise.resolve(
        connection
          ? {
              connection,
              clientKey: null,
              keepChatOnOneAccount: false,
              readyAccounts: 1,
              noUsableAccounts: null,
            }
          : null,
      );
    },
    setAccountProxyRouteFactsReader: (): void => undefined,
  }));
  jest.doMock('../../agents/user-supplied-credential', () => ({
    hasUserSuppliedProviderCredential: (): boolean => false,
  }));
  jest.doMock('../../agents/work-owner', () => ({
    prepareSessionWorkOwner: (): unknown => ({
      owner: Promise.resolve({ kind: 'personal' }),
      commit: (): boolean => true,
    }),
  }));
  jest.doMock('../../auth/provider-auth-state', () => ({
    isProviderNativelyAuthenticatedForRouting: (): Promise<boolean> =>
      Promise.resolve(world.signedOut !== true),
  }));
  jest.doMock('../../canopy-cloud/config', () => ({
    getCanopyCloudBaseUrl: (): string => 'https://cloud.example.test',
  }));
  jest.doMock('../../ipc/settings', () => ({
    loadNativeAiCreditsAvailability: (): Promise<unknown> =>
      Promise.resolve({
        personalEligible: world.credits !== 'no balance',
        orgSpendable: false,
      }),
  }));
  jest.doMock('../../lib/canopy-cloud-account-store', () => ({
    loadCanopyCloudAccount: (): Promise<unknown> =>
      Promise.resolve(
        world.credits === 'signed out'
          ? null
          : { apiKey: 'test-key', account: { id: 'acct-1' } },
      ),
    isCanopyCloudAccountReadDegraded: (): boolean => false,
    subscribeCanopyCloudAccountChanges: (): (() => void) => () => undefined,
  }));
  jest.doMock('../../lib/daemon-account-proxy-route', () => ({
    daemonAccountProxy: {
      loadPins: (): Promise<unknown> =>
        Promise.resolve({ revision: null, state: world.pins }),
      savePins: (): Promise<unknown> =>
        Promise.resolve({ revision: 'b'.repeat(64) }),
    },
  }));
  jest.doMock('../model-gateway-custody-callers', () => ({
    createModelGatewayLeaseLedger: (): unknown => ({
      remember: (): string => 'lease:1',
      identityFor: (): undefined => undefined,
    }),
    leaseModelGatewayCredential: (): Promise<unknown> =>
      Promise.resolve(
        world.gateway === 'no key' ? null : { token: 'gateway-key' },
      ),
    rejectLeasedModelGatewayCredential: (): Promise<boolean> =>
      Promise.resolve(false),
  }));
  jest.doMock('../../lib/model-gateway-credential-store', () => ({}));
  jest.doMock('../../lib/model-gateway-device-use', () => ({}));
  jest.doMock('../../lib/model-gateway-state', () => ({
    checkModelGatewayRoute: (): Promise<unknown> =>
      Promise.resolve({ ok: true }),
    getModelGatewayRequirementForOwner: (): Promise<unknown> =>
      Promise.resolve(
        world.gateway === 'only its models'
          ? { kind: 'enforced', organizationIds: [ORG_A] }
          : { kind: 'unrestricted' },
      ),
  }));
  jest.doMock('../../lib/model-policy-state', () => ({
    isModelBlockedByCurrentPolicy: (): boolean => false,
  }));
  jest.doMock('../../lib/preferences-store', () => ({
    readPreferencesFile: (): Promise<unknown> =>
      Promise.resolve(world.preferences),
    readPreferencesFileDetailed: (): Promise<unknown> =>
      Promise.resolve({
        authority: 'primary',
        preferences: world.preferences,
      }),
  }));
  jest.doMock('../../lib/sidebar-items', () => ({
    readWorkspaceIndexEntry: (): Promise<null> => Promise.resolve(null),
  }));
  jest.doMock('../../lib/workspace-persistence', () => ({
    readWorkspaceOwnership: (): Promise<null> => Promise.resolve(null),
    readWorkspaceWorktrees: (): Promise<unknown[]> => Promise.resolve([]),
  }));
  jest.doMock('@canopy/core-runtime/node/agent/providers/codex', () => ({
    getCodexGatewayProxyService: (): unknown => ({
      registerRoute: (): Promise<unknown> =>
        Promise.resolve({
          baseUrl: BROKER_ENV.ANTHROPIC_BASE_URL,
          token: 'route-token',
        }),
    }),
  }));
  jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
    ...jest.requireActual<object>('@canopy/core-runtime/node/agent/session'),
    getActiveChatIds: (): string[] => [],
    subscribeChatSessionActivity: (): (() => void) => () => undefined,
  }));
}

interface MainModules {
  readonly routing: typeof AiCreditsRoutingModule;
  readonly pins: ChatPinsModule;
  readonly chatTurnPayer: typeof DaemonOwnerModule.chatTurnPayer;
  readonly names: typeof GatewayModelsModule;
}

const releasedFactory = (): object => ({});

function releaseMocks(paths: readonly string[]): void {
  for (const path of paths) {
    jest.doMock(path, releasedFactory);
    jest.dontMock(path);
  }
}

export function describeDaemonTurnRouteParity(): void {
  describe("the daemon reads a Claude turn's billing route as main's resolver does (CAN-6997 r5 I-1)", () => {
    const world: World = {
      preferences: {},
      pins: NO_PINS,
      owner: { kind: 'personal' },
    };
    let main: MainModules | undefined;
    let dataRoot = '';

    beforeAll(async () => {
      dataRoot = await mkdtemp(join(tmpdir(), 'route-parity-'));
      initAiGatewayModels([...GATEWAY_ENTRIES], [...GATEWAY_ROUTES]);
      await jest.isolateModulesAsync(async () => {
        mockMainReads(world);
        const catalog = await import('@canopy/execution-engine/model-catalog');
        catalog.initClaudeModels([
          { id: DEFAULT_CLAUDE_MODEL, label: 'Claude (golden)' },
          { id: UNSERVED_MODEL, label: 'Claude (subscription only)' },
          { id: CREDITS_ONLY_MODEL, label: 'Claude (credits only)' },
        ]);
        const names =
          await import('@canopy/execution-engine/lib/gateway-model-availability');
        names.initOrgGatewayModelAliases({
          [TEAM_MODEL]: Object.fromEntries(
            ORG_IDS.map((id) => [id, teamModelOf(id)]),
          ),
        });
        catalog.initAiGatewayModels(
          [...GATEWAY_ENTRIES],
          [
            ...GATEWAY_ROUTES,
            {
              modelId: DEFAULT_CLAUDE_MODEL,
              gatewayId: `anthropic/${DEFAULT_CLAUDE_MODEL}`,
              family: 'anthropic',
              recommendedHarness: 'claude',
              gatewayOnly: false,
              contextWindow: 1_000_000,
              supportsPromptCaching: true,
              supportedThinkingLevels: ['off', 'medium', 'high'],
              toolSchemaProfile: 'standard',
            },
            {
              modelId: CREDITS_ONLY_MODEL,
              gatewayId: `anthropic/${CREDITS_ONLY_MODEL}`,
              family: 'anthropic',
              recommendedHarness: 'claude',
              gatewayOnly: true,
              contextWindow: 1_000_000,
              supportsPromptCaching: true,
              supportedThinkingLevels: ['off'],
              toolSchemaProfile: 'standard',
            },
          ],
        );
        const routing = await import('../../agents/ai-credits-routing');
        const lazy = await import('../../account-proxy/chat-pins-lazy');
        const { chatTurnPayer } = await import('../electron-daemon-owner');
        main = { routing, pins: lazy.chatPins(), chatTurnPayer, names };
        for (const [path, loaded] of Object.entries({
          [ROUTING]: routing,
          [CODEX_PROXY]: {
            getCodexGatewayProxyService: (): unknown => ({
              unregisterRoutesForSession: (): void => undefined,
            }),
          },
        }))
          jest.doMock(path, () => loaded);
      });
    }, 120_000);

    afterAll(async () => {
      main = undefined;
      initAiGatewayModels([], []);
      releaseMocks(MOCKED);
      await rm(dataRoot, { recursive: true, force: true });
    });

    async function launch({
      tab = {},
      route,
      model: chatModel = DEFAULT_CLAUDE_MODEL,
      noComposer,
      shown = route,
      mainGone,
      atLimit,
      organization,
      gateway,
    }: RouteCase &
      Partial<Pick<RefusedCase, 'shown' | 'mainGone' | 'atLimit'>>): Promise<{
      readonly daemon: WorkerAgentTurnCredentialRoute | undefined;
      readonly main: WorkerAgentTurnCredentialRoute | undefined;
      readonly vouched: boolean;
      readonly leased: readonly string[];
      readonly asked: readonly WorkerAgentTurnCredentialRoute[];
      readonly refusal: string | undefined;
    }> {
      if (!main) throw new Error("Main's resolver did not load.");
      const { routing } = main;
      let daemonRoute: WorkerAgentTurnCredentialRoute | undefined;
      let mainRoute: WorkerAgentTurnCredentialRoute | undefined;
      const leased: string[] = [];
      const asked: WorkerAgentTurnCredentialRoute[] = [];
      const issuer = createDaemonTurnCredentialIssuer({
        testProfile: () => Promise.resolve(undefined),
        nativeAuthenticated: () => Promise.resolve(true),
        userSuppliedCredential: () => Promise.resolve(false),
        servesBilling: () => true,
        workOwner: () =>
          Promise.resolve({ owner: world.owner, commit: () => true }),
        routing: createTurnRouting(
          async (
            request,
            binding,
            signal,
            chat,
          ): Promise<AiCreditsRoutingModule.AiCreditsRoutingOverride | null> => {
            const routed = await routing.resolveAiCreditsRoutingOverride(
              request.model,
              request.provider,
              chat.chatRouting,
              `daemon-agent-owner:${request.turnRunId}`,
              {
                accountProxyParentSessionId: CHAT_KEY,
                ...(chat.subscriptionBillingOverride === true && {
                  subscriptionBillingOverride: true,
                }),
                environmentRuntime: 'agent',
                checkpointProxyQuota: true,
                signal,
                workspaceId: binding.scope.workspaceId,
                worktreeId: binding.scope.worktreeId,
                workOwner: request.workOwner,
                onModeCreditsUnavailable: chat.onModeCreditsUnavailable,
              },
            );
            mainRoute = !routed
              ? 'native'
              : routed.accountProxyRouted
                ? 'accountProxy'
                : routed.modelGatewayRouted
                  ? 'modelGateway'
                  : 'aiCredits';
            return routed;
          },
        ),
        quotaReached: () => Promise.resolve(atLimit === true),
        leaseRoute: ({ route }) => {
          leased.push(route);
          return Promise.resolve({
            envOverride: { ...BROKER_ENV },
            aiCreditsRouted: route !== 'accountProxy',
            ...(route === 'accountProxy' && { accountProxyRouted: true }),
            ...(route === 'modelGateway' && { modelGatewayRouted: true }),
            release: () => undefined,
          });
        },
      });
      const credentials = createDaemonTurnCredentials({
        owner: {
          raise: async (
            request: WorkerAgentHostActionRequest,
            signal: AbortSignal,
          ): Promise<WorkerAgentHostResult> => {
            if (
              request.kind !== 'owner.turnCredential.attest' &&
              request.kind !== 'owner.turnCredential.release'
            )
              throw new Error('Not a turn credential request.');
            if (request.kind === 'owner.turnCredential.attest') {
              daemonRoute = request.binding.route;
              asked.push(request.binding.route);
              if (mainGone) throw new Error('Main is gone.');
            }
            try {
              return (await issuer.answer(request, signal)).result;
            } catch (error) {
              const reason = turnCredentialRefusalReason(error);
              return {
                status: 'failure',
                message: error instanceof Error ? error.message : 'Refused.',
                ...(reason && { reason }),
              };
            }
          },
          onOwnerLost: () => (): undefined => undefined,
          readsTurnBilling: () => true,
        },
      });
      const facts = createDaemonChatTurnFacts({
        dataRoot,
        environment: () => ({}),
        getRepository: () => ({
          getState: (): never =>
            Promise.resolve({
              tabsFile: {
                tabs: [
                  {
                    id: 'chat-1',
                    kind: 'chat',
                    providerType: 'claude',
                    model: chatModel,
                    ...tab,
                  },
                ],
              },
            }) as never,
        }),
        preferences: () => Promise.resolve(world.preferences),
        providerAuth: () =>
          ({
            providers: {
              claude: {
                lastConfirmedStatus: {
                  authenticated: world.signedOut !== true,
                },
              },
            },
          }) as never,
        credentials: () => credentials,
        gatewayModels: gatewayModelsFor({
          organizations: organization === undefined ? [] : [organization],
          enforced: gateway === 'only its models',
          hosted: [CREDITS_MODEL, CREDITS_ONLY_MODEL],
          owner: world.owner,
        }).models,
      });
      const fact = await facts.credential(
        {
          scope: SCOPE,
          chatId: 'chat-1',
          messageId: 'm-1',
          eventNamespace: 'ns',
          admissionGeneration: 1,
          attemptRef: 'attempt-1',
        },
        {
          model: { selectedModelId: null },
          billing: noComposer
            ? { from: 'no_composer', sender: 'voice' }
            : {
                from: 'composer',
                displayed: SHOWN_AS[shown],
                choice: chatTurnBillingChoice(tab, Date.now()),
              },
        } as never,
      );
      credentials.close();
      issuer.releaseAll();
      return {
        daemon: daemonRoute,
        main: mainRoute,
        vouched: fact?.equivalentCredentials === true,
        leased,
        asked,
        refusal: fact?.billingRefusal,
      };
    }

    async function enter(each: RouteCase): Promise<void> {
      if (!main) throw new Error("Main's resolver did not load.");
      world.preferences = {
        aiCreditsRoutingMode: 'off',
        ...each.preferences,
      };
      world.credits = each.credits;
      world.signedOut = each.signedOut;
      world.pins = each.pins ?? NO_PINS;
      world.gateway = each.gateway;
      world.owner =
        each.organization === undefined
          ? { kind: 'personal' }
          : { kind: 'organization', organizationId: each.organization };
      await writeFile(
        join(dataRoot, 'account-proxy-chat-pins.json'),
        storedPins(world.pins),
      );
      main.pins.resetAccountProxyChatPinsForTests();
      main.routing.clearAiCreditsRoutingContextCache();
      main.routing.setAiCreditsRoutingModeCache(
        world.preferences.aiCreditsRoutingMode ?? 'off',
      );
    }

    it.each(
      [...CASES, ...APP_READ_CASES, ...UNPAID_CASES, ...GATEWAY_CASES].map(
        (each) => [each.name, each] as const,
      ),
    )('%s', async (_name, each) => {
      await enter(each);
      const billed = each.route !== 'native';
      await expect(launch(each)).resolves.toEqual({
        daemon: each.route,
        main: each.route,
        vouched: true,
        leased: billed ? [each.route] : [],
        asked: [each.route],
        refusal: undefined,
      });
    });

    it.each(
      [...CASES, ...UNPAID_CASES].map((each) => [each.name, each] as const),
    )(
      'an answer to a question names the same payer for %s',
      async (_name, each) => {
        await enter(each);
        const { tab = {}, model = DEFAULT_CLAUDE_MODEL } = each;
        await expect(
          main?.chatTurnPayer('claude', model, {
            ...SCOPE,
            chatId: 'chat-1',
            chatRouting: WorkerAgentTurnChatRoutingSchema.safeParse(
              tab.aiCreditsRouting,
            ).data,
            subscriptionBillingOverride:
              tab.subscriptionBillingOverride === true,
          }),
        ).resolves.toBe(SHOWN_AS[each.route]);
      },
    );

    it.each(UNPAID_CASES.map((each) => [each.name, each] as const))(
      '%s, sent without a composer',
      async (_name, each) => {
        await enter(each);
        await expect(launch({ ...each, noComposer: true })).resolves.toEqual({
          daemon: 'native',
          main: 'native',
          vouched: true,
          leased: [],
          asked: ['aiCredits', 'native'],
          refusal: undefined,
        });
      },
    );

    it.each(REFUSED_CASES.map((each) => [each.name, each] as const))(
      'refuses %s',
      async (_name, each) => {
        await enter(each);
        await expect(launch(each)).resolves.toMatchObject({
          main: each.mainGone ? undefined : each.route,
          vouched: false,
          leased: [],
          asked: each.asked,
          refusal: each.refusal,
        });
      },
    );

    it.each(GATEWAY_REFUSED_CASES.map((each) => [each.name, each] as const))(
      'refuses %s, and asks for no other payer',
      async (_name, each) => {
        await enter(each);
        await expect(launch(each)).resolves.toMatchObject({
          vouched: false,
          leased: [],
          asked: each.asked,
          refusal: each.refusal,
        });
      },
    );

    it('gives a short name the full ID that main gives it, for every owner', async () => {
      const owners: readonly WorkOwner[] = [
        { kind: 'personal' },
        { kind: 'organization', organizationId: ORG_A },
        { kind: 'organization', organizationId: ORG_B },
      ];
      for (const owner of owners) {
        const named = main?.names.resolveOwnerGatewayModelId(TEAM_MODEL, owner);
        const { models } = gatewayModelsFor({
          organizations: [ORG_A, ORG_B],
          owner,
        });
        await expect(
          models.resolve(TEAM_MODEL, { scope: SCOPE }),
        ).resolves.toMatchObject(
          named === TEAM_MODEL
            ? { kind: 'unconfirmed' }
            : { kind: 'organization', model: named },
        );
      }
    });
  });
}
