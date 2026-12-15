import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { query as claudeQuery } from '@anthropic-ai/claude-agent-sdk';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import type { ChatTabsFile } from '@canopy/desktop-shared/types';
import type * as DesktopSharedTypesModule from '@canopy/desktop-shared/types';
import type { ChildToolLiveness } from '@canopy/agent-transcript';
import type * as AiCreditsRoutingModule from '../agents/ai-credits-routing';
import type {
  GatewayModelEntry,
  WorkOwner,
} from '@canopy/protocol/llm-gateway';
import {
  managedAiCreditsChildValues,
  managedAiCreditsAttributionHeaders,
} from '@canopy/core-runtime/node/pipeline/host';
import type * as ClaudeModAdmissionLaunchModule from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import type * as SessionManagerModule from '@canopy/desktop-shared/node/agent/session/session-manager';
import type * as LedgerToolsRuntimeModule from '../canopy-tools/ledger-tools-runtime';
import type * as PreferencesStoreModule from '../lib/preferences-store';
import { subscribeCommittedPreferences } from '../lib/preferences-committed';
import {
  flushPreferencesWrites,
  readPreferencesFile,
  updatePreferencesFile,
} from '../lib/preferences-store';
import type * as WorkOwnerModule from '../agents/work-owner';
import * as preferencesStore from '../lib/preferences-store';
import * as modelPolicyState from '../lib/model-policy-state';
import * as modelGatewayState from '../lib/model-gateway-state';
import * as cloudAccountStore from '../lib/canopy-cloud-account-store';
import * as gatewayAvailability from '@canopy/execution-engine/lib/gateway-model-availability';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import type { AccountProxySessionRoute } from '../account-proxy/routing';
import type { CanopyWorktreeSessionRoute } from '../mcp/http-proxy-service';
import type {
  AgentProvider,
  AgentSession,
  AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';

// Retained Claude and Ollama (Claude harness) turn behavior on the local
// worker (CAN-4116): sessions are constructed only through the worker-owned
// Claude runtime and created and prompted inside a worker turn run, the way
// the CAN-4115 posted expressions run them. The SDK and the process host are
// scripted; everything between them is the production session.

type MockQuery = (params: {
  prompt: AsyncIterable<unknown>;
  options?: Parameters<typeof claudeQuery>[0]['options'];
}) => unknown;

const mockQuery: jest.MockedFunction<MockQuery> = jest.fn();
const mockSpawnClaudeCodeProcessOffMain = jest.fn();
const mockWithholdClaudeProcessStdoutCreditUntil = jest.fn();
const mockResolveClaudeCompatibleInvocation = jest.fn();
const mockLoadCachedInventory = jest.fn(() => Promise.resolve(null));
const mockApprovalCheck = jest.fn();
const mockGetChildToolLiveness = jest.fn<
  ChildToolLiveness,
  [string, string, string]
>(() => ({ kind: 'no-live-session' }));
const mockPlanTrackingTabs = jest.fn<Promise<ChatTabsFile>, []>(() =>
  Promise.resolve({ version: 1, tabs: [], activeTabId: '' }),
);
const mockResolveSessionWorkOwner = jest.fn<
  ReturnType<typeof WorkOwnerModule.resolveSessionWorkOwner>,
  Parameters<typeof WorkOwnerModule.resolveSessionWorkOwner>
>(() => Promise.resolve({ kind: 'personal' as const }));

jest.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: class MockBrowserWindow {
    public isDestroyed(): boolean {
      return false;
    }
  },
}));
jest.mock('../agents/claude-process-host-runner', () => ({
  get spawnClaudeCodeProcessOffMain(): typeof mockSpawnClaudeCodeProcessOffMain {
    return mockSpawnClaudeCodeProcessOffMain;
  },
  get withholdClaudeProcessStdoutCreditUntil(): typeof mockWithholdClaudeProcessStdoutCreditUntil {
    return mockWithholdClaudeProcessStdoutCreditUntil;
  },
}));
jest.mock('../agents/delegation/gate', () => ({
  managedDelegationEnabled: jest.fn(() => false),
}));
jest.mock('../agents/delegation/service', () => ({
  createManagedDelegationSession: jest.fn(),
}));
jest.mock('@anthropic-ai/claude-agent-sdk', () => ({
  get query(): typeof mockQuery {
    return mockQuery;
  },
  createSdkMcpServer: jest.fn((configuration: unknown) => configuration),
  tool: jest.fn((name: string) => ({ name })),
}));
jest.mock('../lib/process-kill', () => ({
  killChildProcessGroup: jest.fn(),
}));
jest.mock('../account-proxy/switch-events', () => ({
  watchAccountProxySwitches: jest.fn(() => (): void => undefined),
}));
jest.mock('../account-proxy/routing', () => ({
  resolveAccountProxySessionRoute:
    (): Promise<AccountProxySessionRoute | null> => Promise.resolve(null),
  previewAccountProxySessionRoute: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../lib/preferences-store', () => ({
  ...jest.requireActual<typeof PreferencesStoreModule>(
    '../lib/preferences-store',
  ),
  readLocalMemoryEnabledPreference: jest.fn(() => Promise.resolve(false)),
  readPreferencesFileDetailed: jest.fn<
    ReturnType<typeof PreferencesStoreModule.readPreferencesFileDetailed>,
    Parameters<typeof PreferencesStoreModule.readPreferencesFileDetailed>
  >(),
  readLatestPreferencesFile: jest.fn(() =>
    Promise.resolve(
      jest.requireActual<typeof PreferencesStoreModule>(
        '../lib/preferences-store',
      ).DEFAULT_PREFERENCES,
    ),
  ),
}));
jest.mock('../pipelines/config-paths', () => ({
  getBundledClaudeBinaryPath: jest.fn(() => '/mock/claude'),
  getBundledRtkBinaryPath: jest.fn(() => '/mock/rtk'),
  getBundledRgBinaryPath: jest.fn(() => '/mock/rg'),
  getEnhancedEnv: jest.fn(() => ({ ...process.env })),
  getRtkManagedEnv: jest.fn(() => ({ RTK_TELEMETRY_DISABLED: '1' })),
}));
// The moved Claude session imports these from the execution engine directly.
jest.mock('@canopy/execution-engine/pipelines/config-paths', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@canopy/execution-engine/pipelines/config-paths',
  ),
  getBundledClaudeBinaryPath: jest.fn(() => '/mock/claude'),
  getBundledRtkBinaryPath: jest.fn(() => '/mock/rtk'),
  getBundledRgBinaryPath: jest.fn(() => '/mock/rg'),
  getEnhancedEnv: jest.fn(() => ({ ...process.env })),
  getRtkManagedEnv: jest.fn(() => ({ RTK_TELEMETRY_DISABLED: '1' })),
}));
jest.mock('../plugins/plugin-resolver', () => ({
  cleanupWorktreeChatPluginDirs: jest.fn(),
  resolvePlugins: jest.fn().mockResolvedValue({
    sdkPlugins: [],
    skillPluginDir: null,
    selectedCapabilityRoots: [],
    codexProcessEnv: {},
    codexMcpServers: {},
    mcpServers: {},
    warnings: [],
  }),
}));
// Mod admission reads the real Claude config before each launch; this golden
// runs with it off, and the admission goldens cover it.
jest.mock(
  '@canopy/desktop-shared/node/claude/claude-mod-admission-launch',
  () => ({
    ...jest.requireActual<typeof ClaudeModAdmissionLaunchModule>(
      '@canopy/desktop-shared/node/claude/claude-mod-admission-launch',
    ),
    resolveClaudeModAdmissionContext: (): Promise<undefined> =>
      Promise.resolve(undefined),
    resolveClaudeModAdmissionLaunch: (): Promise<undefined> =>
      Promise.resolve(undefined),
  }),
);
jest.mock('../plugins/invocable-inventory-service', () => ({
  get loadCachedInventory(): typeof mockLoadCachedInventory {
    return mockLoadCachedInventory;
  },
}));
jest.mock('../plugins/global-plugin-overlay', () => ({
  resolveEffectiveChatPluginContext: jest.fn((selections?: unknown) =>
    Promise.resolve({
      selections: selections ?? {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      },
    }),
  ),
}));
// The routes sessions register, so a test can read the one its chat got.
const mockRegisteredRoutes: CanopyWorktreeSessionRoute[] = [];
jest.mock('../mcp/http-proxy-service', () => ({
  getMcpHttpProxyService: jest.fn(() => ({
    registerCanopyWorktreeSessionRoute: jest.fn(
      (route: CanopyWorktreeSessionRoute): Promise<string> => {
        mockRegisteredRoutes.push(route);
        return Promise.resolve('session-route');
      },
    ),
    unregisterCanopyWorktreeSessionRoute: jest.fn(),
    unregisterRoutesForSession: jest.fn(),
    getCanopyWorktreeMcpUrl: jest.fn(
      (sessionKey: string) =>
        `http://127.0.0.1:4567/mcp/${encodeURIComponent(sessionKey)}`,
    ),
    getCanopyWorktreeUiMcpUrl: jest.fn(
      (sessionKey: string) =>
        `http://127.0.0.1:4567/mcp/${encodeURIComponent(sessionKey)}/ui`,
    ),
  })),
}));
// AI credits routing and the moved Claude session read the gateway proxy from
// core-runtime; main's re-export answers with the same spy.
jest.mock('@canopy/core-runtime/node/agent/providers/codex', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@canopy/core-runtime/node/agent/providers/codex',
  ),
  getCodexGatewayProxyService: jest.fn(() => ({
    registerRoute: jest.fn(() =>
      Promise.resolve({ routeId: 'route-id', baseUrl: 'http://127.0.0.1' }),
    ),
    unregisterRoutesForSession: jest.fn(),
  })),
}));
jest.mock('../agents/codex-gateway-proxy-service', () => ({
  getCodexGatewayProxyService: jest.requireMock<{
    getCodexGatewayProxyService: unknown;
  }>('@canopy/core-runtime/node/agent/providers/codex')
    .getCodexGatewayProxyService,
}));
jest.mock('../mcp/script-output', () => ({
  loadScriptOutputSnapshot: jest.fn(),
}));
jest.mock('../mcp/pending-requests', () => ({
  rejectAllForSession: jest.fn(),
  createPendingRequest: jest.fn(() => new Promise(() => {})),
  resolveRequest: jest.fn(),
  rejectRequest: jest.fn(),
}));
jest.mock('@canopy/desktop-shared/node/code-graph/service', () => ({
  getCodeGraphWorktreeService: (): { hasGraph: jest.Mock } => ({
    hasGraph: jest.fn(() => false),
  }),
}));
jest.mock('../mcp/plan-pending-requests', () => ({
  createPendingPlanExit: jest.fn(),
  rejectAllPlanExitsForSession: jest.fn(),
}));
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
jest.mock('@canopy/core-runtime/node/agent/session', () => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
  registerSession: jest.fn(),
  unregisterSession: jest.fn(),
  getSessionKeyOwnership: jest.fn(() => 'registered'),
  getSessionInstanceId: jest.fn(() => 'session-instance-1'),
  buildSessionKey: jest.fn(
    (p: string, w: string, c: string) => `${p}/${w}/${c}`,
  ),
  markTurnActive: jest.fn(),
  markTurnAwaitingUser: jest.fn(),
  markTurnIdle: jest.fn(),
  noteSessionMessageQueued: jest.fn(),
  recordSessionEvent: jest.fn(),
  markSessionTeardownCause: jest.fn(),
  get getChildToolLiveness(): typeof mockGetChildToolLiveness {
    return mockGetChildToolLiveness;
  },
  recordClaudeSessionCronHookInput: jest.fn(),
  createSessionPhaseTimer: jest.fn(() => jest.fn()),
  isSessionAiCreditsRouted: jest.fn(() => false),
  isSessionAccountProxyRouted: jest.fn(() => false),
  recordSessionAccountProxyRoute: jest.fn(),
  resetSessionLiveBackgroundTasks: jest.fn(),
  subscribeLiveBackgroundTasks: jest.fn(() => (): void => undefined),
  SessionUnavailableForTaskStopError: class SessionUnavailableForTaskStopError extends Error {},
}));
jest.mock('@canopy/desktop-shared/node/agent/session/session-manager', () =>
  jest.requireMock<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
);
jest.mock('../services/attention-tracker', () => ({
  getAttentionTracker: (): { mark: jest.Mock; clear: jest.Mock } => ({
    mark: jest.fn(),
    clear: jest.fn(),
  }),
}));
jest.mock('../lib/usage-limited-chats-registry', () => ({
  recordUsageLimitedChat: jest.fn(() => Promise.resolve()),
}));
jest.mock('../services/chat-state-service', () => ({
  getChatStateService: (): {
    commitPlanExit: jest.Mock;
    getCompatibilityTabs: typeof mockPlanTrackingTabs;
  } => ({
    commitPlanExit: jest.fn(() => Promise.resolve()),
    get getCompatibilityTabs(): typeof mockPlanTrackingTabs {
      return mockPlanTrackingTabs;
    },
  }),
}));
jest.mock(
  '@canopy/desktop-shared/node/claude/ollama-claude-compatible',
  () => ({
    get resolveClaudeCompatibleInvocation(): typeof mockResolveClaudeCompatibleInvocation {
      return mockResolveClaudeCompatibleInvocation;
    },
  }),
);
jest.mock('../lib/resolve-workspace-display-name', () => ({
  resolveWorkspaceRecordingSnapshot: jest.fn().mockResolvedValue({
    name: 'Workspace',
    type: 'single-repo',
  }),
}));
jest.mock('../auth/provider-auth-state', () => {
  const isProviderNativelyAuthenticated = jest.fn().mockResolvedValue(true);
  return {
    isProviderNativelyAuthenticated,
    isProviderNativelyAuthenticatedForRouting: isProviderNativelyAuthenticated,
    // Native auth is available unless a sign-in proved otherwise (CAN-9909
    // routing reads it while projecting a Claude worktree launch).
    peekProviderNativeAuthAvailability: (): Record<string, boolean> => ({}),
  };
});
jest.mock('../agents/ai-credits-routing', () => ({
  ...jest.requireActual<typeof AiCreditsRoutingModule>(
    '../agents/ai-credits-routing',
  ),
  getAiCreditsRoutingContext: jest.fn(),
  resolveAiCreditsAttribution: jest.fn().mockResolvedValue({}),
  resolveSessionAiCreditsAttribution: jest.fn(() => Promise.resolve({})),
  resolveOrgGatewayCredential: jest.fn(),
  markOrgGatewayCredentialRejected: jest.fn(() => Promise.resolve()),
}));
jest.mock('../agents/work-owner', () => ({
  ...jest.requireActual<typeof WorkOwnerModule>('../agents/work-owner'),
  get resolveSessionWorkOwner(): typeof mockResolveSessionWorkOwner {
    return mockResolveSessionWorkOwner;
  },
}));
jest.mock('../lib/plan-persistence', () => ({
  createTrackedPlan: jest.fn(),
  updateTrackedPlan: jest.fn(),
}));
jest.mock('../lib/window-send', () => ({
  sendToWindow: jest.fn(),
  sendToAllWindows: jest.fn(),
  sendToWindowDetailed: jest.fn(() => ({
    delivered: false,
    reason: 'no_window',
  })),
}));
jest.mock('../approvals/approval-service', () => ({
  createApprovalSession: jest.fn(() => ({
    check: mockApprovalCheck,
    setMode: jest.fn(),
    invalidatePending: jest.fn(),
    dispose: jest.fn(),
  })),
}));
jest.mock('../canopy-tools/ledger-tools-runtime', () => ({
  ...jest.requireActual<typeof LedgerToolsRuntimeModule>(
    '../canopy-tools/ledger-tools-runtime',
  ),
  mayExposeLedgerTools: jest.fn(() => false),
  openLedgerChatTools: jest.fn(() => Promise.resolve(null)),
}));
jest.mock('@canopy/desktop-shared/platform-capabilities', () => ({
  ...jest.requireActual<object>('@canopy/desktop-shared/platform-capabilities'),
  isOllamaSupportedOnPlatform: jest.fn(() => true),
}));
jest.mock('@canopy/desktop-shared/types', () => ({
  ...jest.requireActual<typeof DesktopSharedTypesModule>(
    '@canopy/desktop-shared/types',
  ),
}));

import {
  AgentOutsideWorkerError,
  currentAgentWorkerContext,
  runInAgentWorker,
  runInAgentWorkerSync,
  type AgentWorkerContext,
} from '../agent-runs/agent-worker-context';
import {
  getClaudeWorkerRuntime,
  type ClaudeHarnessProviderType,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-worker-runtime';
import { chatTurnOutcomeOf } from '../agent-runs/turn-runs';
import { interruptClaudeSessionForStop } from '@canopy/desktop-shared/node/agent/providers/claude/claude-session';
import { isRootTerminalChatEventData } from '../lib/chat-turn-audit';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import { sendToAllWindows, sendToWindow } from '../lib/window-send';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  agentHostHooks,
  AgentHostHooksAlreadyConfiguredError,
  configureAgentHostHooks,
} from '@canopy/core-runtime/node/agent/host-hooks';
import { installElectronAgentHostHooks } from '../agent-host-adapters/electron-agent-host';
import * as wakeLockServiceModule from '../power/wake-lock-service';
import type { AgentDelegationTranscript } from '@canopy/protocol/delegation';
import { createApprovalSession } from '../approvals/approval-service';
import * as sessionRuntime from '../canopy-tools/session-runtime';
import * as agentSecretRequests from '../agent-secrets/request-secrets';
import type {
  BrokerApprovalSessionInput,
  BrokerSecretsHost,
  BrokerUserAnswersRequest,
} from '../agents/agent-broker-port';

const TURN: AgentWorkerContext = { kind: 'turn', runId: 'turn-1' };
const CHAIN_UUID = '11111111-2222-4333-8444-555555555555';
const STEER_ATTEMPT = '22222222-3333-4444-8555-666666666666';
const OLLAMA_MODEL = 'ollama-llama3';
const OLLAMA_INVOCATION = {
  providerType: 'ollama',
  sdkModel: 'llama3',
  envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
};
const NATIVE_CAPABILITIES = [
  'msg_lifecycle_v1',
  'interrupt_receipt_v1',
  'interrupt_cancel_queued_v1',
];

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// Captured before any test installs fake timers, which replace the global Date.
const realDateNow = Date.now;
// Per wait, below Jest's default 5 s test timeout, so a test's one long wait
// reports a stall here rather than as a generic Jest timeout.
const FLUSH_UNTIL_DEADLINE_MS = 4_000;

/**
 * Yields event-loop turns until `done` holds. The bound is wall-clock, not a
 * turn count: a session's startup can wait on real I/O, which a loaded CI
 * shard delivers after an unpredictable number of turns.
 */
async function flushUntil(done: () => boolean): Promise<void> {
  const deadline = realDateNow() + FLUSH_UNTIL_DEADLINE_MS;
  while (!done()) {
    if (realDateNow() > deadline) {
      throw new Error(
        `flushUntil: condition not met within ${FLUSH_UNTIL_DEADLINE_MS} ms`,
      );
    }
    await flush();
  }
}

function getNoWindow(): null {
  return null;
}
const noWindowPort = windowAgentInterfacePort(getNoWindow);

function createGate(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(event: unknown, field: string): string | undefined {
  if (!isRecord(event)) return undefined;
  const value = event[field];
  return typeof value === 'string' ? value : undefined;
}

function claudeQueryParams(index = 0): Parameters<MockQuery>[0] {
  const params = mockQuery.mock.calls[index]?.[0];
  if (!params) throw new Error('Expected a Claude SDK query');
  return params;
}

interface ObservedEvent {
  readonly data: unknown;
  readonly context: AgentWorkerContext | undefined;
}

/** A session's event handler that records each frame and the worker context it ran in. */
function eventLog(): {
  events: ObservedEvent[];
  onEvent: (data: unknown) => void;
  seen: (predicate: (data: unknown) => boolean) => boolean;
} {
  const events: ObservedEvent[] = [];
  return {
    events,
    onEvent: (data: unknown): void => {
      events.push({ data, context: currentAgentWorkerContext() });
    },
    seen: (predicate) => events.some(({ data }) => predicate(data)),
  };
}

function isType(type: string): (data: unknown) => boolean {
  return (data) => readString(data, 'type') === type;
}

/** The Claude runtime's provider, constructed inside a turn run. */
async function providerInTurn(
  providerType: ClaudeHarnessProviderType,
): Promise<AgentProvider> {
  return runInAgentWorker(TURN, () =>
    getClaudeWorkerRuntime().providerFor(providerType, noWindowPort),
  );
}

async function openSession(
  providerType: ClaudeHarnessProviderType,
  chatId: string,
  onEvent: (data: unknown) => void,
  extra: Partial<AgentSessionOptions> = {},
): Promise<AgentSession> {
  const provider = await providerInTurn(providerType);
  return runInAgentWorkerSync(TURN, () =>
    provider.createSession(
      {
        cwd: '/tmp/repo',
        projectId: 'project',
        worktreeId: 'worktree',
        chatId,
        ...(providerType === 'ollama'
          ? { model: OLLAMA_MODEL, providerType: 'ollama' as const }
          : {}),
        ...extra,
      },
      onEvent,
      noWindowPort,
    ),
  );
}

function sendInTurn(session: AgentSession, text: string, id: string): void {
  runInAgentWorkerSync(TURN, () => {
    session.sendMessage(text, { userMessageId: id });
  });
}

interface ScriptedQuery {
  readonly cancelAsyncMessage: jest.Mock;
  readonly interrupt: jest.Mock;
}

/** Scripts the SDK query: `run` reads the streamed prompt and yields frames. */
function scriptQuery(
  run: (
    input: AsyncIterator<unknown>,
    params: Parameters<MockQuery>[0],
  ) => AsyncGenerator<unknown, void>,
  control: Partial<ScriptedQuery> = {},
): ScriptedQuery {
  const query: ScriptedQuery = {
    cancelAsyncMessage: control.cancelAsyncMessage ?? jest.fn(),
    interrupt:
      control.interrupt ??
      jest.fn(() => Promise.resolve({ cancelled: [], still_queued: [] })),
  };
  mockQuery.mockImplementation((params) => {
    const input = params.prompt[Symbol.asyncIterator]();
    return Object.assign(run(input, params), query, {
      applyFlagSettings: jest.fn().mockResolvedValue(undefined),
      setPermissionMode: jest.fn().mockResolvedValue(undefined),
      setModel: jest.fn().mockResolvedValue(undefined),
    });
  });
  return query;
}

function initFrame(
  sessionId: string,
  promptValue: unknown,
): Record<string, unknown> {
  const uuid = readString(promptValue, 'uuid');
  return {
    type: 'system',
    subtype: 'init',
    parent_tool_use_id: null,
    session_id: sessionId,
    ...(uuid ? { user_message_uuid: uuid } : {}),
    capabilities: NATIVE_CAPABILITIES,
  };
}

function lastRootTerminal(events: readonly ObservedEvent[]): unknown {
  return events
    .map(({ data }) => data)
    .filter((data) => isRootTerminalChatEventData(data, undefined))
    .at(-1);
}

beforeEach(() => {
  mockResolveClaudeCompatibleInvocation.mockResolvedValue(OLLAMA_INVOCATION);
  mockLoadCachedInventory.mockResolvedValue(null);
});

afterEach(() => {
  jest.clearAllMocks();
  mockQuery.mockReset();
  mockSpawnClaudeCodeProcessOffMain.mockReset();
  mockApprovalCheck.mockReset();
  mockResolveClaudeCompatibleInvocation.mockReset();
});

describe('daemon AI Credits child configuration parity (CAN-6997)', () => {
  const desktop = jest.requireActual<typeof AiCreditsRoutingModule>(
    '../agents/ai-credits-routing',
  );
  const baseUrl = 'http://127.0.0.1:12345/codex-gateway/fixture';
  const token = 'canopy-loopback-broker';
  const routeSecret = 'fixture-route-secret';
  const entry = (gatewayId: string): GatewayModelEntry => ({
    modelId: 'fixture-model',
    gatewayId,
    family: 'anthropic',
    recommendedHarness: 'claude',
    gatewayOnly: false,
    contextWindow: 200000,
    supportsPromptCaching: true,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'standard',
  });

  for (const guest of [false, true]) {
    for (const model of ['anthropic/claude-sonnet', 'openai/gpt-fixture']) {
      it(`matches desktop Claude settings (${model}, guest=${guest}) with attribution injected by the daemon`, () => {
        const upstream = desktop.buildClaudeProxyEnvForBaseUrl(
          entry(model),
          token,
          baseUrl,
          undefined,
          { guestPrincipal: guest },
        );
        const { ANTHROPIC_CUSTOM_HEADERS, ...env } = upstream;
        expect(ANTHROPIC_CUSTOM_HEADERS).toBeTruthy();
        expect(
          managedAiCreditsChildValues({
            harness: 'claude',
            runtimeModel: model,
            baseUrl,
            authToken: token,
            routeSecret,
            guest,
          }),
        ).toEqual({
          env: {
            ...env,
            ANTHROPIC_CUSTOM_HEADERS: `x-canopy-broker-secret: ${routeSecret}`,
          },
        });
      });
    }
  }

  it('matches the desktop Codex provider block, with no upstream key or child-controlled attribution', () => {
    const upstream = desktop.buildCodexProxyConfigObject(
      entry('openai/gpt-fixture'),
      baseUrl,
    );
    const providers = upstream.model_providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers))
      throw new Error('Desktop model providers were not configured.');
    const provider = providers.canopy_ai_credits;
    if (
      !provider ||
      typeof provider !== 'object' ||
      Array.isArray(provider) ||
      typeof provider.name !== 'string'
    )
      throw new Error('Desktop AI Credits provider was not configured.');
    const { http_headers, ...providerSettings } = provider;
    expect(http_headers).toBeTruthy();
    expect(
      managedAiCreditsChildValues({
        harness: 'codex',
        runtimeModel: 'openai/gpt-fixture',
        baseUrl,
        authToken: token,
        routeSecret,
        guest: false,
        providerName: provider.name,
      }),
    ).toEqual({
      env: { CANOPY_MODEL_BROKER_SECRET: routeSecret },
      codexConfig: {
        ...upstream,
        model_providers: {
          canopy_ai_credits: {
            ...providerSettings,
            env_key: 'CANOPY_MODEL_BROKER_SECRET',
          },
        },
      },
    });
  });

  it.each<WorkOwner>([
    { kind: 'personal' },
    {
      kind: 'organization',
      organizationId: '11111111-2222-4333-8444-555555555555',
    },
  ])('matches desktop attribution for %j, including Unicode names', (owner) => {
    const attribution = {
      workspaceName: 'Work / España',
      worktreeName: 'branch & notes',
      organizationProjectId: 'project-1',
    };
    const serializedOwner =
      owner.kind === 'personal' ? 'personal' : `org:${owner.organizationId}`;
    expect(
      managedAiCreditsAttributionHeaders(serializedOwner, attribution),
    ).toEqual(
      Object.fromEntries(
        desktop.attributionHeaderPairs({ ...attribution, workOwner: owner }),
      ),
    );
  });

  describe('managed launch inspection uses the desktop decision path', () => {
    let mode: 'off' | 'on' | 'on-quota';
    let unreadable: boolean;
    let blocked: boolean;
    let degraded: boolean;
    let gatewayOnly: boolean;
    beforeEach(() => {
      mode = 'on';
      unreadable = false;
      blocked = false;
      degraded = false;
      gatewayOnly = false;
      jest
        .mocked(preferencesStore.readPreferencesFileDetailed)
        .mockImplementation(() =>
          Promise.resolve({
            authority: unreadable ? 'unreadable' : 'ok',
            preferences: {
              ...preferencesStore.DEFAULT_PREFERENCES,
              aiCreditsRoutingMode: mode,
            },
          }),
        );
      jest
        .spyOn(modelGatewayState, 'getModelGatewayRequirementForOwner')
        .mockResolvedValue({ kind: 'unrestricted' });
      jest
        .spyOn(modelGatewayState, 'readLocalModelGatewayProjectionStatus')
        .mockResolvedValue({ ok: true, projection: null });
      jest
        .spyOn(modelGatewayState, 'checkModelGatewayRoute')
        .mockResolvedValue({ ok: true, orgRoute: false });
      jest
        .spyOn(modelPolicyState, 'readModelPolicyDecision')
        .mockImplementation(() => Promise.resolve({ blocked, degraded }));
      jest
        .spyOn(modelPolicyState, 'isStoredModelPolicyReadDegraded')
        .mockReturnValue(false);
      jest
        .spyOn(modelPolicyState, 'readOrgModelPolicyActivityForStoredAccount')
        .mockResolvedValue({ active: true, degraded: false });
      jest
        .spyOn(cloudAccountStore, 'isCanopyCloudAccountReadDegraded')
        .mockReturnValue(false);
      jest
        .spyOn(gatewayAvailability, 'resolveGatewayModelEntry')
        .mockImplementation(() => ({
          ...entry('anthropic/claude-sonnet'),
          gatewayOnly,
        }));
      jest
        .spyOn(gatewayAvailability, 'isUnavailableModelSelection')
        .mockReturnValue(false);
    });
    afterEach(() => {
      jest.restoreAllMocks();
      desktop.clearAiCreditsRoutingModeCache();
    });
    const inspect = (
      managed = true,
      cachedMode = mode,
    ): ReturnType<typeof desktop.inspectPipelineNativeRouting> => {
      desktop.setAiCreditsRoutingModeCache(cachedMode);
      return desktop.inspectPipelineNativeRouting(
        'fixture-model',
        'claude',
        { workOwner: { kind: 'personal' }, environmentRuntime: 'pipeline' },
        managed,
      );
    };
    it('admits explicit every-attempt credits, with the resolved gateway model and governance', async () => {
      await expect(inspect()).resolves.toEqual({
        kind: 'ai-credits',
        runtimeModel: 'anthropic/claude-sonnet',
        governed: true,
      });
      await expect(inspect(false)).resolves.toEqual({
        kind: 'app-dependent',
        reason: 'ai-credits',
      });
    });
    it('preserves governed native launches when credits are off', async () => {
      mode = 'off';
      await expect(inspect()).resolves.toEqual({
        kind: 'native',
        governed: true,
      });
    });
    it('does not freeze conditional on-quota consent into a surviving paid route', async () => {
      mode = 'on-quota';
      await expect(inspect()).resolves.toEqual({
        kind: 'app-dependent',
        reason: 'ai-credits',
      });
    });
    it('does not admit unreadable consent', async () => {
      unreadable = true;
      await expect(inspect()).resolves.toEqual({
        kind: 'app-dependent',
        reason: 'unknown',
      });
      expect(preferencesStore.readPreferencesFileDetailed).toHaveBeenCalled();
    });
    it('does not reuse cached paid consent after the authoritative choice is off', async () => {
      mode = 'off';
      await expect(inspect(true, 'on')).resolves.toEqual({
        kind: 'native',
        governed: true,
      });
      jest.mocked(getCodexGatewayProxyService).mockClear();
      await expect(
        desktop.resolveAiCreditsRoutingOverride(
          'fixture-model',
          'claude',
          undefined,
          'native-admission',
          { workOwner: { kind: 'personal' }, environmentRuntime: 'pipeline' },
        ),
      ).resolves.toBeNull();
      expect(getCodexGatewayProxyService).not.toHaveBeenCalled();
    });
    it('honors authoritative paid consent despite a stale off cache', async () => {
      await expect(inspect(true, 'off')).resolves.toEqual({
        kind: 'ai-credits',
        runtimeModel: 'anthropic/claude-sonnet',
        governed: true,
      });
    });
    it.each(['blocked', 'unknown'] as const)(
      'does not admit %s policy',
      async (state) => {
        blocked = state === 'blocked';
        degraded = state === 'unknown';
        await expect(inspect()).resolves.toEqual({
          kind: 'app-dependent',
          reason: 'policy',
        });
      },
    );
    it('does not admit policy whose activity re-read fails after the first read succeeds', async () => {
      mode = 'off';
      // A concurrent successful read may already have cleared the shared
      // degraded flag; the probe's own failed read still counts.
      jest
        .mocked(modelPolicyState.readOrgModelPolicyActivityForStoredAccount)
        .mockResolvedValue({ active: false, degraded: true });
      await expect(inspect()).resolves.toEqual({
        kind: 'app-dependent',
        reason: 'policy',
      });
    });
    it('keeps a mandatory gateway app-dependent rather than bypassing it', async () => {
      jest
        .mocked(modelGatewayState.getModelGatewayRequirementForOwner)
        .mockResolvedValue({ kind: 'enforced', organizationIds: ['org-1'] });
      await expect(inspect()).resolves.toEqual({
        kind: 'app-dependent',
        reason: 'gateway',
      });
    });
    it('does not mislabel a gateway-only model as a managed credits route', async () => {
      gatewayOnly = true;
      await expect(inspect()).resolves.toEqual({
        kind: 'app-dependent',
        reason: 'gateway',
      });
    });
  });
});

describe.each(['claude', 'ollama'] as const)(
  '%s sessions on the local worker',
  (providerType) => {
    it("streams every SDK frame to the session's event handler in order, inside the turn's worker context", async () => {
      const frames = [
        { type: 'assistant', marker: 'frame-2' },
        { type: 'assistant', marker: 'frame-3' },
        { type: 'stream_event', marker: 'frame-4' },
      ];
      scriptQuery(async function* (input) {
        const prompt = await input.next();
        if (prompt.done) return;
        yield { ...initFrame('stream', prompt.value), marker: 'frame-1' };
        yield {
          ...frames[0],
          parent_tool_use_id: null,
          session_id: 'stream',
          message: {
            id: 'msg-1',
            role: 'assistant',
            content: [{ type: 'text', text: 'one' }],
          },
        };
        yield {
          ...frames[1],
          parent_tool_use_id: null,
          session_id: 'stream',
          message: {
            id: 'msg-2',
            role: 'assistant',
            content: [{ type: 'text', text: 'two' }],
          },
        };
        yield {
          ...frames[2],
          parent_tool_use_id: null,
          session_id: 'stream',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'three' },
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'done',
          marker: 'frame-5',
          user_message_uuid: readString(prompt.value, 'uuid'),
        };
      });
      const log = eventLog();
      const session = await openSession(providerType, 'stream', log.onEvent);
      try {
        sendInTurn(session, 'Stream please', 'user-stream');
        await flushUntil(() => log.seen(isType('result')));

        const marked = log.events.filter(
          ({ data }) => readString(data, 'marker') !== undefined,
        );
        expect(marked.map(({ data }) => readString(data, 'marker'))).toEqual([
          'frame-1',
          'frame-2',
          'frame-3',
          'frame-4',
          'frame-5',
        ]);
        expect(marked.map(({ data }) => readString(data, 'type'))).toEqual([
          'system',
          'assistant',
          'assistant',
          'stream_event',
          'result',
        ]);
        for (const { context } of marked) expect(context).toEqual(TURN);
        if (providerType === 'ollama') {
          const options = claudeQueryParams().options;
          expect(options?.model).toBe('llama3');
          expect(options?.env?.ANTHROPIC_BASE_URL).toBe(
            'http://127.0.0.1:11434',
          );
        }
      } finally {
        await session.destroy();
      }
    });

    it('a resumed and a forked turn pass the SDK session id and fork options unchanged', async () => {
      scriptQuery(async function* () {
        await Promise.resolve();
        yield* [];
      });
      const resumed = await openSession(providerType, 'resumed', jest.fn(), {
        sdkSessionId: 'sdk-1',
      });
      await flushUntil(() => mockQuery.mock.calls.length > 0);
      const resumeOptions = claudeQueryParams(0).options;
      expect(resumeOptions).toEqual(
        expect.objectContaining({ resume: 'sdk-1' }),
      );
      expect(resumeOptions).not.toHaveProperty('forkSession');
      await resumed.destroy();

      const forked = await openSession(providerType, 'forked', jest.fn(), {
        sdkSessionId: 'sdk-1',
        claudeForkSession: true,
        claudeForkResumeAt: CHAIN_UUID,
      });
      await flushUntil(() => mockQuery.mock.calls.length > 1);
      expect(claudeQueryParams(1).options).toEqual(
        expect.objectContaining({
          resume: 'sdk-1',
          forkSession: true,
          resumeSessionAt: CHAIN_UUID,
        }),
      );
      await forked.destroy();
    });

    it('a tool approval keeps the turn running and resolves through the existing approval path', async () => {
      const approval = createGate();
      mockApprovalCheck.mockImplementation(async () => {
        await approval.promise;
        return { decision: 'allow' };
      });
      let permission: unknown;
      const permissionSettled = createGate();
      scriptQuery(async function* (input, params) {
        const prompt = await input.next();
        if (prompt.done) return;
        yield initFrame('approval', prompt.value);
        yield {
          type: 'assistant',
          parent_tool_use_id: null,
          session_id: 'approval',
          message: {
            id: 'msg-tool',
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'tool-1',
                name: 'Bash',
                input: { command: 'ls' },
              },
            ],
          },
        };
        const canUseTool = params.options?.canUseTool;
        if (!canUseTool) throw new Error('Expected canUseTool');
        permission = await canUseTool(
          'Bash',
          { command: 'ls' },
          {
            signal: new AbortController().signal,
            toolUseID: 'tool-1',
            requestId: 'request-1',
          },
        );
        permissionSettled.release();
        yield {
          type: 'user',
          parent_tool_use_id: null,
          session_id: 'approval',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' },
            ],
          },
        };
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'done',
          user_message_uuid: readString(prompt.value, 'uuid'),
        };
      });
      const log = eventLog();
      const session = await openSession(providerType, 'approval', log.onEvent);
      try {
        sendInTurn(session, 'Run ls', 'user-approval');
        await flushUntil(() => mockApprovalCheck.mock.calls.length > 0);
        expect(mockApprovalCheck).toHaveBeenCalledWith(
          { kind: 'command', command: 'ls', cwd: '/tmp/repo' },
          expect.objectContaining({ toolUseId: 'tool-1' }),
        );
        await flush();
        expect(log.seen(isType('result'))).toBe(false);
        expect(
          log.events.some(
            ({ data }) =>
              isRecord(data) &&
              data.type === 'user' &&
              JSON.stringify(data).includes('tool_result'),
          ),
        ).toBe(false);

        approval.release();
        await permissionSettled.promise;
        expect(permission).toEqual(
          expect.objectContaining({ behavior: 'allow' }),
        );
        await flushUntil(() => log.seen(isType('result')));
        const types = log.events.map(({ data }) => readString(data, 'type'));
        const toolUse = log.events.findIndex(({ data }) =>
          JSON.stringify(data).includes('"tool_use"'),
        );
        const toolResult = log.events.findIndex(({ data }) =>
          JSON.stringify(data).includes('"tool_result"'),
        );
        expect(toolUse).toBeGreaterThanOrEqual(0);
        expect(toolResult).toBeGreaterThan(toolUse);
        expect(types.lastIndexOf('result')).toBeGreaterThan(toolResult);
      } finally {
        approval.release();
        await session.destroy();
      }
    });

    it('a session outside a worker run is refused before any query starts', async () => {
      await expect(
        getClaudeWorkerRuntime().providerFor(providerType, noWindowPort),
      ).rejects.toBeInstanceOf(AgentOutsideWorkerError);
      const provider = await providerInTurn(providerType);
      expect(() =>
        provider.createSession(
          {
            cwd: '/tmp/repo',
            projectId: 'project',
            worktreeId: 'worktree',
            chatId: 'outside',
            ...(providerType === 'ollama' ? { model: OLLAMA_MODEL } : {}),
          },
          jest.fn(),
          noWindowPort,
        ),
      ).toThrow(AgentOutsideWorkerError);
      await flush();
      expect(mockQuery).not.toHaveBeenCalled();
    });
  },
);

describe('claude sessions on the local worker', () => {
  it('steering input reaches the live Claude query while the turn run is live', async () => {
    const steeringPulled = createGate();
    const allowResult = createGate();
    let steeringMessage: unknown;
    scriptQuery(async function* (input) {
      const prompt = await input.next();
      if (prompt.done) return;
      yield initFrame('steer', prompt.value);
      const steer = await input.next();
      if (steer.done) return;
      steeringMessage = steer.value;
      steeringPulled.release();
      const uuid = readString(steer.value, 'uuid');
      if (uuid)
        yield {
          type: 'command_lifecycle',
          command_uuid: uuid,
          state: 'queued',
        };
      await allowResult.promise;
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        user_message_uuid: readString(prompt.value, 'uuid'),
      };
    });
    const log = eventLog();
    const session = await openSession('claude', 'steer', log.onEvent);
    try {
      sendInTurn(session, 'Start a long turn', 'user-steer');
      await flushUntil(() => log.seen(isType('system')));
      if (!session.submitSteeringInput)
        throw new Error('Expected a steerable Claude session');
      expect(currentAgentWorkerContext()).toBeUndefined();
      const admission = await session.submitSteeringInput(
        'steer me',
        STEER_ATTEMPT,
        'user-1',
      );
      await steeringPulled.promise;

      expect(admission).toMatchObject({
        kind: 'accepted',
        attemptId: STEER_ATTEMPT,
      });
      expect(JSON.stringify(steeringMessage)).toContain('steer me');
      expect(readString(steeringMessage, 'type')).toBe('user');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    } finally {
      allowResult.release();
      await session.destroy();
    }
  });

  it('proves refusal of staged input when inherited defaults change before handoff (CAN-7350)', async () => {
    let normalizationEntered = false;
    const finishNormalization = createGate();
    const finishQuery = createGate();
    const sdkReadPending = createGate();
    let handedOver: unknown;
    let defaultsRevision = 0;
    const original = await readPreferencesFile();
    await updatePreferencesFile((previous) => ({
      providerModelConfigDefaults: {
        ...previous.providerModelConfigDefaults,
        claude: { thinkingLevel: 'low' },
      },
    }));
    scriptQuery(async function* (input) {
      const prompt = await input.next();
      if (prompt.done) return;
      yield initFrame('defaults-race', prompt.value);
      sdkReadPending.release();
      const steer = await input.next();
      if (!steer.done) {
        handedOver = steer.value;
        yield {
          type: 'command_lifecycle',
          command_uuid: readString(steer.value, 'uuid'),
          state: 'queued',
        };
      }
      await finishQuery.promise;
    });
    const log = eventLog();
    const session = await openSession('claude', 'defaults-race', log.onEvent);
    const unsubscribe = subscribeCommittedPreferences(() => {
      defaultsRevision += 1;
    });
    try {
      sendInTurn(session, 'Start a long turn', 'root-1');
      await flushUntil(() => log.seen(isType('system')));
      await sdkReadPending.promise;
      mockLoadCachedInventory.mockImplementationOnce(() => {
        normalizationEntered = true;
        return finishNormalization.promise.then(() => null);
      });
      if (!session.submitSteeringInput)
        throw new Error('Expected a steerable session');
      const admittedRevision = defaultsRevision;
      const admission = session.submitSteeringInput(
        'Follow up with inherited defaults',
        STEER_ATTEMPT,
        'original-queued-message',
        session.getSteeringTarget?.(),
        {
          expectedTurnId: 'root-1',
          canHandoff: () => defaultsRevision === admittedRevision,
        },
      );
      await flushUntil(() => normalizationEntered);
      await updatePreferencesFile((previous) => ({
        providerModelConfigDefaults: {
          ...previous.providerModelConfigDefaults,
          claude: { thinkingLevel: 'high' },
        },
      }));
      expect(defaultsRevision).toBeGreaterThan(admittedRevision);
      finishNormalization.release();
      await expect(admission).resolves.toMatchObject({
        kind: 'rejected',
        attemptId: STEER_ATTEMPT,
        fallback: 'ordinary',
        refusal: { code: 'steering-unavailable' },
      });
      expect(handedOver).toBeUndefined();
      expect(session.hasPendingSteeringInput?.()).toBe(false);
      expect(log.seen(isType('result'))).toBe(false);
    } finally {
      finishNormalization.release();
      finishQuery.release();
      unsubscribe();
      await session.destroy();
      await updatePreferencesFile(() => ({
        providerModelConfigDefaults: original.providerModelConfigDefaults,
      }));
      await flushPreferencesWrites();
    }
  });

  it('a Stop interrupts the Claude query once and the turn settles cancelled', async () => {
    const initAdmitted = createGate();
    const interrupted = createGate();
    const query = scriptQuery(
      async function* (input) {
        const prompt = await input.next();
        if (prompt.done) return;
        yield initFrame('stop', prompt.value);
        await interrupted.promise;
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'aborted_streaming',
          user_message_uuid: readString(prompt.value, 'uuid'),
        };
      },
      {
        interrupt: jest.fn(() => {
          interrupted.release();
          return Promise.resolve({ cancelled: [], still_queued: [] });
        }),
      },
    );
    const log = eventLog();
    const session = await openSession('claude', 'stop', (data) => {
      log.onEvent(data);
      if (readString(data, 'session_id') === 'stop') initAdmitted.release();
    });
    try {
      sendInTurn(session, 'Start then stop', 'user-stop');
      await initAdmitted.promise;

      await expect(
        interruptClaudeSessionForStop(session),
      ).resolves.toMatchObject({ outcome: 'interrupted' });
      await flushUntil(() => lastRootTerminal(log.events) !== undefined);

      expect(query.interrupt).toHaveBeenCalledTimes(1);
      const terminal = lastRootTerminal(log.events);
      if (!isRecord(terminal))
        throw new Error('Expected a root terminal frame');
      expect(chatTurnOutcomeOf(terminal)).toBe('cancelled');
    } finally {
      await session.destroy();
    }
  });

  it("a Stop ends the stopped turn's tool calls, which stay ended until the next turn starts (CAN-4169)", async () => {
    const initAdmitted = createGate();
    const interrupted = createGate();
    const nextTurn = createGate();
    const finishNext = createGate();
    scriptQuery(
      async function* (input) {
        const prompt = await input.next();
        if (prompt.done) return;
        yield initFrame('stop-calls', prompt.value);
        await interrupted.promise;
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'aborted_streaming',
          user_message_uuid: readString(prompt.value, 'uuid'),
        };
        // The next prompt is only taken when its turn starts.
        const next = await input.next();
        if (next.done) return;
        nextTurn.release();
        await finishNext.promise;
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'done',
          user_message_uuid: readString(next.value, 'uuid'),
        };
      },
      {
        interrupt: jest.fn(() => {
          interrupted.release();
          return Promise.resolve({ cancelled: [], still_queued: [] });
        }),
      },
    );
    const log = eventLog();
    const session = await openSession('claude', 'stop-calls', (data) => {
      log.onEvent(data);
      if (readString(data, 'session_id') === 'stop-calls')
        initAdmitted.release();
    });
    try {
      sendInTurn(session, 'Start then stop', 'user-stop-calls');
      await initAdmitted.promise;
      // The route the chat's tool calls arrive on, as the proxy reads it.
      const route = [...mockRegisteredRoutes]
        .reverse()
        .find((each) => each.chatId === 'stop-calls');
      const during = route?.turnSignal;
      expect(during?.aborted).toBe(false);

      await expect(
        interruptClaudeSessionForStop(session),
      ).resolves.toMatchObject({ outcome: 'interrupted' });
      await flushUntil(() => lastRootTerminal(log.events) !== undefined);

      // A late request from the stopped turn still reads an ended signal.
      expect(during?.aborted).toBe(true);
      expect(route?.turnSignal?.aborted).toBe(true);

      sendInTurn(session, 'Next turn', 'user-next-turn');
      await nextTurn.promise;
      expect(route?.turnSignal?.aborted).toBe(false);
    } finally {
      // A failed check must not leave the scripted query waiting.
      interrupted.release();
      finishNext.release();
      await session.destroy();
    }
  });

  it("the next turn's start ends the calls of a turn that finished normally (CAN-4169)", async () => {
    const initAdmitted = createGate();
    const finishFirst = createGate();
    const nextTurn = createGate();
    const finishNext = createGate();
    scriptQuery(async function* (input) {
      const prompt = await input.next();
      if (prompt.done) return;
      yield initFrame('done-calls', prompt.value);
      await finishFirst.promise;
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        user_message_uuid: readString(prompt.value, 'uuid'),
      };
      const next = await input.next();
      if (next.done) return;
      nextTurn.release();
      await finishNext.promise;
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        user_message_uuid: readString(next.value, 'uuid'),
      };
    });
    const log = eventLog();
    const session = await openSession('claude', 'done-calls', (data) => {
      log.onEvent(data);
      if (readString(data, 'session_id') === 'done-calls')
        initAdmitted.release();
    });
    try {
      sendInTurn(session, 'First turn', 'user-done-first');
      await initAdmitted.promise;
      const route = [...mockRegisteredRoutes]
        .reverse()
        .find((each) => each.chatId === 'done-calls');
      const first = route?.turnSignal;
      expect(first?.aborted).toBe(false);

      finishFirst.release();
      await flushUntil(() => lastRootTerminal(log.events) !== undefined);

      sendInTurn(session, 'Next turn', 'user-done-next');
      await nextTurn.promise;
      // A call held over from the finished turn ends; the new turn's is live.
      expect(first?.aborted).toBe(true);
      expect(route?.turnSignal?.aborted).toBe(false);
    } finally {
      finishFirst.release();
      finishNext.release();
      await session.destroy();
    }
  });

  it("destroying the session ends its turn's tool calls (CAN-4169)", async () => {
    const initAdmitted = createGate();
    const finish = createGate();
    scriptQuery(async function* (input) {
      const prompt = await input.next();
      if (prompt.done) return;
      yield initFrame('destroy-calls', prompt.value);
      await finish.promise;
    });
    const session = await openSession('claude', 'destroy-calls', (data) => {
      if (readString(data, 'session_id') === 'destroy-calls')
        initAdmitted.release();
    });
    let destroying: Promise<unknown> | undefined;
    try {
      sendInTurn(session, 'Start then close', 'user-destroy-calls');
      await initAdmitted.promise;
      const route = [...mockRegisteredRoutes]
        .reverse()
        .find((each) => each.chatId === 'destroy-calls');
      const during = route?.turnSignal;
      expect(during?.aborted).toBe(false);

      // Chat close and app quit both end the session here.
      destroying = session.destroy();
      expect(during?.aborted).toBe(true);
    } finally {
      finish.release();
      await (destroying ?? session.destroy());
    }
  });

  describe('hosted CLI ownership (CAN-4833)', () => {
    class FakeHostedCli extends EventEmitter {
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      killed = false;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      readonly kill = jest.fn((signal: NodeJS.Signals): boolean => {
        void signal;
        this.killed = true;
        return true;
      });

      exit(code: number | null, signal: NodeJS.Signals | null): void {
        this.exitCode = code;
        this.signalCode = signal;
        this.emit('exit', code, signal);
      }
    }

    function spawnThroughSdk(
      params: Parameters<MockQuery>[0],
      cli: FakeHostedCli,
    ): void {
      mockSpawnClaudeCodeProcessOffMain.mockReturnValueOnce(cli);
      const spawn = params.options?.spawnClaudeCodeProcess;
      if (!spawn) throw new Error('Expected spawnClaudeCodeProcess option');
      spawn({
        command: '/mock/claude',
        args: [],
        cwd: '/tmp/repo',
        env: {},
        signal: new AbortController().signal,
      });
    }

    function scriptLoopThatExits(cli: FakeHostedCli): void {
      mockQuery.mockImplementation((params) => {
        spawnThroughSdk(params, cli);
        return Object.assign(
          (async function* (): AsyncGenerator<unknown, void> {
            await Promise.resolve();
            yield { type: 'system', subtype: 'init', session_id: 'resumed' };
          })(),
          {
            applyFlagSettings: jest.fn().mockResolvedValue(undefined),
            setPermissionMode: jest.fn().mockResolvedValue(undefined),
            setModel: jest.fn().mockResolvedValue(undefined),
          },
        );
      });
    }

    beforeEach(() => {
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('a CLI that outlives its query loop is SIGKILLed after the grace', async () => {
      const cli = new FakeHostedCli();
      scriptLoopThatExits(cli);
      const session = await openSession('claude', 'reap', jest.fn());
      await flushUntil(() => session.isDisposed?.() === true);
      expect(session.isDisposed?.()).toBe(true);

      expect(cli.stdin.writableEnded).toBe(true);
      expect(cli.kill).not.toHaveBeenCalled();
      jest.advanceTimersByTime(4_999);
      expect(cli.kill).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(cli.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('a CLI that exits within the grace is not killed', async () => {
      const cli = new FakeHostedCli();
      scriptLoopThatExits(cli);
      const session = await openSession('claude', 'reap-exits', jest.fn());
      await flushUntil(() => session.isDisposed?.() === true);
      cli.exit(0, null);
      jest.advanceTimersByTime(5_000);
      expect(cli.kill).not.toHaveBeenCalled();
    });
  });
});

describe('ollama sessions on the local worker', () => {
  it('cancelling an Ollama session ends its query and the turn settles cancelled', async () => {
    const initAdmitted = createGate();
    scriptQuery(async function* (input, params) {
      const prompt = await input.next();
      if (prompt.done) return;
      yield initFrame('ollama-cancel', prompt.value);
      const signal = params.options?.abortController?.signal;
      if (!signal) throw new Error('Expected the query abort signal');
      if (!signal.aborted)
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      // The SDK ends an aborted query by throwing, as the CLI exits.
      const aborted = new Error('The operation was aborted');
      aborted.name = 'AbortError';
      throw aborted;
    });
    const log = eventLog();
    const session = await openSession('ollama', 'ollama-cancel', (data) => {
      log.onEvent(data);
      if (readString(data, 'session_id') === 'ollama-cancel')
        initAdmitted.release();
    });
    try {
      sendInTurn(session, 'Start then cancel', 'user-ollama-cancel');
      await initAdmitted.promise;
      await expect(interruptClaudeSessionForStop(session)).resolves.toEqual({
        outcome: 'not-native-claude',
      });

      const signal = claudeQueryParams().options?.abortController?.signal;
      if (!signal) throw new Error('Expected the query abort signal');
      const aborts = jest.fn();
      signal.addEventListener('abort', aborts);
      expect(signal.aborted).toBe(false);
      const cancelled = session.cancel();
      expect(signal.aborted).toBe(true);
      await cancelled;
      await flush();
      expect(aborts).toHaveBeenCalledTimes(1);

      await flushUntil(() => lastRootTerminal(log.events) !== undefined);
      const terminal = lastRootTerminal(log.events);
      if (!isRecord(terminal))
        throw new Error('Expected a root terminal frame');
      expect(chatTurnOutcomeOf(terminal)).toBe('cancelled');
    } finally {
      await session.destroy();
    }
  });
});

describe('CAN-9134 delegate detached update on the agent interface port', () => {
  it('sends a delegate detached update on chat:event with the payload the delegation service sent itself', () => {
    const send = jest.mocked(sendToWindow);
    send.mockClear();
    const port = windowAgentInterfacePort(() => null);
    const target = {
      projectId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
      surface: 'worktree-chat',
    };
    const delegation: AgentDelegationTranscript = {
      delegationId: 'd-1',
      runGeneration: 1,
      sequence: 4,
      createdAt: 1,
      parentHarnessId: 'claude',
      parentTurnId: 'user-1',
      parentToolCallId: 'call-1',
      task: { description: 'count', prompt: 'go', executionMode: 'background' },
      snapshot: {
        delegationId: 'd-1',
        status: 'running',
        outputTruncated: false,
      },
      transcript: [],
    };
    const detached = {
      type: 'canopy_delegation',
      delegation,
      canopy_turn_user_message_id: delegation.parentTurnId,
    };
    port.publishDelegationDetached(target, detached);
    expect(
      send.mock.calls.map(([window, channel]) => [window, channel]),
    ).toEqual([[null, IPC_CHANNELS.chatEvent]]);
    expect(
      send.mock.calls.map(([, , payload]) => JSON.stringify(payload)),
    ).toEqual([
      JSON.stringify({
        projectId: 'ws',
        worktreeId: 'wt',
        chatId: 'chat',
        data: detached,
      }),
    ]);
    expect(send.mock.calls[0]?.[2]).not.toHaveProperty('surface');
  });
});

describe('CAN-9909 Electron agent host hooks', () => {
  it('publishes each renderer push on its own static channel with the payload its send site sent', () => {
    installElectronAgentHostHooks();
    const send = jest.mocked(sendToAllWindows);
    send.mockClear();
    const push = { kind: 'toast', text: 'done' };
    const surface = {
      projectId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
      push,
    };
    agentHostHooks().publishClaudeModSurfacePush(surface);
    agentHostHooks().publishModelGatewayCredentialChanged('org-1');
    expect(send.mock.calls).toEqual([
      [IPC_CHANNELS.claudeModSurfacePush, surface],
      [IPC_CHANNELS.modelGatewayCredentialChanged, 'org-1'],
    ]);
  });

  it('holds and releases the wake lock through the power service', () => {
    installElectronAgentHostHooks();
    const acquire = jest.fn();
    const release = jest.fn();
    const spy = jest
      .spyOn(wakeLockServiceModule, 'getWakeLockService')
      .mockReturnValue({
        acquire,
        release,
      } as unknown as wakeLockServiceModule.WakeLockService);
    try {
      agentHostHooks().wakeLock.acquire('chat:ws:wt:chat', 'chat running');
      agentHostHooks().wakeLock.release('chat:ws:wt:chat');
    } finally {
      spy.mockRestore();
    }
    expect(acquire.mock.calls).toEqual([['chat:ws:wt:chat', 'chat running']]);
    expect(release.mock.calls).toEqual([['chat:ws:wt:chat']]);
  });

  it('installs idempotently and refuses a second host', () => {
    installElectronAgentHostHooks();
    expect(() => installElectronAgentHostHooks()).not.toThrow();
    expect(() =>
      configureAgentHostHooks({
        wakeLock: { acquire: jest.fn(), release: jest.fn() },
        publishClaudeModSurfacePush: jest.fn(),
        publishModelGatewayCredentialChanged: jest.fn(),
      }),
    ).toThrow(AgentHostHooksAlreadyConfiguredError);
  });
});

describe('CAN-9135 approvals, questions and secrets on the agent broker port', () => {
  const spies: jest.SpyInstance[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it('opens an approval session with the session context and the window accessor the port was built with', () => {
    const create = jest.mocked(createApprovalSession);
    create.mockClear();
    const getWindow = jest.fn(() => null);
    const port = windowAgentInterfacePort(getWindow);
    const sessionRules: BrokerApprovalSessionInput['sessionRules'] = [];
    const input: BrokerApprovalSessionInput = {
      sessionKey: 'ws:wt:chat',
      projectId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
      provider: 'fixture' as unknown as BrokerApprovalSessionInput['provider'],
      workspaceRoot: '/worktrees/ws',
      mode: 'ask',
      sessionRules,
      onAwaitingUser: jest.fn(),
    };
    const handle = port.broker.createApprovalSession(input);
    expect(create).toHaveBeenCalledTimes(1);
    const context = create.mock.calls[0]?.[0];
    expect(context).toEqual({ ...input, getWindow });
    expect(context?.getWindow).toBe(getWindow);
    // The live rule list is shared, not copied: the session narrows it in place.
    expect(context?.sessionRules).toBe(sessionRules);
    expect(handle).toBe(create.mock.results[0]?.value);
    expect(getWindow).not.toHaveBeenCalled();
    expect(jest.mocked(sendToWindow)).not.toHaveBeenCalled();
  });

  it('asks the chat with the request the session built and the port window accessor', async () => {
    const answers = [{ questionIndex: 0, selected: ['yes'] }];
    const ask = jest
      .spyOn(sessionRuntime, 'requestAnswersFromRenderer')
      .mockResolvedValue(
        answers as unknown as Awaited<
          ReturnType<typeof sessionRuntime.requestAnswersFromRenderer>
        >,
      );
    spies.push(ask);
    jest.mocked(sendToWindow).mockClear();
    const getWindow = jest.fn(() => null);
    const port = windowAgentInterfacePort(getWindow);
    const signal = new AbortController().signal;
    const request: BrokerUserAnswersRequest = {
      sessionKey: 'ws:wt:chat',
      projectId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
      questions: [{ question: 'Ship it?', options: ['yes', 'no'] }],
      toolUseId: 'tool-1',
      signal,
    };
    await expect(port.broker.requestUserAnswers(request)).resolves.toBe(
      answers,
    );
    expect(ask).toHaveBeenCalledTimes(1);
    const sent = ask.mock.calls[0]?.[0];
    expect(sent).toEqual({ ...request, getWindow });
    expect(sent?.getWindow).toBe(getWindow);
    expect(sent?.questions).toBe(request.questions);
    expect(sent?.signal).toBe(signal);
    expect(jest.mocked(sendToWindow)).not.toHaveBeenCalled();
  });

  it('requests secrets with the session host, its input and options, and the port window accessor', async () => {
    const outcome = { status: 'declined', secrets: [] };
    const requestSecrets = jest
      .spyOn(agentSecretRequests, 'requestSecrets')
      .mockResolvedValue(
        outcome as unknown as Awaited<
          ReturnType<typeof agentSecretRequests.requestSecrets>
        >,
      );
    spies.push(requestSecrets);
    jest.mocked(sendToWindow).mockClear();
    const getWindow = jest.fn(() => null);
    const port = windowAgentInterfacePort(getWindow);
    const host = {
      scope: { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' },
      sessionKey: 'ws:wt:chat',
      getApprovalMode: () => 'ask',
    } as unknown as BrokerSecretsHost;
    const input = {
      reason: 'deploy',
      secrets: [{ name: 'API_TOKEN' }],
    } as unknown as Parameters<typeof port.broker.requestSecrets>[1];
    const options = { toolUseId: 'tool-2' };
    await expect(
      port.broker.requestSecrets(host, input, options),
    ).resolves.toBe(outcome);
    expect(requestSecrets).toHaveBeenCalledTimes(1);
    const [sentHost, sentInput, sentOptions] =
      requestSecrets.mock.calls[0] ?? [];
    expect(sentHost).toEqual({ ...host, getWindow });
    expect(sentHost?.getWindow).toBe(getWindow);
    expect(sentInput).toBe(input);
    expect(sentOptions).toBe(options);
    expect(jest.mocked(sendToWindow)).not.toHaveBeenCalled();
  });

  it('gives worktree actions the session fields with the port and its window accessor', () => {
    const getWindow = jest.fn(() => null);
    const port = windowAgentInterfacePort(getWindow);
    const fields = {
      projectId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
      cwd: '/worktrees/ws',
    };
    const runtime = port.worktreeActionRuntime(fields);
    expect(runtime).toEqual({ ...fields, getWindow, interfacePort: port });
    expect(runtime.getWindow).toBe(getWindow);
    expect(runtime.interfacePort).toBe(port);
  });
});

describe('AgentSessionHostPort & ChatTurnFrameSink contract (CAN-9909 PR 3)', () => {
  // Note: the attach test below loads the real `session-manager` via
  // `jest.requireActual`, whose `onAgentSessionHostPortConfigured` listener
  // stays registered for the rest of this file. Every host fake configured in
  // this file must therefore keep the flat subscription members below so the
  // deferred `attachHostSubscriptions` microtask succeeds cleanly.
  const createMinimalHostPort = (
    ingestProviderEventWithResult: jest.Mock,
  ): Parameters<typeof AgentSessionModule.configureAgentSessionHostPort>[0] =>
    ({
      turnFrames: { ingestProviderEventWithResult },
      logging: { warn: jest.fn(), error: jest.fn() },
      // The session core attaches these flat members when a host configures.
      setAppliedApprovalReader: jest.fn(),
      subscribePluginDefaultsRevision: jest.fn(() => (): void => undefined),
      subscribeAiCreditsRoutingModeChanges: jest.fn(
        () => (): void => undefined,
      ),
    }) as unknown as Parameters<
      typeof AgentSessionModule.configureAgentSessionHostPort
    >[0];

  it('enforces single-host configuration for AgentSessionHostPort and AgentSessionRuntimePort', async () => {
    const sessionPort = await import('@canopy/core-runtime/node/agent/session');
    sessionPort.resetAgentSessionHostPortForTests();
    sessionPort.resetAgentSessionRuntimeForTests();
    try {
      expect(() => sessionPort.agentSessionHostPort()).toThrow(
        sessionPort.AgentSessionHostPortNotConfiguredError,
      );
      expect(() => sessionPort.agentSessionRuntime()).toThrow(
        sessionPort.AgentSessionRuntimeNotConfiguredError,
      );

      const ingestProviderEventWithResult = jest.fn(() =>
        Promise.resolve({ committed: true }),
      );
      const fakeHost = createMinimalHostPort(ingestProviderEventWithResult);
      sessionPort.configureAgentSessionHostPort(fakeHost);
      // Configuring the same host again is idempotent.
      sessionPort.configureAgentSessionHostPort(fakeHost);
      expect(sessionPort.agentSessionHostPort()).toBe(fakeHost);
      // A second host port is refused.
      expect(() =>
        sessionPort.configureAgentSessionHostPort(
          createMinimalHostPort(ingestProviderEventWithResult),
        ),
      ).toThrow(sessionPort.AgentSessionHostPortAlreadyConfiguredError);

      const { createAgentSessionRuntime } =
        await import('@canopy/desktop-shared/node/agent/session/runtime');
      const runtime = createAgentSessionRuntime();
      sessionPort.configureAgentSessionRuntime(runtime);
      sessionPort.configureAgentSessionRuntime(runtime);
      expect(sessionPort.agentSessionRuntime()).toBe(runtime);
      expect(() =>
        sessionPort.configureAgentSessionRuntime(createAgentSessionRuntime()),
      ).toThrow(sessionPort.AgentSessionRuntimeAlreadyConfiguredError);
    } finally {
      sessionPort.resetAgentSessionHostPortForTests();
      sessionPort.resetAgentSessionRuntimeForTests();
    }
  });

  it('attaches the session core to getChatTurnOwnership().subscribe and its host subscriptions one microtask after the host port configures', async () => {
    const sessionPort = await import('@canopy/core-runtime/node/agent/session');
    const { getChatTurnOwnership } =
      await import('@canopy/core-runtime/node/chat/queue/chat-turn-ownership');
    // This file mocks the session manager; load the real one for its attach.
    // Its `onAgentSessionHostPortConfigured` listener stays registered for the
    // rest of the file (see `createMinimalHostPort` above).
    jest.requireActual(
      '@canopy/desktop-shared/node/agent/session/session-manager',
    );
    const ownershipSubscribe = jest.spyOn(getChatTurnOwnership(), 'subscribe');
    const subscribePluginDefaultsRevision = jest.fn(
      () => (): void => undefined,
    );
    const fakeHost = {
      ...(createMinimalHostPort(jest.fn()) as object),
      subscribePluginDefaultsRevision,
    } as unknown as Parameters<
      typeof sessionPort.configureAgentSessionHostPort
    >[0];
    sessionPort.resetAgentSessionHostPortForTests();
    try {
      sessionPort.configureAgentSessionHostPort(fakeHost);
      // Startup-cycle modules finish their declarations before it attaches.
      expect(subscribePluginDefaultsRevision).not.toHaveBeenCalled();
      expect(ownershipSubscribe).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(subscribePluginDefaultsRevision).toHaveBeenCalledTimes(1);
      expect(subscribePluginDefaultsRevision).toHaveBeenCalledWith(
        expect.any(Function),
      );
      // The chat-level wake lock follows canonical ownership (phase 35c).
      expect(ownershipSubscribe).toHaveBeenCalledTimes(1);
      expect(ownershipSubscribe).toHaveBeenCalledWith(expect.any(Function));
    } finally {
      sessionPort.resetAgentSessionHostPortForTests();
      ownershipSubscribe.mockRestore();
    }
  });

  it('routes child-tool settlement turn frames through ChatTurnFrameSink via AgentSessionHostPort after draining session events', async () => {
    const sessionPort = await import('@canopy/core-runtime/node/agent/session');
    const order: string[] = [];
    const receivedFrames: Array<{
      projectId: string;
      worktreeId: string;
      chatId: string;
      mutationId?: string;
      data: unknown;
    }> = [];
    const ingestProviderEventWithResult = jest.fn(
      (frame: {
        projectId: string;
        worktreeId: string;
        chatId: string;
        mutationId?: string;
        data: unknown;
      }) => {
        order.push(`ingest:${frame.chatId}`);
        receivedFrames.push(frame);
        return Promise.resolve({ outcome: 'applied' as const });
      },
    );
    const fakeHost = createMinimalHostPort(ingestProviderEventWithResult);
    sessionPort.resetAgentSessionHostPortForTests();
    sessionPort.configureAgentSessionHostPort(fakeHost);
    try {
      const { startChildToolsSettlement } =
        await import('@canopy/desktop-shared/node/agent/session/child-tools-settlement');
      const { CHILD_TOOLS_ENDED_EVENT_TYPE } =
        await import('@canopy/agent-transcript');
      let notifyLiveTasks: ((sessionKey: string) => void) | undefined;
      let owners = [
        {
          sessionKey: 'proj-1:wt-1:chat-1',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          liveTasks: [
            {
              taskId: 'bg-task-1',
              toolUseId: 'tool-use-1',
              taskType: 'local_agent' as const,
            },
          ],
        },
      ];
      const handle = startChildToolsSettlement({
        listLiveBackgroundTaskOwners: () => owners,
        subscribeLiveBackgroundTasks: (listener) => {
          notifyLiveTasks = listener;
          return (): void => {
            notifyLiveTasks = undefined;
          };
        },
        drainCurrentSessionEvents: (target): Promise<void> => {
          order.push(`drain:${target.chatId}`);
          return Promise.resolve();
        },
      });
      try {
        // Task disappears from the live background task list.
        owners = [];
        notifyLiveTasks?.('proj-1:wt-1:chat-1');
        await handle.drain();
        expect(order).toEqual(['drain:chat-1', 'ingest:chat-1']);
        expect(ingestProviderEventWithResult).toHaveBeenCalledTimes(1);
        expect(receivedFrames).toHaveLength(1);
        const [frame] = receivedFrames;
        expect(frame?.projectId).toBe('proj-1');
        expect(frame?.worktreeId).toBe('wt-1');
        expect(frame?.chatId).toBe('chat-1');
        expect(typeof frame?.mutationId).toBe('string');
        expect(frame?.mutationId?.length).toBeGreaterThan(0);
        expect(frame?.data).toEqual({
          type: CHILD_TOOLS_ENDED_EVENT_TYPE,
          parent_tool_use_ids: ['tool-use-1'],
        });
      } finally {
        handle.stop();
      }
    } finally {
      sessionPort.resetAgentSessionHostPortForTests();
    }
  });

  it('arms and clears the moved session manager phase timer on slow startup phases', async () => {
    const sessionPort = await import('@canopy/core-runtime/node/agent/session');
    const actualSessionManager = jest.requireActual<
      typeof SessionManagerModule
    >('@canopy/desktop-shared/node/agent/session/session-manager');
    const recordSessionDiagnostic = jest.fn();
    const fakeHost = {
      ...(createMinimalHostPort(jest.fn()) as object),
      getExecutionObservabilityIngest: (): {
        recordSessionDiagnostic: jest.Mock;
      } => ({ recordSessionDiagnostic }),
      getChatStateService: (): { isChatOwnedByActiveTurn: () => boolean } => ({
        isChatOwnedByActiveTurn: (): boolean => false,
      }),
      backgroundAndQueue: {
        flushAndStopOutputPollingForSession: jest.fn(() => Promise.resolve()),
      },
    } as unknown as Parameters<
      typeof sessionPort.configureAgentSessionHostPort
    >[0];
    const key = actualSessionManager.buildSessionKey(
      'proj-phase',
      'wt-phase',
      'chat-phase',
    );
    const fakeSession = {
      destroy: jest.fn(() => Promise.resolve()),
    } as unknown as Parameters<typeof actualSessionManager.registerSession>[1];
    const warnSpy = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    jest.useFakeTimers();
    sessionPort.resetAgentSessionHostPortForTests();
    try {
      sessionPort.configureAgentSessionHostPort(fakeHost);
      actualSessionManager.registerSession(
        key,
        fakeSession,
        new AbortController(),
        'claude',
      );
      recordSessionDiagnostic.mockClear();

      const stopCancelled = actualSessionManager.createSessionPhaseTimer(
        key,
        'prepare',
      );
      stopCancelled();
      jest.advanceTimersByTime(10_000);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(recordSessionDiagnostic).not.toHaveBeenCalled();

      const stopSlow = actualSessionManager.createSessionPhaseTimer(
        key,
        'prepare',
      );
      jest.advanceTimersByTime(10_000);
      stopSlow();
      expect(warnSpy).toHaveBeenCalledWith(
        '[agent-session] Session startup phase still pending',
        expect.objectContaining({ sessionKey: key, phase: 'prepare' }),
      );
      expect(recordSessionDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'phase_slow', phase: 'prepare' }),
      );
    } finally {
      actualSessionManager.unregisterSession(key);
      sessionPort.resetAgentSessionHostPortForTests();
      warnSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('drives the moved session manager idle-release and archived-session release timers', async () => {
    const sessionPort = await import('@canopy/core-runtime/node/agent/session');
    const actualSessionManager = jest.requireActual<
      typeof SessionManagerModule
    >('@canopy/desktop-shared/node/agent/session/session-manager');
    const fakeHost = {
      ...(createMinimalHostPort(jest.fn()) as object),
      getExecutionObservabilityIngest: (): {
        recordSessionDiagnostic: jest.Mock;
        interruptMatchingEntries: jest.Mock;
      } => ({
        recordSessionDiagnostic: jest.fn(),
        interruptMatchingEntries: jest.fn(),
      }),
      getChatStateService: (): { isChatOwnedByActiveTurn: () => boolean } => ({
        isChatOwnedByActiveTurn: (): boolean => false,
      }),
      hasPendingApprovalsForSession: (): boolean => false,
      hasPendingRequestsForSession: (): boolean => false,
      rejectAllForSession: jest.fn(),
      cleanupChatSkillPluginDir: jest.fn(),
      deferredToolsReloadCoordinator: (): {
        hasActiveReload: () => boolean;
      } => ({
        hasActiveReload: (): boolean => false,
      }),
      backgroundAndQueue: {
        flushAndStopOutputPollingForSession: jest.fn(() => Promise.resolve()),
      },
    } as unknown as Parameters<
      typeof sessionPort.configureAgentSessionHostPort
    >[0];
    const archivedTarget = {
      projectId: 'proj-idle',
      worktreeId: 'wt-idle',
      chatId: 'chat-archived',
    };
    const archivedKey = actualSessionManager.buildSessionKey(
      archivedTarget.projectId,
      archivedTarget.worktreeId,
      archivedTarget.chatId,
    );
    const idleKey = actualSessionManager.buildSessionKey(
      'proj-idle',
      'wt-idle',
      'chat-idle',
    );
    const archivedDestroy = jest.fn(() => Promise.resolve());
    const idleDestroy = jest.fn(() => Promise.resolve());
    const archivedSession = {
      destroy: archivedDestroy,
    } as unknown as Parameters<typeof actualSessionManager.registerSession>[1];
    const idleSession = {
      destroy: idleDestroy,
    } as unknown as Parameters<typeof actualSessionManager.registerSession>[1];
    const confirmArchived = jest.fn(() => Promise.resolve('release' as const));

    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
    sessionPort.resetAgentSessionHostPortForTests();
    try {
      sessionPort.configureAgentSessionHostPort(fakeHost);

      // Archived-session release timer (armIdleSessionReleaseTimer, 5 s settle).
      actualSessionManager.registerSession(
        archivedKey,
        archivedSession,
        new AbortController(),
        'claude',
      );
      actualSessionManager.releaseChatSessionWhenIdle(
        archivedTarget,
        confirmArchived,
      );
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 5_000);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(confirmArchived).not.toHaveBeenCalled();
      expect(archivedDestroy).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(confirmArchived).toHaveBeenCalledTimes(1);
      expect(archivedDestroy).toHaveBeenCalledTimes(1);

      // Claude idle-timeout timer (claudeIdleTimer, default 10 min -> 5 s settle).
      actualSessionManager.registerSession(
        idleKey,
        idleSession,
        new AbortController(),
        'claude',
      );
      expect(setTimeoutSpy).toHaveBeenCalledWith(
        expect.any(Function),
        10 * 60_000,
      );
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(idleDestroy).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(5_000);
      expect(idleDestroy).toHaveBeenCalledTimes(1);
    } finally {
      actualSessionManager.unregisterSession(archivedKey);
      actualSessionManager.unregisterSession(idleKey);
      sessionPort.resetAgentSessionHostPortForTests();
      setTimeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe('Claude runtime ports (CAN-9909 PR 4a)', () => {
  // Puts back the lazy resolvers the Jest setup installed, so later cases
  // reach the same ports as before these ran.
  const restoreClaudePortResolvers = async (): Promise<void> => {
    const claudePorts =
      await import('@canopy/core-runtime/node/agent/providers/claude');
    const { createClaudeRuntime } =
      await import('@canopy/desktop-shared/node/agent/providers/claude/runtime');
    const { createDesktopClaudeRuntimeHostPort } =
      await import('../agent-host-adapters/desktop-claude-runtime-host');
    claudePorts.resetClaudeRuntimeHostPortForTests();
    claudePorts.resetClaudeRuntimeForTests();
    claudePorts.setClaudeRuntimeHostPortTestResolver(() =>
      createDesktopClaudeRuntimeHostPort(),
    );
    claudePorts.setClaudeRuntimeTestResolver(() => createClaudeRuntime());
  };

  it('enforces single-host configuration for the Claude runtime host port and runtime', async () => {
    const claudePorts =
      await import('@canopy/core-runtime/node/agent/providers/claude');
    const { createClaudeRuntime } =
      await import('@canopy/desktop-shared/node/agent/providers/claude/runtime');
    const { createDesktopClaudeRuntimeHostPort } =
      await import('../agent-host-adapters/desktop-claude-runtime-host');
    claudePorts.resetClaudeRuntimeHostPortForTests();
    claudePorts.resetClaudeRuntimeForTests();
    try {
      expect(() => claudePorts.claudeRuntimeHostPort()).toThrow(
        claudePorts.ClaudeRuntimePortNotConfiguredError,
      );
      expect(() => claudePorts.claudeRuntime()).toThrow(
        claudePorts.ClaudeRuntimePortNotConfiguredError,
      );

      const host = createDesktopClaudeRuntimeHostPort();
      claudePorts.configureClaudeRuntimeHostPort(host);
      claudePorts.configureClaudeRuntimeHostPort(host);
      expect(claudePorts.claudeRuntimeHostPort()).toBe(host);
      expect(() =>
        claudePorts.configureClaudeRuntimeHostPort(
          createDesktopClaudeRuntimeHostPort(),
        ),
      ).toThrow(claudePorts.ClaudeRuntimePortAlreadyConfiguredError);

      const runtime = createClaudeRuntime();
      claudePorts.configureClaudeRuntime(runtime);
      claudePorts.configureClaudeRuntime(runtime);
      expect(claudePorts.claudeRuntime()).toBe(runtime);
      expect(() =>
        claudePorts.configureClaudeRuntime(createClaudeRuntime()),
      ).toThrow(claudePorts.ClaudeRuntimePortAlreadyConfiguredError);
    } finally {
      await restoreClaudePortResolvers();
    }
  });

  it('serves the moved runtime and reads Claude Code project folders only through the host port', async () => {
    const claudePorts =
      await import('@canopy/core-runtime/node/agent/providers/claude');
    const { createClaudeRuntime } =
      await import('@canopy/desktop-shared/node/agent/providers/claude/runtime');
    const deliveryHistory =
      await import('@canopy/desktop-shared/node/agent/providers/claude/claude-delivery-history');
    const { createDesktopClaudeRuntimeHostPort } =
      await import('../agent-host-adapters/desktop-claude-runtime-host');
    const desktopHost = createDesktopClaudeRuntimeHostPort();
    const findClaudeCodeSessionTranscriptCandidates = jest.fn(() =>
      Promise.resolve({ paths: [], scanExhausted: false }),
    );
    const getClaudeCodeProjectsDir = jest.fn(() => '/claude/projects');
    const claudeProjectDirCandidates = jest.fn(() => Promise.resolve([]));
    claudePorts.resetClaudeRuntimeHostPortForTests();
    claudePorts.resetClaudeRuntimeForTests();
    try {
      claudePorts.configureClaudeRuntimeHostPort({
        ...desktopHost,
        findClaudeCodeSessionTranscriptCandidates,
        getClaudeCodeProjectsDir,
        claudeProjectDirCandidates,
      });
      claudePorts.configureClaudeRuntime(createClaudeRuntime());
      // Main reaches the moved implementation itself, not a copy.
      expect(claudePorts.claudeRuntime().readClaudeDeliveryHistory).toBe(
        deliveryHistory.readClaudeDeliveryHistory,
      );
      await expect(
        claudePorts.claudeRuntime().readClaudeDeliveryHistory({
          sessionId: 'session-1',
          cwd: '/repo',
          attemptId: 'attempt-1',
          rowId: 'row-1',
          rowAttemptCount: 1,
          previousRun: false,
          configDir: '/claude',
        }),
      ).resolves.toBe('unreadable');
      expect(findClaudeCodeSessionTranscriptCandidates).toHaveBeenCalledWith(
        'session-1',
        '/repo',
        '/claude',
      );
      expect(getClaudeCodeProjectsDir).toHaveBeenCalledWith('/claude', '/repo');
      expect(claudeProjectDirCandidates).toHaveBeenCalledWith('/repo');
    } finally {
      await restoreClaudePortResolvers();
    }
  });
});

describe('Claude turn launch routing (CAN-9909)', () => {
  const account = {
    email: 'turn-owner@example.invalid',
    name: 'Turn Owner',
    apiKey: 'fixture-only',
    accountId: 'account-routing-fixture',
    organizationId: '55555555-4444-4333-8222-111111111111',
    organizationName: 'Turn Routing Organization',
    gatewayHost: 'turn-gateway.example.invalid',
  };
  const gatewayModel = gatewayAvailability.orgGatewayModelId(
    'org-sonnet',
    account.organizationId,
  );

  const session: AgentSessionOptions = {
    cwd: __dirname,
    projectId: 'project',
    worktreeId: 'worktree',
    chatId: 'chat',
    providerType: 'claude',
    executionHarness: 'claude',
    selectedModel: 'claude-sonnet-4-6',
    approvalMode: 'ask',
    sessionApprovalRules: [],
    accountProxyRouting: 'off',
  };
  // Exercise the real desktop begin path up to the core boundary. Only
  // the root catalog and the receiving runtime are fixtures.
  async function send(
    options: Partial<AgentSessionOptions> = {},
  ): Promise<WorkerAgentTurnRunParams> {
    const { WorkerAgentTurnRunParamsSchema } =
      await import('@canopy/protocol/canopy-core');
    const { beginChatTurnRun, TurnWorkerUnavailableError } =
      await import('../agent-runs/turn-runs');
    const runtime = await import('../canopy-runtime/desktop-runtime');
    const resolver = await import('../canopy-runtime/daemon-scope-resolver');
    const catalog = await import('@canopy/core-runtime/node');
    jest
      .spyOn(resolver, 'getDaemonScopeResolver')
      .mockResolvedValue(() => Promise.resolve({} as never));
    jest.spyOn(catalog, 'readFilesystemScope').mockResolvedValue({
      roots: [{ id: 'root', kind: 'worktree', absolutePath: __dirname }],
    } as never);
    // Stop after the real desktop sender has handed off its run.
    const begin = jest
      .fn<Promise<never>, [{ params: unknown }]>()
      .mockRejectedValue(new Error('Captured core turn'));
    jest
      .spyOn(runtime, 'getActiveDesktopRuntimeIfAccepting')
      .mockReturnValue({ chatTurnRuns: { begin } } as never);
    await expect(
      beginChatTurnRun({
        scope: {
          workspaceId: 'project',
          worktreeId: 'worktree',
          chatId: 'chat',
        },
        turnId: 'turn',
        eventNamespace: 'initial',
        providerId: 'claude',
        model: options.model ?? 'claude-sonnet-4-6',
        initiationSource: 'user',
        launch: {
          options: {
            ...session,
            subscriptionBillingOverride: true,
            ...options,
          },
          surface: 'worktree',
          approvalRevision: 1,
          prompt: 'Hello',
        },
      }),
    ).rejects.toBeInstanceOf(TurnWorkerUnavailableError);
    expect(begin).toHaveBeenCalledTimes(1);
    return WorkerAgentTurnRunParamsSchema.parse(
      begin.mock.calls[0]?.[0].params,
    );
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    const quota = await import('../agents/ai-credits-quota-state');
    quota.clearAllProviderQuotaReached();
  });

  it.each<[string, Partial<AgentSessionOptions>]>([
    [
      'AI Credits',
      {
        aiCreditsRouting: { active: true, scope: 'persistent', activatedAt: 1 },
      },
    ],
    ['account proxy', { accountProxyRouting: 'proxy' }],
    [
      'organization gateway',
      { model: gatewayModel, selectedModel: gatewayModel },
    ],
  ])(
    'stages the %s turn without a portable launch',
    async (_route, options) => {
      expect((await send(options)).launch).toBeUndefined();
    },
  );

  it('admits a native send after quota reset and samples the current Mod decisions', async () => {
    const { CLIENT_FEATURE_FLAGS } =
      await import('@canopy/protocol/feature-flags');
    const keys = [
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModSurface.key,
    ] as const;
    const { getFeatureFlagService } = await import('../feature-flags');
    const flags = jest.spyOn(getFeatureFlagService(), 'isEnabled');
    const quota = await import('../agents/ai-credits-quota-state');
    const { resolveTurnLaunchReferences } =
      await import('@canopy/core-runtime/node/agent/turns');
    const credential = jest.spyOn(
      await import('../agents/user-supplied-credential'),
      'hasUserSuppliedProviderCredential',
    );
    const changed = jest.spyOn(
      await import('../agents/native-account-change'),
      'getNativeAccountChangedAt',
    );
    for (const [index, enabled] of keys.entries()) {
      flags.mockImplementation((key) => key === enabled);
      quota.markProviderQuotaReached(
        'claude',
        index === 0 ? undefined : Date.now() - 1,
        quota.startQuotaObservation(),
      );
      expect(quota.peekProviderQuotaReached('claude')).toBeDefined();
      credential.mockReturnValue(index === 0);
      changed.mockReturnValue(index === 0 ? 123.9 : undefined);
      const params = await send();
      const port = {
        hasRoot: (id: string): boolean => id === 'root',
        hasAdmission: (): boolean => true,
        servesRoute: (): boolean => false,
      };
      const resolved = resolveTurnLaunchReferences(
        params,
        port,
        (model) => model === 'claude-sonnet-4-6',
      );
      // R3-Val (8a-2 hosted Claude refusal, Ruling 19:38): the reset send is
      // a Claude turn with no launch.claude projection. Root, admission, the
      // native catalog and the quota all pass, so only the missing projection
      // (the resolver's last check) refuses it.
      expect(params.providerId).toBe('claude');
      expect(params.launch?.executionHarness).toBe('claude');
      expect(params.launch?.claude).toBeUndefined();
      expect(resolved).toEqual(
        index === 0
          ? { ok: false, refusal: 'quota_reached' }
          : { ok: false, refusal: 'capability_unavailable' },
      );
      if (index === 1) {
        // The same send with an unknown model is refused by the catalog
        // check instead, so the answer above is not a blanket refusal.
        expect(resolveTurnLaunchReferences(params, port, () => false)).toEqual({
          ok: false,
          refusal: 'route_unserved',
        });
        expect(
          resolveTurnLaunchReferences(
            params,
            { ...port, hasRoot: (): boolean => false },
            (model) => model === 'claude-sonnet-4-6',
          ),
        ).toEqual({ ok: false, refusal: 'root_unknown' });
      }
      expect(params.launch?.routing).toEqual({
        route: 'native_subscription',
        quota: index === 0 ? 'reached' : 'clear',
        userCredential: index === 0,
        nativeAccountChangedAtMs: index === 0 ? 123 : null,
        modAdmission: enabled === keys[0],
        modSurface: enabled === keys[1],
      });
      expect(credential).toHaveBeenCalledWith('claude', session.projectId);
    }
  });

  it('carries native subscription routing without account or gateway data', async () => {
    const { resolveModelGatewayIndex } =
      await import('@canopy/desktop-shared/lib/org-model-gateway');
    const entry: cloudAccountStore.CanopyCloudAccountEntry = {
      apiKey: account.apiKey,
      capabilities: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      account: {
        id: account.accountId,
        name: account.name,
        email: account.email,
        role: 'DEVELOPER',
      },
      enforcedSettings: [
        {
          organizationId: account.organizationId,
          organizationName: account.organizationName,
          policies: [
            {
              kind: 'model-gateway',
              baseUrl: `https://${account.gatewayHost}`,
              enforced: false,
              promptCachePassthrough: true,
              models: [],
            },
          ],
        },
      ],
    };
    jest
      .spyOn(cloudAccountStore, 'peekCanopyCloudAccount')
      .mockReturnValue(entry);
    jest
      .spyOn(modelGatewayState, 'getCurrentModelGatewayIndex')
      .mockReturnValue(resolveModelGatewayIndex(entry));

    const { launch } = await send();
    const routing = launch?.routing;
    expect(routing).toBeDefined();
    expect(routing).toMatchObject({ route: 'native_subscription' });
    expect(launch?.billing).toMatchObject({
      routes: [],
      accountProxy: 'off',
      requiredAccountProxyConnectionId: null,
    });
    const json = JSON.stringify(routing);
    const forbidden = ['@', '://', '/', '\\', ...Object.values(account)];
    for (const value of forbidden) expect(json).not.toContain(value);
  });
});

describe('CAN-9909 8a-6 credential-free launch', () => {
  const clean = {
    preferencesRevision: 7,
    pluginDefaultsRevision: 3,
    plugins: [],
    skills: [],
    mcpServers: [],
    mods: [],
    inMemoryAttachments: false,
    ambient: 'none' as const,
  };
  async function build(
    patch: Record<string, unknown> | null,
    overrides: Record<string, unknown> = {},
    contextOverrides: Record<string, unknown> = {},
  ): Promise<unknown> {
    const { toPortableTurnLaunch } = await import('../agent-runs/turn-launch');
    const { deriveClaudeTurnRouting } =
      await import('../agent-runs/turn-launch-routing');
    const context = {
      claudeRouting: deriveClaudeTurnRouting,
      cwdRootId: 'root',
      approval: { admissionId: 'approval', policyRevision: 1 },
      surface: 'worktree' as const,
      prompt: {
        messageId: 'message',
        blocks: [{ type: 'text' as const, text: 'Hi' }],
      },
      claude: jest.fn(() => (patch === null ? null : { ...clean, ...patch })),
      ...contextOverrides,
    };
    const result = toPortableTurnLaunch(
      {
        cwd: '/unused',
        projectId: 'ws',
        worktreeId: 'wt',
        chatId: 'chat',
        providerType: 'claude',
        executionHarness: 'claude',
        approvalMode: 'ask',
        accountProxyRouting: 'off',
        applyGlobalPluginDefaults: false,
        ...overrides,
      },
      context,
    );
    if (result.ok)
      expect(context.claude).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: 'chat' }),
        { installExternalPlugins: false, enableHttpMcpProxy: false },
      );
    return result;
  }

  it.each([
    ['standalone', { env: { KEY: 'seed-private' } }],
    ['plugin', { args: ['--key=seed-private'] }],
    ['HTTP', { url: 'https://example.invalid/seed-private' }],
    ['account', { headers: { Authorization: 'seed-private' } }],
  ])(
    'keeps %s MCP in process without serializing server data',
    async (_, server) => {
      const result = await build({ mcpServers: [server] });
      expect(JSON.stringify(result)).not.toContain('seed-private');
      expect(result).toEqual({ ok: false, reason: 'mcp' });
    },
  );

  it.each([
    ['plugins', { plugins: ['p'] }, {}, {}],
    ['skills', { skills: ['s'] }, {}, {}],
    ['mods', { mods: ['m'] }, {}, {}],
    ['ambient', { ambient: 'unknown' }, {}, {}],
    ['ambient', { ambient: 'present' }, {}, {}],
    ['ambient', null, {}, {}],
    ['mcp', { mcpServers: undefined }, {}, {}],
    ['attachment', { inMemoryAttachments: true }, {}, {}],
    ['harness', {}, { executionHarness: 'codex' }, {}],
    ['surface', {}, {}, { surface: 'cowork' }],
    ['route', {}, { accountProxyRouting: 'proxy' }, {}],
    ['route', {}, {}, { aiCreditsRouteId: 'route-1' }],
    [
      'plugins',
      {},
      {
        pluginSelections: {
          skillRefs: [],
          pluginRefs: [],
          collectionIds: ['c'],
        },
      },
      {},
    ],
    ['plugins', {}, { applyGlobalPluginDefaults: true }, {}],
  ] as const)(
    'keeps unsupported %s in process (case %#)',
    async (reason, patch, options, ctx) => {
      // Native routing's billing check refuses proxy and AI Credits routes
      // before the projection is built; either way the turn stays in process.
      expect(await build(patch, options, ctx)).toEqual({
        ok: false,
        reason:
          reason === 'route' ? 'the turn requires in-process billing' : reason,
      });
    },
  );

  it('projects only daemon versions and the empty selection digest, allowing canonical prompt attachment IDs while refusing in-memory attachments', async () => {
    const promptWithAttachment = {
      messageId: 'message',
      blocks: [
        { type: 'text' as const, text: 'Hi' },
        {
          type: 'attachment' as const,
          attachmentId: 'att-1',
          name: 'note.txt',
          mimeType: 'text/plain',
        },
      ],
    };
    expect(await build({}, {}, { prompt: promptWithAttachment })).toMatchObject(
      {
        ok: true,
        launch: {
          claude: {
            preferencesRevision: 7,
            pluginDefaultsRevision: 3,
            modAdmissionRevision: null,
            pluginSelection: null,
            mcp: 'none',
            fingerprint:
              '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
          },
          prompt: promptWithAttachment,
        },
      },
    );
    expect(
      await build(
        { inMemoryAttachments: true },
        {},
        { prompt: promptWithAttachment },
      ),
    ).toEqual({ ok: false, reason: 'attachment' });
  });
});
