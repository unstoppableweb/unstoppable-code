import * as usageAuthority from './helpers/provider-usage-authority';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type * as FsPromises from 'node:fs/promises';
import * as agentHostRoute from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type {
  PreToolUseHookInput,
  query as claudeQuery,
} from '@anthropic-ai/claude-agent-sdk';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import type {
  AgentProviderAuthStatus,
  ChatTabsFile,
} from '@canopy/desktop-shared/types';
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
import type { ClaudeStructuredHelperQueryOptions } from '@canopy/desktop-shared/lib/structured-helper-query';
import type * as ClaudeModAdmissionLaunchModule from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import type * as SessionManagerModule from '@canopy/desktop-shared/node/agent/session/session-manager';
import type * as LedgerToolsRuntimeModule from '../canopy-tools/ledger-tools-runtime';
import type * as PreferencesStoreModule from '../lib/preferences-store';
import type * as StructuredHelperDispatchModule from '../integration/structured-helper-dispatch';
import type * as HelperWorkerContextModule from '@canopy/desktop-shared/node/lib/helper-worker-context';
import { emptyHelperAgentPluginRuntime } from '@canopy/desktop-shared/lib/helper-agent-plugins';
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
import type * as AuthOwnerModule from '@canopy/core-runtime/node/agent/provider-auth';
import type * as LoginModule from '../auth/codex-login';
import type * as ProviderAuthStateModule from '../auth/provider-auth-state';
import type * as DaemonProviderAuthRouteModule from '../auth/daemon-provider-auth-route';
import type * as ClaudeTerminalAuthModule from '../integration/claude-terminal-auth';
import type * as ObservabilityServiceModule from '../observability/service';
import type * as ClaudeTerminalSettingsModule from '../integration/claude-terminal-settings';
import type * as ClaudeWorkerSessionModule from '../integration/claude-worker-session-service';
import type {
  CoreProviderAuthEventsItem,
  CoreProviderAuthObserveParams,
  CoreProviderAuthObserveResult,
  CoreProviderAuthProviderState,
  CoreProviderAuthSnapshot,
  CoreProviderAuthStatus,
} from '@canopy/protocol/canopy-core';

// Retained Claude and Ollama (Claude harness) turn behavior on the local
// worker (CAN-4116): sessions are constructed only through the worker-owned
// Claude runtime and created and prompted inside a worker turn run, the way
// the CAN-4115 posted expressions run them. The SDK and the process host are
// scripted; everything between them is the production session.

type MockQuery = (params: {
  prompt: AsyncIterable<unknown>;
  options?: Parameters<typeof claudeQuery>[0]['options'];
}) => unknown;

const mockGateModAdmission = jest
  .fn<
    Promise<undefined>,
    Parameters<
      typeof ClaudeModAdmissionLaunchModule.resolveClaudeModAdmissionLaunch
    >
  >()
  .mockResolvedValue(undefined);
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

jest.mock('../agents/daemon-usage-lock-route', () =>
  jest
    .requireActual<typeof usageAuthority>('./helpers/provider-usage-authority')
    .usageLockTransport(),
);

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
    get resolveClaudeModAdmissionLaunch(): typeof mockGateModAdmission {
      return mockGateModAdmission;
    },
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
const mockAccountRequest = jest.fn<Promise<unknown>, []>().mockResolvedValue({
  account: null,
  requiresOpenaiAuth: true,
});
jest.mock('../codex/runtime-service', () => ({
  getCodexRuntimeService: jest.fn(() => ({
    admin: jest.fn(() => ({ request: mockAccountRequest })),
  })),
}));
jest.mock('@canopy/core-runtime/node/agent/providers/codex', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@canopy/core-runtime/node/agent/providers/codex',
  ),
  parseGetAccountResponsePayload: (value: unknown): unknown => value,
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
jest.mock('@canopy/desktop-shared/node/code-graph/lifecycle', () => ({
  getCodeGraphWorktreeLifecycle: (): { hasGraph: jest.Mock } => ({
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
const mockRevokeGrant = jest.fn(() => Promise.resolve());
jest.mock('../lib/usage-limited-chats-registry', () => ({
  revokeCodexAuthenticationGrant: (): Promise<void> => mockRevokeGrant(),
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
    verifiedCodexAccountStatus: jest.fn(),
    commitVerifiedCodexAccount: jest.fn(),
    // Native auth is available unless a sign-in proved otherwise (CAN-9909
    // routing reads it while projecting a Claude worktree launch).
    peekProviderNativeAuthAvailability: (): Record<string, boolean> => ({}),
  };
});
// CAN-9909 A3: the provider auth owner on core-daemon, scripted per test.
const mockProviderAuthRoute = {
  select: jest.fn(() => true),
  observe: jest.fn<
    Promise<CoreProviderAuthObserveResult>,
    [CoreProviderAuthObserveParams]
  >(),
  read: jest.fn<Promise<CoreProviderAuthSnapshot>, []>(),
  follow: jest.fn<
    () => void,
    Parameters<
      typeof DaemonProviderAuthRouteModule.followProviderAuthEventsOnDaemon
    >
  >(),
};
jest.mock('../auth/daemon-provider-auth-route', () => ({
  ProviderAuthOwnerUnavailableError: class ProviderAuthOwnerUnavailableError extends Error {},
  selectDaemonProviderAuth: (): boolean => mockProviderAuthRoute.select(),
  observeProviderAuthOnDaemon: (
    params: CoreProviderAuthObserveParams,
  ): Promise<CoreProviderAuthObserveResult> =>
    mockProviderAuthRoute.observe(params),
  readProviderAuthStateOnDaemon: (): Promise<CoreProviderAuthSnapshot> =>
    mockProviderAuthRoute.read(),
  followProviderAuthEventsOnDaemon: (
    handlers: Parameters<
      typeof DaemonProviderAuthRouteModule.followProviderAuthEventsOnDaemon
    >[0],
  ): (() => void) => mockProviderAuthRoute.follow(handlers),
}));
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
import {
  claudeModelToReapplyAfterFallback,
  interruptClaudeSessionForStop,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-session';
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

  // CAN-10286: a typed steer joins a Claude turn only on the settings that
  // turn applies. The session reports them for its running user turn alone,
  // live (Claude applies a thinking change to the running query at once), and
  // nothing once the turn has ended.
  it('reports the running user turn its live settings, and nothing for another turn or after it ends', async () => {
    const finishQuery = createGate();
    scriptQuery(async function* (input) {
      const prompt = await input.next();
      if (prompt.done) return;
      yield initFrame('applied', prompt.value);
      await finishQuery.promise;
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        user_message_uuid: readString(prompt.value, 'uuid'),
      };
    });
    const log = eventLog();
    const session = await openSession('claude', 'applied', log.onEvent, {
      thinkingLevel: 'medium',
    });
    try {
      expect(session.getTypedSteerAppliedSettings?.('root-1')).toBeUndefined();
      sendInTurn(session, 'Start a long turn', 'root-1');
      await flushUntil(() => log.seen(isType('system')));
      expect(session.getTypedSteerAppliedSettings?.('root-1')).toEqual({
        provider: 'claude',
        thinkingLevel: 'medium',
        aiCreditsRouted: false,
      });
      expect(session.getTypedSteerAppliedSettings?.('root-2')).toBeUndefined();
      await session.setThinkingLevel('low');
      expect(
        session.getTypedSteerAppliedSettings?.('root-1')?.thinkingLevel,
      ).toBe('low');
      finishQuery.release();
      await flushUntil(() => log.seen(isType('result')));
      expect(session.getTypedSteerAppliedSettings?.('root-1')).toBeUndefined();
    } finally {
      finishQuery.release();
      await session.destroy();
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

// CAN-11048: the CLI keeps a model_fallback for its process's life.
describe('a Claude session the CLI moved onto a fallback model', () => {
  const models = jest.requireActual<typeof DesktopSharedTypesModule>(
    '@canopy/desktop-shared/types',
  );

  beforeEach(() => {
    models.initClaudeModels([{ id: 'sonnet', label: 'Sonnet 5.6' }]);
    models.initAgentModels([
      {
        id: 'agent_model_lead',
        name: 'Lead',
        baseModel: 'sonnet',
        instructions: 'Lead the team.',
        pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
        available: true,
      },
    ]);
  });

  afterEach(() => {
    models.initAgentModels([]);
    models.initClaudeModels([]);
  });

  it.each([
    ['nothing fell back', undefined, 'opus[1m]', undefined, undefined],
    ['it fell back', 'claude-opus-5-5', 'opus[1m]', 'opus[1m]', undefined],
    [
      'it fell back to the selection',
      'opus[1m]',
      'opus[1m]',
      undefined,
      undefined,
    ],
    ['nothing is selected', 'claude-opus-5-5', undefined, undefined, undefined],
    [
      'the CLI restates a fallback already applied again',
      'claude-opus-5-5',
      'opus[1m]',
      undefined,
      'claude-opus-5-5',
    ],
    [
      'the CLI falls back onto another model',
      'claude-sonnet-5-5',
      'opus[1m]',
      'opus[1m]',
      'claude-opus-5-5',
    ],
  ])(
    'decides the model to apply again when %s',
    (_case, fallbackModel, selectedModel, expected, reappliedFallbackModel) => {
      expect(
        claudeModelToReapplyAfterFallback({
          fallbackModel,
          selectedModel,
          reappliedFallbackModel,
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ['an Agent chat', 'agent_model_lead@sonnet', 'model_fallback', true],
    ['a plain chat', 'sonnet', 'model_fallback', true],
    ['a refusal fallback', 'sonnet', 'model_refusal_fallback', false],
  ])(
    'moves %s back onto its selection once, before its next turn',
    async (_case, selectedModel, subtype, reapplied) => {
      const order: string[] = [];
      const setModel = jest.fn((model: string) => {
        order.push(`setModel:${model}`);
        return Promise.resolve();
      });
      mockQuery.mockImplementation((params) => {
        const input = params.prompt[Symbol.asyncIterator]();
        async function* run(): AsyncGenerator<unknown, void> {
          for (let turn = 1; turn <= 3; turn += 1) {
            const prompt = await input.next();
            if (prompt.done) return;
            order.push(`prompt:${turn}`);
            yield initFrame('fallback', prompt.value);
            // CLI 2.1.354 restates the fallback on every turn of its process.
            yield {
              type: 'system',
              subtype,
              trigger: 'last_resort',
              original_model: 'claude-sonnet-5-6',
              fallback_model: 'claude-opus-5-5',
              content:
                'Switched to Opus 5.5 because Sonnet 5.6 returned an error',
              uuid: `fallback-${turn}`,
            };
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'done',
              user_message_uuid: readString(prompt.value, 'uuid'),
            };
          }
        }
        return Object.assign(run(), {
          cancelAsyncMessage: jest.fn(),
          interrupt: jest.fn(() =>
            Promise.resolve({ cancelled: [], still_queued: [] }),
          ),
          applyFlagSettings: jest.fn().mockResolvedValue(undefined),
          setPermissionMode: jest.fn().mockResolvedValue(undefined),
          setModel,
        });
      });
      const log = eventLog();
      const results = (): number =>
        log.events.filter(({ data }) => isType('result')(data)).length;
      const session = await openSession('claude', 'fallback', log.onEvent, {
        providerType: 'claude',
        model: 'sonnet',
        selectedModel,
      });
      try {
        for (let turn = 1; turn <= 3; turn += 1) {
          sendInTurn(session, `Turn ${turn}`, `user-${turn}`);
          await flushUntil(() => results() === turn);
        }
        expect(order).toEqual([
          'prompt:1',
          ...(reapplied ? ['setModel:sonnet'] : []),
          'prompt:2',
          'prompt:3',
        ]);
      } finally {
        await session.destroy();
      }
    },
  );

  it('asks for the selection once per fallback model, never after a refusal', async () => {
    const frames = [
      ['model_refusal_fallback', 'claude-opus-5-5'],
      ['model_fallback', 'claude-opus-5-5'],
      ['model_fallback', 'claude-opus-5-5'],
      ['model_fallback', 'claude-opus-5'],
      ['model_fallback', 'claude-opus-5'],
    ];
    const order: string[] = [];
    mockQuery.mockImplementation((params) => {
      const input = params.prompt[Symbol.asyncIterator]();
      async function* run(): AsyncGenerator<unknown, void> {
        for (const [index, [subtype, fallbackModel]] of frames.entries()) {
          const prompt = await input.next();
          if (prompt.done) return;
          order.push(`prompt:${index + 1}`);
          yield initFrame('fallback', prompt.value);
          yield {
            type: 'system',
            subtype,
            original_model: 'claude-sonnet-5-6',
            fallback_model: fallbackModel,
            uuid: `fallback-${index + 1}`,
          };
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'done',
            user_message_uuid: readString(prompt.value, 'uuid'),
          };
        }
      }
      return Object.assign(run(), {
        cancelAsyncMessage: jest.fn(),
        interrupt: jest.fn(() =>
          Promise.resolve({ cancelled: [], still_queued: [] }),
        ),
        applyFlagSettings: jest.fn().mockResolvedValue(undefined),
        setPermissionMode: jest.fn().mockResolvedValue(undefined),
        setModel: jest.fn((model: string) => {
          order.push(`setModel:${model}`);
          return Promise.resolve();
        }),
      });
    });
    const log = eventLog();
    const results = (): number =>
      log.events.filter(({ data }) => isType('result')(data)).length;
    const session = await openSession('claude', 'fallback', log.onEvent, {
      providerType: 'claude',
      model: 'sonnet',
      selectedModel: 'sonnet',
    });
    try {
      for (let turn = 1; turn <= frames.length; turn += 1) {
        sendInTurn(session, `Turn ${turn}`, `user-${turn}`);
        await flushUntil(() => results() === turn);
      }
      expect(order).toEqual([
        'prompt:1',
        'prompt:2',
        'setModel:sonnet',
        'prompt:3',
        'prompt:4',
        'setModel:sonnet',
        'prompt:5',
      ]);
    } finally {
      await session.destroy();
    }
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
      chatTurn: true,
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
    await usageAuthority.restartUsageAuthority(quota);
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
      await quota.markProviderQuotaReached(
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

describe('CAN-9909 A3 main follows the provider auth owner', () => {
  const auth = jest.requireActual<typeof ProviderAuthStateModule>(
    '../auth/provider-auth-state',
  );
  const sessionPort = jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  );
  const invalidate = jest.fn(() => Promise.resolve());
  let owner:
    | Parameters<
        typeof DaemonProviderAuthRouteModule.followProviderAuthEventsOnDaemon
      >[0]
    | undefined;
  const following = (): NonNullable<typeof owner> => {
    if (!owner) throw new Error('main is not following the owner');
    return owner;
  };
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };
  const signedIn = (email: string): CoreProviderAuthStatus => ({
    authenticated: true,
    accountLabel: email,
    detail: null,
    error: null,
    accountEmail: email,
    accountKind: 'subscription',
  });
  const signedOut: CoreProviderAuthStatus = {
    authenticated: false,
    accountLabel: null,
    detail: null,
    error: 'Not signed in.',
  };
  const cached = (
    status: CoreProviderAuthStatus,
  ): Partial<CoreProviderAuthProviderState> => ({
    cache: { status, checkedAtMs: Date.now() },
  });
  const confirmed = (
    email: string,
  ): Partial<CoreProviderAuthProviderState> => ({
    ...cached(signedIn(email)),
    lastConfirmedStatus: signedIn(email),
    confirmedFingerprint: `fp:${email}`,
    lastSignIn: {
      status: signedIn(email),
      fingerprint: `fp:${email}`,
      connectSource: 'at_startup',
    },
  });
  const snapshot = (
    revision: number,
    providers: {
      claude?: Partial<CoreProviderAuthProviderState>;
      codex?: Partial<CoreProviderAuthProviderState>;
    } = {},
  ): CoreProviderAuthSnapshot => {
    const state = (
      over: Partial<CoreProviderAuthProviderState> = {},
    ): CoreProviderAuthProviderState => ({
      cache: null,
      lastConfirmedStatus: null,
      confirmedFingerprint: null,
      pendingFingerprint: null,
      unknownSessionBaseline: false,
      indeterminateBaselineAtMs: null,
      lastSignIn: null,
      ...over,
    });
    return {
      epoch: 'epoch-1',
      revision,
      providers: {
        claude: state(providers.claude),
        codex: state(providers.codex),
      },
    };
  };
  /** Main (re)attaches to the owner's stream and reads this state. */
  const attach = async (state: CoreProviderAuthSnapshot): Promise<void> => {
    mockProviderAuthRoute.read.mockResolvedValueOnce(state);
    following().onAttached();
    await settle();
  };
  const heard: Array<[string, string, string]> = [];

  beforeEach(() => {
    jest.useRealTimers();
    auth.resetProviderAuthStateForTests();
    heard.length = 0;
    owner = undefined;
    invalidate.mockClear();
    mockProviderAuthRoute.select.mockReset().mockReturnValue(true);
    mockProviderAuthRoute.observe.mockReset();
    mockProviderAuthRoute.read.mockReset();
    mockProviderAuthRoute.follow.mockReset().mockImplementation((handlers) => {
      owner = handlers;
      return (): void => undefined;
    });
    sessionPort.resetAgentSessionRuntimeForTests();
    sessionPort.configureAgentSessionRuntime({
      invalidateProviderAuthSessions: invalidate,
    } as unknown as Parameters<
      typeof AgentSessionModule.configureAgentSessionRuntime
    >[0]);
    auth.subscribeConfirmedProviderAuth((event) => {
      heard.push([event.provider, event.fingerprint, event.connectSource]);
    });
  });
  afterEach(() => {
    auth.resetProviderAuthStateForTests();
    sessionPort.resetAgentSessionRuntimeForTests();
  });

  it('retires the old account a resync passed over while an observation was in flight', async () => {
    await attach(snapshot(1, { codex: confirmed('a') }));
    let reply: ((result: CoreProviderAuthObserveResult) => void) | undefined;
    mockProviderAuthRoute.observe.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    // The stream drops; meanwhile the owner confirms B.
    following().onDetached();
    await attach(snapshot(3, { codex: confirmed('b') }));
    reply?.({
      status: signedIn('b'),
      snapshot: snapshot(4, { codex: confirmed('b') }),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'explicit',
        invalidate: null,
        signIn: null,
      },
    });
    await commit;
    await settle();
    expect(invalidate.mock.calls).toEqual([
      [
        'codex',
        'daemon-resync',
        { activeTurnPolicy: 'preserve', preservePreparingTurns: true },
      ],
    ]);
    expect(heard).toEqual([
      ['codex', 'fp:a', 'at_startup'],
      ['codex', 'fp:b', 'external_change'],
    ]);
  });

  it('applies a first confirmed sign-in a resync skipped past', async () => {
    await attach(snapshot(1, { claude: { unknownSessionBaseline: true } }));
    following().onDetached();
    await attach(snapshot(3, { claude: confirmed('a') }));
    expect(invalidate.mock.calls).toEqual([
      [
        'claude',
        'daemon-resync',
        { activeTurnPolicy: 'preserve', preservePreparingTurns: true },
      ],
    ]);
    expect(heard).toEqual([['claude', 'fp:a', 'at_startup']]);
  });

  it('never serves a cached sign-out the owner did not see replaced by a sign-in', async () => {
    await attach(snapshot(1, { codex: cached(signedOut) }));
    expect(auth.peekProviderNativeAuthAvailability().codex).toBe(false);
    mockProviderAuthRoute.observe.mockRejectedValueOnce(
      new Error('owner refused'),
    );
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    // Another provider's revision puts main back in sync with the owner.
    following().onItem({
      snapshot: snapshot(2, { codex: cached(signedOut) }),
      transition: {
        provider: 'claude',
        reason: 'probe',
        outcome: 'unknown',
        invalidate: null,
        signIn: null,
      },
    });
    await settle();
    expect(auth.peekProviderNativeAuthAvailability().codex).toBeUndefined();
    expect(
      auth.peekFreshProviderNativeAuthAvailability().codex,
    ).toBeUndefined();
    // The owner recording the sign-in settles it.
    mockProviderAuthRoute.observe.mockResolvedValueOnce({
      status: signedIn('b'),
      snapshot: snapshot(3, { codex: confirmed('b') }),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'first',
        invalidate: null,
        signIn: null,
      },
    });
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    expect(auth.peekProviderNativeAuthAvailability().codex).toBe(true);
  });

  it('never reports a cached sign-out once the auth owner is lost', async () => {
    await attach(snapshot(1, { claude: cached(signedOut) }));
    expect(auth.peekProviderNativeAuthAvailability().claude).toBe(false);
    mockProviderAuthRoute.select.mockReturnValue(false);
    expect(auth.peekProviderNativeAuthAvailability().claude).toBeUndefined();
    expect(
      auth.peekFreshProviderNativeAuthAvailability().claude,
    ).toBeUndefined();
  });

  /** An observation whose reply the test sends when it chooses. */
  const heldReply = (): {
    send: (result: CoreProviderAuthObserveResult) => void;
  } => {
    let send: ((result: CoreProviderAuthObserveResult) => void) | undefined;
    mockProviderAuthRoute.observe.mockReturnValueOnce(
      new Promise((resolve) => {
        send = resolve;
      }),
    );
    return {
      send: (result): void => {
        if (!send) throw new Error('the observation was never sent');
        send(result);
      },
    };
  };
  const inEpoch = (
    epoch: string,
    state: CoreProviderAuthSnapshot,
  ): CoreProviderAuthSnapshot => ({ ...state, epoch });
  const signedOutConfirmed: Partial<CoreProviderAuthProviderState> = {
    ...cached(signedOut),
    lastConfirmedStatus: signedOut,
    confirmedFingerprint: 'unauthenticated',
  };
  const signedInVia = (
    email: string,
    connectSource: 'at_startup' | 'in_app' | 'external_change',
  ): Partial<CoreProviderAuthProviderState> => ({
    ...confirmed(email),
    lastSignIn: {
      status: signedIn(email),
      fingerprint: `fp:${email}`,
      connectSource,
    },
  });
  const otherProviderItem = (
    snap: CoreProviderAuthSnapshot,
  ): CoreProviderAuthEventsItem => ({
    snapshot: snap,
    transition: {
      provider: 'claude',
      reason: 'probe',
      outcome: 'unknown',
      invalidate: null,
      signIn: null,
    },
  });

  it('a reply or read sent before a failed sign-in write never makes a cached sign-out trusted again', async () => {
    await attach(snapshot(2, { codex: cached(signedOut) }));
    // A read and a managed commit go out before the sign-in write fails.
    let readReply: ((state: CoreProviderAuthSnapshot) => void) | undefined;
    mockProviderAuthRoute.read.mockReturnValueOnce(
      new Promise((resolve) => {
        readReply = resolve;
      }),
    );
    following().onAttached();
    const early = heldReply();
    const earlyCommit = auth.commitVerifiedCodexAccount(signedIn('a'));
    mockProviderAuthRoute.observe.mockRejectedValueOnce(
      new Error('owner refused'),
    );
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    following().onItem(
      otherProviderItem(snapshot(3, { codex: cached(signedOut) })),
    );
    await settle();
    // The older read lands late, stale, showing a sign-in.
    readReply?.(snapshot(1, { codex: confirmed('a') }));
    await settle();
    expect(auth.peekProviderNativeAuthAvailability().codex).toBeUndefined();
    // The older commit's reply lands, then the owner shows signed out again.
    early.send({
      status: signedIn('a'),
      snapshot: snapshot(4, { codex: confirmed('a') }),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'first',
        invalidate: null,
        signIn: null,
      },
    });
    await earlyCommit;
    following().onItem(
      otherProviderItem(snapshot(5, { codex: cached(signedOut) })),
    );
    await settle();
    expect(auth.peekProviderNativeAuthAvailability().codex).toBeUndefined();
    expect(
      auth.peekFreshProviderNativeAuthAvailability().codex,
    ).toBeUndefined();
  });

  it('never trusts a held sign-out while the old sessions are still being retired', async () => {
    await attach(snapshot(1, { codex: signedOutConfirmed }));
    mockProviderAuthRoute.observe.mockRejectedValueOnce(
      new Error('owner refused'),
    );
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    let retired: (() => void) | undefined;
    invalidate.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        retired = resolve;
      }),
    );
    mockProviderAuthRoute.observe.mockResolvedValueOnce({
      status: signedIn('b'),
      snapshot: snapshot(2, { codex: signedInVia('b', 'in_app') }),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'passive',
        invalidate: 'preserve',
        signIn: null,
      },
    });
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(auth.peekProviderNativeAuthAvailability().codex).toBeUndefined();
    expect(
      auth.peekFreshProviderNativeAuthAvailability().codex,
    ).toBeUndefined();
    retired?.();
    await commit;
    await settle();
    expect(auth.peekProviderNativeAuthAvailability().codex).toBe(true);
  });

  it('retires the old account when a deferred first confirmation of a new one only notifies', async () => {
    await attach(snapshot(1, { codex: confirmed('a') }));
    const pending = heldReply();
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    // The owner restarts empty while the commit is in flight.
    following().onDetached();
    await attach(inEpoch('epoch-2', snapshot(1)));
    pending.send({
      status: signedIn('b'),
      snapshot: inEpoch(
        'epoch-2',
        snapshot(2, { codex: signedInVia('b', 'in_app') }),
      ),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'first',
        invalidate: null,
        signIn: {
          status: signedIn('b'),
          fingerprint: 'fp:b',
          connectSource: 'in_app',
        },
      },
    });
    await commit;
    await settle();
    expect(invalidate.mock.calls).toEqual([
      [
        'codex',
        'daemon-resync',
        { activeTurnPolicy: 'preserve', preservePreparingTurns: true },
      ],
    ]);
    expect(heard).toEqual([
      ['codex', 'fp:a', 'at_startup'],
      ['codex', 'fp:b', 'in_app'],
    ]);
  });

  it('a confirmed sign-out across a revision gap retires the sessions once', async () => {
    await attach(snapshot(1, { codex: confirmed('a') }));
    const pending = heldReply();
    const commit = auth.commitVerifiedCodexAccount(signedIn('a'));
    const signOut: CoreProviderAuthEventsItem = {
      snapshot: snapshot(3, { codex: signedOutConfirmed }),
      transition: {
        provider: 'codex',
        reason: 'probe',
        outcome: 'passive',
        invalidate: 'preserve',
        signIn: null,
      },
    };
    pending.send({ status: signedOut, ...signOut });
    following().onItem(signOut);
    await commit;
    await settle();
    expect(invalidate.mock.calls).toEqual([
      [
        'codex',
        'probe',
        { activeTurnPolicy: 'preserve', preservePreparingTurns: true },
      ],
    ]);
  });

  it('carries an unknown session baseline across an owner restart read during an observation', async () => {
    await attach(snapshot(1, { codex: { unknownSessionBaseline: true } }));
    const pending = heldReply();
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    following().onDetached();
    await attach(inEpoch('epoch-2', snapshot(1)));
    mockProviderAuthRoute.observe.mockResolvedValue({
      status: null,
      snapshot: inEpoch(
        'epoch-2',
        snapshot(3, { codex: { unknownSessionBaseline: true } }),
      ),
      transition: {
        provider: 'codex',
        reason: 'baseline-unrecorded',
        outcome: 'recorded',
        invalidate: null,
        signIn: null,
      },
    });
    pending.send({
      status: null,
      snapshot: inEpoch('epoch-2', snapshot(2)),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'unknown',
        invalidate: null,
        signIn: null,
      },
    });
    await commit;
    await settle();
    expect(mockProviderAuthRoute.observe).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'codex', kind: 'baseline_failed' }),
    );
  });

  it('a baseline report flushed during a deferred resync still retires the session it was for', async () => {
    await attach(snapshot(1));
    // A session starts while the owner can't record its baseline.
    mockProviderAuthRoute.select.mockReturnValue(false);
    await expect(
      auth.ensureProviderAuthBaselineForSession('codex', 'session'),
    ).resolves.toBe(false);
    mockProviderAuthRoute.select.mockReturnValue(true);
    const pending = heldReply();
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    mockProviderAuthRoute.observe.mockResolvedValueOnce({
      status: null,
      snapshot: snapshot(4, { codex: confirmed('b') }),
      transition: {
        provider: 'codex',
        reason: 'baseline-unrecorded',
        outcome: 'recorded',
        invalidate: null,
        signIn: null,
      },
    });
    following().onDetached();
    await attach(snapshot(3, { codex: confirmed('b') }));
    pending.send({
      status: signedIn('b'),
      snapshot: snapshot(5, { codex: confirmed('b') }),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'explicit',
        invalidate: null,
        signIn: null,
      },
    });
    await commit;
    await settle();
    expect(invalidate.mock.calls).toEqual([
      [
        'codex',
        'daemon-resync',
        { activeTurnPolicy: 'preserve', preservePreparingTurns: true },
      ],
    ]);
  });

  it('keeps the old account visible until a deferred resync retires it, and keeps the in-app source', async () => {
    await attach(snapshot(1, { codex: confirmed('a') }));
    const pending = heldReply();
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    following().onDetached();
    await attach(snapshot(3, { codex: signedInVia('b', 'in_app') }));
    expect(auth.peekProviderAccountIdentity('codex')?.accountEmail).toBe('a');
    pending.send({
      status: signedIn('b'),
      snapshot: snapshot(4, { codex: signedInVia('b', 'in_app') }),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'explicit',
        invalidate: null,
        signIn: null,
      },
    });
    await commit;
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(auth.peekProviderAccountIdentity('codex')?.accountEmail).toBe('b');
    expect(heard).toEqual([
      ['codex', 'fp:a', 'at_startup'],
      ['codex', 'fp:b', 'in_app'],
    ]);
  });

  const machine = (): AuthOwnerModule.ProviderAuthStateMachine =>
    jest
      .requireActual<
        typeof AuthOwnerModule
      >('@canopy/core-runtime/node/agent/provider-auth')
      .createProviderAuthStateMachine({ epoch: 'epoch-1' });
  const observe = (
    state: ReturnType<typeof machine>,
    email: string,
    managed = false,
  ): CoreProviderAuthObserveResult =>
    state.observe({
      provider: 'codex',
      kind: managed ? 'managed_commit' : 'probe',
      status: signedIn(email),
      fingerprint: 'fp:' + email,
      reason: managed ? 'managed-login' : 'probe',
      forceInvalidation: false,
      explicitInvalidationApplied: managed,
    });

  it('ignores a read completed after the stream detached', async () => {
    await attach(snapshot(1, { codex: signedOutConfirmed }));
    const read = Promise.withResolvers<CoreProviderAuthSnapshot>();
    mockProviderAuthRoute.read.mockReturnValueOnce(read.promise);
    following().onAttached();
    following().onDetached();
    read.resolve(snapshot(2, { codex: signedOutConfirmed }));
    await settle();
    expect(auth.peekProviderNativeAuthAvailability().codex).toBeUndefined();
  });

  it('keeps the session baseline pending until the owner acknowledges the report', async () => {
    const state = machine();
    await attach(state.snapshot());
    mockProviderAuthRoute.select.mockReturnValue(false);
    await auth.ensureProviderAuthBaselineForSession('codex', 'offline');
    mockProviderAuthRoute.select.mockReturnValue(true);
    const report = heldReply();
    await attach(state.snapshot());
    expect(mockProviderAuthRoute.observe).toHaveBeenCalledTimes(1);
    following().onItem(observe(state, 'a'));
    report.send(
      state.observe({
        provider: 'codex',
        kind: 'baseline_failed',
        status: null,
        fingerprint: null,
        reason: 'baseline-unrecorded',
        forceInvalidation: false,
        explicitInvalidationApplied: false,
      }),
    );
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('shares deferred session retirement across all outstanding observations', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    const retired = Promise.withResolvers<void>();
    invalidate.mockReturnValueOnce(retired.promise);
    const first = heldReply();
    const second = heldReply();
    const done = jest.fn();
    const a = auth.commitVerifiedCodexAccount(signedIn('a')).then(done);
    const b = auth.commitVerifiedCodexAccount(signedIn('a')).then(done);
    const early = observe(state, 'a', true);
    const later = observe(state, 'a', true);
    observe(state, 'b');
    await attach(observe(state, 'b').snapshot);
    first.send(early);
    second.send(later);
    await settle();
    const before = done.mock.calls.length;
    retired.resolve();
    await Promise.all([a, b]);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(before).toBe(0);
    expect(done).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a managed retirement across a revision gap', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    observe(state, 'a');
    const change = observe(state, 'b', true);
    mockProviderAuthRoute.observe.mockResolvedValueOnce(change);
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    following().onItem(change);
    await settle();
    expect(invalidate).not.toHaveBeenCalled();
    expect(heard.at(-1)).toEqual(['codex', 'fp:b', 'in_app']);
  });

  it('ignores late stream delivery after a read already reconciled that revision', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    observe(state, 'b');
    const change = observe(state, 'b');
    await attach(change.snapshot);
    following().onItem(change);
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(heard).toHaveLength(2);
  });

  it('keeps the old mirror and retries a failed retirement on reattach', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    observe(state, 'b');
    const change = observe(state, 'b');
    invalidate.mockRejectedValueOnce(new Error('retirement failed'));
    following().onItem(change);
    await settle();
    expect(auth.peekProviderAccountIdentity('codex')?.accountEmail).toBe('a');
    await attach(change.snapshot);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(auth.peekProviderAccountIdentity('codex')?.accountEmail).toBe('b');
    expect(heard).toHaveLength(2);
  });

  it('guards shared probe answers and cached sign-outs from the start of a managed sign-in', async () => {
    await attach(snapshot(1, { codex: signedOutConfirmed }));
    const early = heldReply();
    const refresh = auth.getCachedCodexAuthStatusObserved('check', {
      forceRefresh: true,
    });
    await settle();
    expect(mockProviderAuthRoute.observe.mock.calls[0]?.[0]).toMatchObject({
      kind: 'probe',
      status: { authenticated: false },
    });
    const pending = heldReply();
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    const peek = auth.peekProviderNativeAuthAvailability().codex;
    const shared = auth.getCachedCodexAuthStatusObserved('also', {
      forceRefresh: true,
    });
    pending.send({
      status: signedIn('b'),
      snapshot: snapshot(3, { codex: signedInVia('b', 'in_app') }),
      transition: {
        provider: 'codex',
        reason: 'managed-login',
        outcome: 'explicit',
        invalidate: null,
        signIn: null,
      },
    });
    early.send({
      status: signedOut,
      snapshot: snapshot(2, { codex: signedOutConfirmed }),
      transition: {
        provider: 'codex',
        reason: 'check',
        outcome: 'unchanged',
        invalidate: null,
        signIn: null,
      },
    });
    await commit;
    expect(peek).toBeUndefined();
    for (const result of await Promise.all([refresh, shared]))
      expect(result.authenticated || result.probeFailed).toBe(true);
  });
  it('discards an account probe started before a managed account switch', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    const read = Promise.withResolvers<unknown>();
    mockAccountRequest.mockReturnValueOnce(read.promise);
    mockProviderAuthRoute.observe.mockImplementation((params) =>
      Promise.resolve(state.observe(params)),
    );
    const refresh = auth.getCachedCodexAuthStatusObserved('old', {
      forceRefresh: true,
    });
    await settle();
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    read.resolve({
      account: { type: 'chatgpt', email: 'a', planType: 'plus' },
      requiresOpenaiAuth: true,
    });
    const result = await refresh;
    expect(result.accountEmail).not.toBe('a');
    expect(state.snapshot().providers.codex.cache?.status.accountEmail).toBe(
      'b',
    );
    expect(auth.peekProviderAccountIdentity('codex')?.accountEmail).toBe('b');
  });

  it('rejects a probe that reaches the daemon after the next sign-in', async () => {
    const state = machine();
    await attach(state.snapshot());
    const delivered = Promise.withResolvers<void>();
    mockProviderAuthRoute.observe.mockImplementation(async (params) => {
      if (params.kind === 'probe') await delivered.promise;
      return state.observe(params);
    });
    const check = auth.checkCodexAuthStatusObserved('early');
    await settle();
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    delivered.resolve();
    await check;
    expect(state.snapshot().providers.codex.cache?.status.accountEmail).toBe(
      'b',
    );
    expect(auth.peekProviderNativeAuthAvailability().codex).toBe(true);
  });

  it('records an explicit sign-in after a routine check saw the new account first', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    mockProviderAuthRoute.observe.mockImplementation((params) =>
      Promise.resolve(state.observe(params)),
    );
    const account = {
      account: { type: 'chatgpt', email: 'b', planType: 'plus' },
      requiresOpenaiAuth: true,
    };
    const explicitRead = Promise.withResolvers<unknown>();
    mockAccountRequest.mockReturnValueOnce(explicitRead.promise);
    const explicit = auth.checkCodexAuthStatusObserved('login', {
      forceAuthenticatedInvalidation: true,
    });
    await settle();
    // The login modal's poll sees the new account while the explicit
    // post-login probe is still waiting on its answer.
    mockAccountRequest.mockResolvedValueOnce(account);
    await auth.checkCodexAuthStatusObserved('poll');
    explicitRead.resolve(account);
    const result = await explicit;
    await settle();
    expect(result).toMatchObject({ authenticated: true, accountEmail: 'b' });
    expect(mockProviderAuthRoute.observe).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'login', forceInvalidation: true }),
    );
    expect(state.snapshot().providers.codex.lastSignIn).toMatchObject({
      status: { accountEmail: 'b' },
      connectSource: 'in_app',
    });
    expect(invalidate).toHaveBeenCalledWith('codex', 'login', {
      activeTurnPolicy: 'interrupt',
    });
  });

  it('answers a refresh overtaken by an explicit sign-in in flight with the signed-in account', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    const delivered = Promise.withResolvers<void>();
    mockProviderAuthRoute.observe.mockImplementation(async (params) => {
      if (params.reason === 'login') await delivered.promise;
      return state.observe(params);
    });
    const account = {
      account: { type: 'chatgpt', email: 'b', planType: 'plus' },
      requiresOpenaiAuth: true,
    };
    const modalRead = Promise.withResolvers<unknown>();
    mockAccountRequest.mockReturnValueOnce(modalRead.promise);
    // The login modal refreshes as soon as the sign-in terminal exits.
    const refresh = auth.getCachedCodexAuthStatusObserved('modal', {
      forceRefresh: true,
    });
    await settle();
    mockAccountRequest.mockResolvedValueOnce(account);
    const explicit = auth.checkCodexAuthStatusObserved('login', {
      forceAuthenticatedInvalidation: true,
    });
    await settle();
    modalRead.resolve(account);
    await settle();
    delivered.resolve();
    const [answer] = await Promise.all([refresh, explicit]);
    expect(answer.probeFailed).toBeFalsy();
    expect(answer).toMatchObject({ authenticated: true, accountEmail: 'b' });
  });

  it('answers a refresh superseded by a managed sign-in with the newly verified account', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    mockProviderAuthRoute.observe.mockImplementation((params) =>
      Promise.resolve(state.observe(params)),
    );
    const read = Promise.withResolvers<unknown>();
    mockAccountRequest.mockReturnValueOnce(read.promise);
    const refresh = auth.getCachedCodexAuthStatusObserved('old', {
      forceRefresh: true,
    });
    await settle();
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    // Model recovery's post-login refresh joins the one already in flight.
    const joined = auth.getCachedCodexAuthStatusObserved('recovery', {
      forceRefresh: true,
    });
    read.resolve({
      account: { type: 'chatgpt', email: 'a', planType: 'plus' },
      requiresOpenaiAuth: true,
    });
    for (const result of await Promise.all([refresh, joined])) {
      expect(result.probeFailed).toBeFalsy();
      expect(result).toMatchObject({ authenticated: true, accountEmail: 'b' });
    }
  });

  it('never marks a newly verified account inconclusive for a probe that failed after starting before it', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    mockProviderAuthRoute.observe.mockImplementation((params) =>
      Promise.resolve(state.observe(params)),
    );
    const read = Promise.withResolvers<unknown>();
    mockAccountRequest.mockReturnValueOnce(read.promise);
    const check = auth.checkCodexAuthStatusObserved('old');
    await settle();
    await auth.commitVerifiedCodexAccount(signedIn('b'));
    read.reject(new Error('app-server restarted'));
    const result = await check;
    await settle();
    expect(result.accountEmail).not.toBe('a');
    expect(
      state.snapshot().providers.codex.cache?.status.probeFailed,
    ).toBeFalsy();
    expect(state.snapshot().providers.codex.cache?.status.accountEmail).toBe(
      'b',
    );
    expect(auth.peekProviderNativeAuthAvailability().codex).toBe(true);
  });

  it('records a probe failure that started after a sign-in was sent', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    const acked = Promise.withResolvers<void>();
    mockProviderAuthRoute.observe.mockImplementation(async (params) => {
      if (params.reason === 'poll') await acked.promise;
      return state.observe(params);
    });
    mockAccountRequest.mockResolvedValueOnce({
      account: { type: 'chatgpt', email: 'a', planType: 'plus' },
      requiresOpenaiAuth: true,
    });
    const poll = auth.checkCodexAuthStatusObserved('poll');
    await settle();
    mockAccountRequest.mockRejectedValueOnce(new Error('app-server down'));
    const check = auth.checkCodexAuthStatusObserved('outage');
    await settle();
    acked.resolve();
    await Promise.all([poll, check]);
    expect(mockProviderAuthRoute.observe).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'probe_failed', reason: 'outage' }),
    );
  });

  it.each([
    ['the failure reaches the owner first', ['outage', 'poll']],
    ['the sign-in reaches the owner first', ['poll', 'outage']],
  ] as const)(
    'keeps a newer probe failure over an earlier sign-in when %s',
    async (_, order) => {
      const state = machine();
      await attach(state.snapshot());
      const gates = {
        poll: Promise.withResolvers<void>(),
        outage: Promise.withResolvers<void>(),
      };
      const delivered: string[] = [];
      mockProviderAuthRoute.observe.mockImplementation(async (params) => {
        const reason = params.reason as keyof typeof gates;
        await gates[reason].promise;
        delivered.push(reason);
        return state.observe(params);
      });
      mockAccountRequest.mockResolvedValueOnce({
        account: { type: 'chatgpt', email: 'a', planType: 'plus' },
        requiresOpenaiAuth: true,
      });
      const poll = auth.checkCodexAuthStatusObserved('poll');
      await settle();
      mockAccountRequest.mockRejectedValueOnce(new Error('app-server down'));
      const check = auth.checkCodexAuthStatusObserved('outage');
      await settle();
      for (const reason of order) {
        gates[reason].resolve();
        await settle();
      }
      await Promise.all([poll, check]);
      await settle();
      expect(delivered).toEqual(order);
      const settled = state.snapshot().providers.codex;
      // The sign-in's identity is accepted; the newer failure still stands.
      expect(settled.lastConfirmedStatus?.accountEmail).toBe('a');
      expect(settled.cache?.status).toMatchObject({
        authenticated: true,
        accountEmail: 'a',
        probeFailed: true,
      });
    },
  );

  it('keeps the newest failure when an older failure reaches the owner after it and an earlier sign-in follows', async () => {
    const state = machine();
    await attach(state.snapshot());
    const gates = {
      usage: Promise.withResolvers<void>(),
      poll: Promise.withResolvers<void>(),
      settings: Promise.withResolvers<void>(),
    };
    mockProviderAuthRoute.observe.mockImplementation(async (params) => {
      await gates[params.reason as keyof typeof gates].promise;
      return state.observe(params);
    });
    // Sent in this order: an older failure, a sign-in, a newer failure.
    mockAccountRequest.mockRejectedValueOnce(new Error('app-server down'));
    const usage = auth.checkCodexAuthStatusObserved('usage');
    await settle();
    mockAccountRequest.mockResolvedValueOnce({
      account: { type: 'chatgpt', email: 'a', planType: 'plus' },
      requiresOpenaiAuth: true,
    });
    const poll = auth.checkCodexAuthStatusObserved('poll');
    await settle();
    mockAccountRequest.mockRejectedValueOnce(new Error('app-server down'));
    const settings = auth.checkCodexAuthStatusObserved('settings');
    await settle();
    // Delivered newest failure first, then the older failure, then the sign-in.
    for (const reason of ['settings', 'usage', 'poll'] as const) {
      gates[reason].resolve();
      await settle();
    }
    await Promise.all([usage, poll, settings]);
    await settle();
    const settled = state.snapshot().providers.codex;
    expect(settled.lastConfirmedStatus?.accountEmail).toBe('a');
    expect(settled.cache?.status).toMatchObject({
      authenticated: true,
      accountEmail: 'a',
      probeFailed: true,
    });
  });

  it('answers a failure a sign-in overtook during its owner call with the settled account', async () => {
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    const replies = {
      probe_failed: Promise.withResolvers<void>(),
      managed_commit: Promise.withResolvers<void>(),
    };
    mockProviderAuthRoute.observe.mockImplementation(async (params) => {
      // The owner records each observation at once; only its reply waits.
      const result = state.observe(params);
      if (params.kind === 'probe_failed' || params.kind === 'managed_commit')
        await replies[params.kind].promise;
      return result;
    });
    mockAccountRequest.mockRejectedValueOnce(new Error('app-server down'));
    const refresh = auth.getCachedCodexAuthStatusObserved('outage', {
      forceRefresh: true,
    });
    await settle();
    expect(mockProviderAuthRoute.observe).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'probe_failed', reason: 'outage' }),
    );
    // Model recovery joins the refresh already in flight.
    const joined = auth.getCachedCodexAuthStatusObserved('recovery', {
      forceRefresh: true,
    });
    const commit = auth.commitVerifiedCodexAccount(signedIn('b'));
    await settle();
    replies.probe_failed.resolve();
    await settle();
    replies.managed_commit.resolve();
    await commit;
    for (const result of await Promise.all([refresh, joined])) {
      expect(result.probeFailed).toBeFalsy();
      expect(result).toMatchObject({ authenticated: true, accountEmail: 'b' });
    }
  });

  it.each([
    ['its stream item arrives while the reply is out', 'stream'],
    ['a reconnect read reports it after the reply is lost', 'reconnect'],
  ] as const)(
    'interrupts sessions once for an explicit sign-in whose owner reply is lost when %s',
    async (_, delivery) => {
      const { ProviderAuthOwnerUnavailableError } = jest.requireMock<
        typeof DaemonProviderAuthRouteModule
      >('../auth/daemon-provider-auth-route');
      const state = machine();
      await attach(observe(state, 'a').snapshot);
      // The first retirement is still running when the second delivery lands.
      const retiring = Promise.withResolvers<void>();
      invalidate.mockReturnValueOnce(retiring.promise);
      mockProviderAuthRoute.observe.mockImplementation(async (params) => {
        const result = state.observe(params);
        if (params.reason !== 'login') return result;
        if (delivery === 'stream') following().onItem(result);
        await settle();
        throw new ProviderAuthOwnerUnavailableError();
      });
      mockAccountRequest.mockResolvedValueOnce({
        account: { type: 'chatgpt', email: 'b', planType: 'plus' },
        requiresOpenaiAuth: true,
      });
      const login = auth.checkCodexAuthStatusObserved('login', {
        forceAuthenticatedInvalidation: true,
      });
      await settle();
      if (delivery === 'reconnect') {
        following().onDetached();
        await attach(state.snapshot());
      }
      retiring.resolve();
      await login;
      await settle();
      expect(invalidate.mock.calls).toEqual([
        ['codex', 'login', { activeTurnPolicy: 'interrupt' }],
      ]);
      expect(auth.peekProviderAccountIdentity('codex')?.accountEmail).toBe('b');
    },
  );

  it('interrupts sessions once per sign-in when a second sign-in is out as a reconnect reports the first, whose reply was lost', async () => {
    const { ProviderAuthOwnerUnavailableError } = jest.requireMock<
      typeof DaemonProviderAuthRouteModule
    >('../auth/daemon-provider-auth-route');
    const state = machine();
    await attach(observe(state, 'a').snapshot);
    const second = Promise.withResolvers<void>();
    let logins = 0;
    mockProviderAuthRoute.observe.mockImplementation(async (params) => {
      if (params.reason !== 'login') return state.observe(params);
      logins += 1;
      if (logins === 1) {
        state.observe(params);
        throw new ProviderAuthOwnerUnavailableError();
      }
      await second.promise;
      return state.observe(params);
    });
    for (let i = 0; i < 2; i += 1)
      mockAccountRequest.mockResolvedValueOnce({
        account: { type: 'chatgpt', email: 'b', planType: 'plus' },
        requiresOpenaiAuth: true,
      });
    // The first sign-in's reply is lost: main interrupts as a fallback.
    await auth.checkCodexAuthStatusObserved('login', {
      forceAuthenticatedInvalidation: true,
    });
    await settle();
    const login = auth.checkCodexAuthStatusObserved('login', {
      forceAuthenticatedInvalidation: true,
    });
    await settle();
    // While the second is out, a reconnect reports the first's decision.
    following().onDetached();
    await attach(state.snapshot());
    second.resolve();
    await login;
    await settle();
    expect(invalidate.mock.calls).toEqual([
      ['codex', 'login', { activeTurnPolicy: 'interrupt' }],
      ['codex', 'login', { activeTurnPolicy: 'interrupt' }],
    ]);
    expect(auth.peekProviderAccountIdentity('codex')?.accountEmail).toBe('b');
  });

  it('joins verification once the verified account commit has begun', async () => {
    const { CodexLoginManager } = jest.requireActual<typeof LoginModule>(
      '../auth/codex-login',
    );
    const manager = new CodexLoginManager();
    const recorded = Promise.withResolvers<void>();
    const committing = Promise.withResolvers<void>();
    const account = signedIn('b');
    const facade = jest.requireMock<typeof ProviderAuthStateModule>(
      '../auth/provider-auth-state',
    );
    jest.mocked(facade.verifiedCodexAccountStatus).mockReturnValueOnce(account);
    jest
      .mocked(facade.commitVerifiedCodexAccount)
      .mockImplementationOnce(async () => {
        committing.resolve();
        await recorded.promise;
        return account;
      });
    const release = jest.fn();
    Object.assign(manager, {
      state: { attemptId: 'test', phase: 'waiting', activeWorkCount: 0 },
      session: {
        retireLogin: jest.fn(() => Promise.resolve()),
        verifyAccount: jest.fn(() => Promise.resolve({})),
        close: jest.fn(() => Promise.resolve()),
        ready: Promise.resolve(),
      },
      releaseSessions: release,
    });
    const verification = manager.finish('success');
    await committing.promise;
    const cancellation = manager.finish('cancelled');
    await settle();
    recorded.resolve();
    for (const result of await Promise.all([verification, cancellation]))
      expect(result).toMatchObject({
        phase: 'complete',
        outcome: 'success',
        account,
      });
    expect(release).toHaveBeenCalledTimes(1);
    expect(mockRevokeGrant).not.toHaveBeenCalled();
  });
  it('reattaches after the session aborts while opening the event stream', async () => {
    const onAttached = jest.fn();
    const onDetached = jest.fn();
    const controller = new AbortController();
    const openStream = jest.fn(() => {
      controller.abort();
      return Promise.resolve({ close: jest.fn(), onFrame: jest.fn() });
    });
    const connection = {
      client: {
        manifest: { has: (): boolean => true },
        signal: controller.signal,
        openStream,
      },
    };
    jest.useFakeTimers();
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
          onElectronDaemonConnectionsDisposed: jest.fn(() => jest.fn()),
          getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
            canonicalDataRoot: '/data',
            authorityId: 'desktop',
          }),
          getElectronDaemonConnections: jest.fn(() => ({
            get: jest.fn().mockResolvedValue(connection),
          })),
        }));
        jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: jest.fn(() => ({
            isLatched: (): boolean => false,
            setConsumerEnabled: jest.fn(),
          })),
        }));
        jest.doMock('../lib/paths', () => ({
          getDataDir: (): string => '/data',
          isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
        }));
        jest.doMock('../canopy-runtime/electron-daemon-connection', () => ({
          daemonUnreachableReason: (): null => null,
        }));
        const route = jest.requireActual<typeof DaemonProviderAuthRouteModule>(
          '../auth/daemon-provider-auth-route',
        );
        const stop = route.followProviderAuthEventsOnDaemon({
          onAttached,
          onDetached,
          onItem: jest.fn(),
        });
        try {
          await jest.advanceTimersByTimeAsync(0);
          expect(openStream).toHaveBeenCalledTimes(1);
          expect(onDetached).toHaveBeenCalledTimes(1);
          expect(onAttached).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(500);
          expect(onDetached).toHaveBeenCalledTimes(2);
        } finally {
          stop();
        }
      });
    } finally {
      jest.useRealTimers();
      jest.dontMock('../canopy-runtime/electron-daemon-access');
      jest.dontMock('../canopy-runtime/electron-daemon-health');
      jest.dontMock('../canopy-runtime/electron-daemon-connection');
      jest.dontMock('../lib/paths');
    }
  });

  // CAN-10353: a daemon that outlived its app offers the provider auth state
  // only to its launching desktop's proven peer, so the relaunched app adopts
  // the owner credential and reconnects with the adopted proof.
  describe('on a surviving daemon', () => {
    const snapshot = { epoch: 'e', revision: 1 };
    function providerAuthSession(offers: boolean): {
      client: {
        manifest: { has: () => boolean };
        identity: { runtimeId: string; daemonEpoch: string };
        signal: AbortSignal;
        query: jest.Mock;
      };
    } {
      return {
        client: {
          manifest: { has: (): boolean => offers },
          identity: { runtimeId: 'daemon', daemonEpoch: 'epoch' },
          signal: new AbortController().signal,
          query: jest.fn().mockResolvedValue(snapshot),
        },
      };
    }
    async function withRoute(
      get: jest.Mock,
      getDaemonOwnerSession: jest.Mock,
      run: (route: typeof DaemonProviderAuthRouteModule) => Promise<void>,
    ): Promise<void> {
      try {
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
            onElectronDaemonConnectionsDisposed: jest.fn(() => jest.fn()),
            getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
              canonicalDataRoot: '/data',
              authorityId: 'desktop',
            }),
            getElectronDaemonConnections: jest.fn(() => ({ get })),
          }));
          jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
            getElectronDaemonHealth: jest.fn(() => ({
              isLatched: (): boolean => false,
              setConsumerEnabled: jest.fn(),
            })),
          }));
          jest.doMock('../canopy-runtime/electron-daemon-owner', () => ({
            getDaemonOwnerSession,
          }));
          jest.doMock('../lib/paths', () => ({
            getDataDir: (): string => '/data',
            isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
          }));
          jest.doMock('../canopy-runtime/electron-daemon-connection', () => ({
            daemonUnreachableReason: (): null => null,
          }));
          await run(
            jest.requireActual<typeof DaemonProviderAuthRouteModule>(
              '../auth/daemon-provider-auth-route',
            ),
          );
        });
      } finally {
        jest.dontMock('../canopy-runtime/electron-daemon-access');
        jest.dontMock('../canopy-runtime/electron-daemon-health');
        jest.dontMock('../canopy-runtime/electron-daemon-owner');
        jest.dontMock('../canopy-runtime/electron-daemon-connection');
        jest.dontMock('../lib/paths');
      }
    }
    const replacing = (get: jest.Mock): unknown[] =>
      get.mock.calls.map(
        ([, , options]: [unknown, unknown, { replacing?: unknown[] }?]) =>
          options?.replacing,
      );

    it('reconnects with the adopted proof when the pool hands back a session opened before the adoption', async () => {
      const unoffered = providerAuthSession(false);
      // A concurrent call's session, whose handshake predates the adoption.
      const preAdoption = providerAuthSession(false);
      const adopted = providerAuthSession(true);
      const get = jest
        .fn()
        .mockResolvedValueOnce(unoffered)
        .mockResolvedValueOnce(preAdoption)
        .mockResolvedValueOnce(adopted);
      const getDaemonOwnerSession = jest.fn().mockResolvedValue({});
      await withRoute(get, getDaemonOwnerSession, async (route) => {
        await expect(route.readProviderAuthStateOnDaemon()).resolves.toBe(
          snapshot,
        );
        expect(getDaemonOwnerSession).toHaveBeenCalledTimes(1);
        expect(replacing(get)).toEqual([undefined, [unoffered], [preAdoption]]);
        expect(adopted.client.query).toHaveBeenCalledWith(
          'core.providerAuth.state.get',
          {},
        );
      });
    });

    it('remembers a daemon that withholds provider auth from the adopted proof', async () => {
      const get = jest.fn(() => Promise.resolve(providerAuthSession(false)));
      const getDaemonOwnerSession = jest.fn().mockResolvedValue({});
      await withRoute(get, getDaemonOwnerSession, async (route) => {
        await expect(route.readProviderAuthStateOnDaemon()).rejects.toThrow(
          route.ProviderAuthOwnerUnavailableError,
        );
        expect(get).toHaveBeenCalledTimes(3);
        await expect(route.readProviderAuthStateOnDaemon()).rejects.toThrow(
          route.ProviderAuthOwnerUnavailableError,
        );
        // Neither another adoption nor another replacement for that daemon.
        expect(getDaemonOwnerSession).toHaveBeenCalledTimes(1);
        expect(get).toHaveBeenCalledTimes(4);
      });
    });

    it('routes settings:claude-auth-status through core.providerAuth.claude.status, syncs mirror sink, and fails closed when unavailable', async () => {
      const daemonStatus = {
        authenticated: true,
        accountLabel: 'claude@example.com',
        detail: 'claude.ai (pro)',
        error: null,
        accountEmail: 'claude@example.com',
        planType: 'pro',
        accountKind: 'subscription' as const,
      };
      const daemonResult = {
        status: daemonStatus,
        snapshot,
        transition: null,
      };
      const instruction = jest.fn().mockResolvedValue(daemonResult);
      const offered = {
        client: {
          manifest: { has: (): boolean => true },
          identity: { runtimeId: 'daemon', daemonEpoch: 'epoch' },
          signal: new AbortController().signal,
          query: jest.fn().mockResolvedValue(snapshot),
          instruction,
        },
      };
      const get = jest.fn().mockResolvedValue(offered);
      const getDaemonOwnerSession = jest.fn().mockResolvedValue({});
      await withRoute(get, getDaemonOwnerSession, async (route) => {
        const sink = jest.fn();
        await expect(
          route.readClaudeAuthStatusOnDaemon({ forceRefresh: true }, sink),
        ).resolves.toEqual(daemonStatus);
        expect(instruction).toHaveBeenCalledWith(
          'core.providerAuth.claude.status',
          { forceRefresh: true },
        );
        expect(sink).toHaveBeenCalledWith(snapshot, undefined);
      });

      const unoffered = jest.fn(() =>
        Promise.resolve(providerAuthSession(false)),
      );
      await withRoute(unoffered, getDaemonOwnerSession, async (route) => {
        await expect(
          route.readClaudeAuthStatusOnDaemon({ forceRefresh: true }, jest.fn()),
        ).resolves.toEqual({
          authenticated: false,
          accountLabel: null,
          detail: null,
          error: 'Could not verify Claude authentication.',
          probeFailed: true,
        });
      });
    });

    it('routes settings:codex-auth-status through core.providerAuth.codex.status, syncs mirror sink, and fails closed when unavailable', async () => {
      const daemonStatus = {
        authenticated: true,
        accountLabel: 'codex@example.com',
        detail: 'pro',
        error: null,
        accountEmail: 'codex@example.com',
        planType: 'pro',
        accountKind: 'subscription' as const,
      };
      const daemonResult = {
        status: daemonStatus,
        snapshot,
        transition: null,
      };
      const instruction = jest.fn().mockResolvedValue(daemonResult);
      const offered = {
        client: {
          manifest: { has: (): boolean => true },
          identity: { runtimeId: 'daemon', daemonEpoch: 'epoch' },
          signal: new AbortController().signal,
          query: jest.fn().mockResolvedValue(snapshot),
          instruction,
        },
      };
      const get = jest.fn().mockResolvedValue(offered);
      const getDaemonOwnerSession = jest.fn().mockResolvedValue({});
      await withRoute(get, getDaemonOwnerSession, async (route) => {
        const sink = jest.fn();
        await expect(
          route.readCodexAuthStatusOnDaemon({ forceRefresh: true }, sink),
        ).resolves.toEqual(daemonStatus);
        expect(instruction).toHaveBeenCalledWith(
          'core.providerAuth.codex.status',
          { forceRefresh: true },
        );
        expect(sink).toHaveBeenCalledWith(snapshot, undefined);
        // A typed refusal is not an outage: it propagates, as for Claude.
        const refusal = new Error('permission_denied');
        instruction.mockRejectedValueOnce(refusal);
        await expect(route.readCodexAuthStatusOnDaemon({}, sink)).rejects.toBe(
          refusal,
        );
        expect(instruction).toHaveBeenLastCalledWith(
          'core.providerAuth.codex.status',
          {},
        );
        expect(sink).toHaveBeenCalledTimes(1);
      });

      const unoffered = jest.fn(() =>
        Promise.resolve(providerAuthSession(false)),
      );
      await withRoute(unoffered, getDaemonOwnerSession, async (route) => {
        await expect(
          route.readCodexAuthStatusOnDaemon({ forceRefresh: true }, jest.fn()),
        ).resolves.toEqual({
          authenticated: false,
          accountLabel: null,
          detail: null,
          error: 'Could not verify Codex authentication.',
          probeFailed: true,
        });
      });
    });
  });
});

// CAN-9909 A3: with the provider auth owner unavailable (or a failed probe) a
// Claude check answers authenticated: false with probeFailed. That answer is
// unknown, never a sign-out: Claude Usage keeps the signed-in summary it has
// (unknown when it has none) and terminal launch starts, leaving sign-in to
// Claude Code. Only a confirmed sign-out reads signed out or asks to sign in.
describe('CAN-9909 A3 an inconclusive Claude auth answer is never a sign-out', () => {
  const inconclusive: AgentProviderAuthStatus = {
    authenticated: false,
    accountLabel: null,
    detail: null,
    error: 'Could not verify Claude authentication.',
    probeFailed: true,
  };
  const confirmedSignOut: AgentProviderAuthStatus = {
    authenticated: false,
    accountLabel: null,
    detail: null,
    error: 'Not signed in.',
  };

  describe('terminal launch', () => {
    const { claudeTerminalAuthRefusal } = jest.requireActual<
      typeof ClaudeTerminalAuthModule
    >('../integration/claude-terminal-auth');

    it('launches for a signed-in account or an inconclusive answer', () => {
      expect(
        claudeTerminalAuthRefusal({
          ...confirmedSignOut,
          authenticated: true,
          accountLabel: 'a@example.com',
          error: null,
        }),
      ).toBeNull();
      expect(claudeTerminalAuthRefusal(inconclusive)).toBeNull();
    });

    it('asks for a sign-in only after a confirmed sign-out, and still refuses a missing CLI', () => {
      expect(claudeTerminalAuthRefusal(confirmedSignOut)).toMatchObject({
        code: 'claude_not_authenticated',
        message:
          'Claude is not authenticated. Log in from Settings before using terminal mode.',
      });
      expect(
        claudeTerminalAuthRefusal({
          ...inconclusive,
          error: 'Claude CLI is not installed.',
        }),
      ).toMatchObject({
        code: 'claude_not_authenticated',
        message: 'Claude CLI is not installed.',
      });
    });
  });

  // Run 9: Claude Worker launch and retry share one gate.
  describe('Claude Worker launch and retry', () => {
    const { claudeWorkerAuthRefusal } = jest.requireActual<
      typeof ClaudeTerminalAuthModule
    >('../integration/claude-terminal-auth');

    it('launches for a signed-in account or an inconclusive answer', () => {
      expect(
        claudeWorkerAuthRefusal({
          ...confirmedSignOut,
          authenticated: true,
          accountLabel: 'a@example.com',
          error: null,
        }),
      ).toBeNull();
      expect(claudeWorkerAuthRefusal(inconclusive)).toBeNull();
    });

    it('asks for a sign-in only after a confirmed sign-out, and still refuses a missing CLI', () => {
      expect(claudeWorkerAuthRefusal(confirmedSignOut)).toBe(
        'Claude is not authenticated. Log in from Settings before using Claude Workers.',
      );
      expect(
        claudeWorkerAuthRefusal({
          ...inconclusive,
          error: 'Claude CLI is not installed.',
        }),
      ).toBe('Claude CLI is not installed.');
    });
  });

  describe('Claude Usage', () => {
    const { ObservabilityService } = jest.requireActual<
      typeof ObservabilityServiceModule
    >('../observability/service');
    interface UsageInternals {
      usageProviders: { claude: Record<string, unknown> };
      refreshClaudeUsage(freshnessMs?: number): Promise<void>;
      nativeUsageResumeAuthDisagrees(provider: 'claude'): boolean;
    }
    /** Any host member not given is a no-op that answers another no-op. */
    const usageService = (answer: AgentProviderAuthStatus): UsageInternals => {
      const noop = (): unknown =>
        new Proxy(() => undefined, {
          get: (_target, key) => (key === 'then' ? undefined : noop()),
          apply: () => noop(),
        });
      const given = new Map<string | symbol, unknown>([
        [
          'claude',
          {
            checkAuthStatus: (): Promise<AgentProviderAuthStatus> =>
              Promise.resolve(answer),
            readOauthCredentials: (): Promise<{ status: string }> =>
              Promise.resolve({ status: 'missing' }),
          },
        ],
      ]);
      const host = new Proxy(
        {},
        {
          get: (_target, key): unknown => {
            if (given.has(key)) return given.get(key);
            return key === 'then' ? undefined : noop();
          },
        },
      ) as ConstructorParameters<typeof ObservabilityService>[0];
      return new ObservabilityService(host) as unknown as UsageInternals;
    };

    it('keeps the signed-in summary', async () => {
      const service = usageService(inconclusive);
      const signedIn = {
        provider: 'claude',
        authState: 'authenticated',
        accountEmail: 'a@example.com',
        accountLabel: 'a@example.com',
        hasRemainingLimits: true,
      };
      service.usageProviders.claude = signedIn;
      await service.refreshClaudeUsage(0);
      expect(service.usageProviders.claude).toBe(signedIn);
    });

    // Run 9: the kept summary is unverified, so automated resume waits.
    it('holds automated resume on the kept summary until a conclusive answer', async () => {
      const service = usageService(inconclusive);
      service.usageProviders.claude = {
        provider: 'claude',
        authState: 'authenticated',
        accountEmail: 'a@example.com',
        accountLabel: 'a@example.com',
        hasRemainingLimits: true,
      };
      expect(service.nativeUsageResumeAuthDisagrees('claude')).toBe(false);
      await service.refreshClaudeUsage(0);
      expect(service.nativeUsageResumeAuthDisagrees('claude')).toBe(true);
      const cold = usageService(inconclusive);
      await cold.refreshClaudeUsage(0);
      expect(cold.nativeUsageResumeAuthDisagrees('claude')).toBe(true);
      const signedOut = usageService(confirmedSignOut);
      await signedOut.refreshClaudeUsage(0);
      expect(signedOut.nativeUsageResumeAuthDisagrees('claude')).toBe(false);
    });

    it('reads unknown with no summary yet, and signed out only when confirmed', async () => {
      const cold = usageService(inconclusive);
      await cold.refreshClaudeUsage(0);
      expect(cold.usageProviders.claude).toMatchObject({
        authState: 'unknown',
      });
      const signedOut = usageService(confirmedSignOut);
      await signedOut.refreshClaudeUsage(0);
      expect(signedOut.usageProviders.claude).toMatchObject({
        authState: 'unauthenticated',
      });
    });
  });
});

// Runs `run` in an isolated registry where Claude worker mode is decided by
// the flag and by the worker runtime row (admitting worker runs, or not: since
// CAN-9909 W-a1' a row that names core-daemon admits them), with chats in
// process: the decision is pinned here, not read from the compiled table.
async function withWorkerDecision(
  decision: { flag: boolean; rowAdmits: boolean },
  run: () => Promise<void>,
): Promise<void> {
  const mocked = [
    '../feature-flags',
    '@canopy/desktop-shared/node/agent-host-route/selector',
    '@canopy/core-runtime/node/agent/hosting',
  ];
  try {
    await jest.isolateModulesAsync(async () => {
      const { CLIENT_FEATURE_FLAGS } =
        await import('@canopy/protocol/feature-flags');
      jest.doMock('../feature-flags', () => ({
        ...jest.requireActual<Record<string, unknown>>('../feature-flags'),
        getFeatureFlagService: (): {
          isEnabled: (key: string) => boolean;
        } => ({
          isEnabled: (key: string): boolean =>
            decision.flag &&
            key === CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key,
        }),
      }));
      jest.doMock(
        '@canopy/desktop-shared/node/agent-host-route/selector',
        () => ({
          ...jest.requireActual<Record<string, unknown>>(
            '@canopy/desktop-shared/node/agent-host-route/selector',
          ),
          selectAgentHostRoute: (): 'in_process' => 'in_process',
        }),
      );
      jest.doMock('@canopy/core-runtime/node/agent/hosting', () => ({
        ...jest.requireActual<Record<string, unknown>>(
          '@canopy/core-runtime/node/agent/hosting',
        ),
        evaluateClaudeWorkerRuntimeWrite: (): {
          allowed: boolean;
          reason?: 'unlisted_writer';
        } =>
          decision.rowAdmits
            ? { allowed: true }
            : { allowed: false, reason: 'unlisted_writer' },
      }));
      await run();
    });
  } finally {
    for (const name of mocked) jest.dontMock(name);
  }
}

// CAN-9909 board #259: the worktree summary picks the terminal-worker helper
// from the effective worker mode, not the saved one. With Claude workers off by
// the flag a saved 'terminal' takes the summary's own SDK query, which loads no
// settings MCP server; with workers on, the structured helper is told to stay
// strict if it falls back. A worker the build displaced (the worker row or the
// daemon chat route) sends the summary through the structured helper, whose
// displaced Claude launch gate applies the worker's configuration.
describe('CAN-9909 #259 worktree summary follows the effective worker mode', () => {
  const generated = { title: 'T', description: 'D', highlights: ['h'] };

  async function summarize(
    flag: boolean,
    rowAdmits = true,
  ): Promise<{
    runStructuredHelper: jest.Mock;
    summary: unknown;
  }> {
    const runStructuredHelper = jest.fn(() =>
      Promise.resolve({ value: generated, usage: {} }),
    );
    // Queued only for the SDK case, so nothing is left for a later test.
    if (!flag)
      mockQuery.mockImplementationOnce(() => [
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          structured_output: generated,
        },
      ]);
    // An isolated registry reuses the suite-wide mock instances, so the saved
    // preference and the work owner are stubbed on them rather than re-mocked
    // (mod admission already resolves to no launch there).
    const store = jest.requireMock<typeof PreferencesStoreModule>(
      '../lib/preferences-store',
    );
    const noWorkOwner = jest
      .spyOn(
        jest.requireMock<typeof WorkOwnerModule>('../agents/work-owner'),
        'resolveInvocationWorkOwner',
      )
      .mockResolvedValue(undefined);
    const savedTerminal = jest
      .spyOn(store, 'readPreferencesFile')
      .mockResolvedValue({
        ...store.DEFAULT_PREFERENCES,
        canopyBackgroundProcessesMode: 'terminal',
      });
    let summary: unknown;
    try {
      await withWorkerDecision({ flag, rowAdmits }, async () => {
        jest.doMock('../helper-runs/helper-runs', () => ({
          runHelperThroughWorker: (request: {
            launch: () => Promise<unknown>;
          }): Promise<unknown> =>
            jest
              .requireActual<
                typeof HelperWorkerContextModule
              >('@canopy/desktop-shared/node/lib/helper-worker-context')
              .runInHelperWorker(
                { helperRunId: 'summary-1', kind: 'worktree_summary' },
                request.launch,
              ),
        }));
        jest.doMock('../ollama/helper-invocation', () => ({
          resolveHelperInvocation: jest.fn(() =>
            Promise.resolve({
              providerType: 'claude',
              harness: 'claude',
              sdkModel: 'claude-sonnet-4-6',
              aiCreditsRouted: false,
              waitForQuotaRecovery: false,
            }),
          ),
        }));
        jest.doMock('../integration/structured-helper-dispatch', () => ({
          runStructuredHelper,
          structuredHelperReadOnlyPermission: (): object => ({}),
          codexStructuredHelperRunner: {},
        }));
        const { generateWorktreeSummary } =
          await import('../lib/worktree-summary-generator');
        const result = await generateWorktreeSummary({
          cwd: '/repo',
          model: 'claude-sonnet-4-6',
          thinkingLevel: 'off',
          isFullRefresh: true,
          previousSummary: null,
          chatExcerpts: 'chat',
          gitDiff: '',
          currentTurnCount: 1,
          isMultiRepo: false,
        });
        summary = result.summary;
      });
    } finally {
      savedTerminal.mockRestore();
      noWorkOwner.mockRestore();
      for (const name of [
        '../helper-runs/helper-runs',
        '../ollama/helper-invocation',
        '../integration/structured-helper-dispatch',
      ])
        jest.dontMock(name);
    }
    return { runStructuredHelper, summary };
  }

  it('takes the strict SDK query when workers are off but terminal is saved', async () => {
    const calls = mockQuery.mock.calls.length;
    const { runStructuredHelper, summary } = await summarize(false);
    expect(runStructuredHelper).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls).toHaveLength(calls + 1);
    expect(mockQuery.mock.calls[calls]?.[0].options).toMatchObject({
      strictMcpConfig: true,
    });
    expect(summary).toMatchObject({ title: 'T', description: 'D' });
  });

  it('keeps strictMcpConfig on the structured helper when workers are on', async () => {
    const calls = mockQuery.mock.calls.length;
    const { runStructuredHelper, summary } = await summarize(true);
    expect(runStructuredHelper).toHaveBeenCalledTimes(1);
    expect(runStructuredHelper).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'worktree_summary',
        strictMcpConfig: true,
      }),
    );
    expect(mockQuery.mock.calls).toHaveLength(calls);
    expect(summary).toMatchObject({ title: 'T', description: 'D' });
  });

  it('routes through the structured helper, never its own SDK query, when the worker row names the daemon', async () => {
    const calls = mockQuery.mock.calls.length;
    const { runStructuredHelper, summary } = await summarize(true, false);
    // The structured helper owns the displaced decision and its gate.
    expect(runStructuredHelper).toHaveBeenCalledTimes(1);
    expect(runStructuredHelper).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'worktree_summary' }),
    );
    expect(mockQuery.mock.calls).toHaveLength(calls);
    expect(summary).toMatchObject({ title: 'T', description: 'D' });
  });
});

// CAN-9909 U1-min: a saved terminal mode the worker row turns off falls back
// to the SDK. Helpers and pipeline agent steps that would have run in a strict
// terminal worker keep that strict MCP boundary there, even when the caller
// passes no strictMcpConfig of its own.
describe('CAN-9909 U1-min forced-off worker fallbacks keep strict MCP', () => {
  const store = (): typeof PreferencesStoreModule =>
    jest.requireMock<typeof PreferencesStoreModule>('../lib/preferences-store');
  const saved = (
    mode: 'terminal' | 'canopy',
  ): ReturnType<typeof PreferencesStoreModule.readPreferencesFile> =>
    Promise.resolve({
      ...store().DEFAULT_PREFERENCES,
      canopyBackgroundProcessesMode: mode,
      pipelinesMode: mode,
    });

  type QueryOptions = ClaudeStructuredHelperQueryOptions<unknown>;
  async function helperOptions(
    mode: 'terminal' | 'canopy',
    rowAdmits: boolean,
    claudePlugins: { type: 'local'; path: string }[] = [],
  ): Promise<QueryOptions | undefined> {
    const prefs = jest
      .spyOn(store(), 'readPreferencesFile')
      .mockImplementation(() => saved(mode));
    const query = jest
      .fn<
        Promise<{ value: null; usage: Record<string, number> }>,
        [QueryOptions]
      >()
      .mockResolvedValue({ value: null, usage: {} });
    try {
      await withWorkerDecision({ flag: true, rowAdmits }, async () => {
        jest.doMock('../terminal/worker-terminal', () => ({
          desktopTerminalEnvironmentFor: (): Record<string, string> => ({
            HOME: '/ws/home',
          }),
        }));
        jest.doMock(
          '@canopy/desktop-shared/lib/structured-helper-query',
          () => ({
            ...jest.requireActual<Record<string, unknown>>(
              '@canopy/desktop-shared/lib/structured-helper-query',
            ),
            runClaudeStructuredHelperQuery: query,
          }),
        );
        const { runInHelperWorker } = jest.requireActual<
          typeof HelperWorkerContextModule
        >('@canopy/desktop-shared/node/lib/helper-worker-context');
        const { runStructuredHelper } =
          await import('../integration/structured-helper-dispatch');
        await runInHelperWorker(
          { helperRunId: 'plan-1', kind: 'pr_split_planning' },
          () =>
            runStructuredHelper({
              kind: 'pr_split_planning',
              label: 'Split PR Planning',
              repoPath: '/repo',
              model: 'claude-sonnet-4-6',
              executionHarness: 'claude',
              systemPrompt: 'plan',
              userMessage: 'plan',
              schema: {},
              settingSources: [],
              provider: 'claude',
              maxTurns: 1,
              localMemoryEnabled: false,
              isResult: (value: unknown): value is unknown => value !== null,
              pluginRuntime: {
                ...emptyHelperAgentPluginRuntime(),
                claudePlugins,
              },
            }),
        );
      });
    } finally {
      prefs.mockRestore();
      jest.dontMock('@canopy/desktop-shared/lib/structured-helper-query');
      jest.dontMock('../terminal/worker-terminal');
    }
    return query.mock.calls[0]?.[0];
  }

  it('sends a helper whose saved terminal mode the row turned off through the displaced launch gate', async () => {
    const options = await helperOptions('terminal', false);
    const admit = options?.admitDisplacedLaunch;
    if (typeof admit !== 'function') throw new Error('missing helper gate');
    const launch = await admit(undefined);
    try {
      expect(launch.env).toMatchObject({ HOME: '/ws/home' });
      expect(launch).toHaveProperty('preToolUse');
    } finally {
      launch.dispose();
    }
    // The worker's own read-only permission, never the SDK's full tool set.
    expect(options?.tools).toEqual(expect.arrayContaining(['Read', 'Grep']));
    // A saved SDK mode is unchanged: the helper never had a worker boundary.
    expect(
      (await helperOptions('canopy', false))?.admitDisplacedLaunch,
    ).toBeUndefined();
    // A helper with local Claude plugins never ran in the worker either.
    expect(
      (await helperOptions('terminal', false, [{ type: 'local', path: '/p' }]))
        ?.admitDisplacedLaunch,
    ).toBeUndefined();
  });

  it('decides the pipeline strict MCP option from the saved and effective mode, never env', async () => {
    const turnedOff = async (
      mode: 'terminal' | 'canopy',
      rowAdmits: boolean,
      flag = true,
    ): Promise<boolean> => {
      let value = false;
      await withWorkerDecision({ flag, rowAdmits }, async () => {
        const { isClaudePipelineWorkerTurnedOff } =
          await import('../lib/claude-tui-workers');
        value = isClaudePipelineWorkerTurnedOff(await saved(mode));
      });
      return value;
    };
    // The executor gets it as its host-only claudeWorkerStrictMcp option.
    expect(await turnedOff('terminal', false)).toBe(true);
    expect(await turnedOff('terminal', true)).toBe(false);
    expect(await turnedOff('terminal', true, false)).toBe(false);
    expect(await turnedOff('terminal', false, false)).toBe(true);
    expect(await turnedOff('canopy', false)).toBe(false);
  });

  it('keeps strictMcpConfig on an agent step the step runner flagged, plugins or not', async () => {
    const { brandEnvCandidates } =
      await import('@canopy/execution-engine/brand/env');
    const names = brandEnvCandidates('PIPELINE_CLAUDE_STRICT_MCP');
    const { buildQueryOptions } =
      await import('@canopy/execution-engine/builtin-actions/agent-prompt/logic');
    const step = {
      cwd: '/repo',
      maxTurns: 4,
      permissionPreset: 'dangerous_all' as const,
    };
    const previous = names.map((name) => process.env[name]);
    const setAll = (value: string | undefined): void => {
      for (const name of names) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    try {
      setAll('1');
      const { claudeManagedSettingsGuard } =
        await import('@canopy/desktop-shared/node/claude/claude-managed-settings');
      expect(buildQueryOptions(step)).toMatchObject({
        strictMcpConfig: true,
        disallowedTools: ['ScheduleWakeup'],
        // The terminal launcher's guard, so a Mod can't outrank Claude's.
        managedSettings: claudeManagedSettingsGuard(),
      });
      // Only full access ran without the host's tool approvals in the worker.
      for (const permissionPreset of ['none', 'read_only', 'plan'] as const)
        expect(() => buildQueryOptions({ ...step, permissionPreset })).toThrow(
          "This step needs the app's tool approvals",
        );
      // The step runner decided the plugin exemption; the action never
      // re-reads it from a plugin list its inputs carry.
      expect(
        buildQueryOptions({
          ...step,
          plugins: [{ type: 'local', path: '/p' }],
        }),
      ).toMatchObject({ strictMcpConfig: true });
      setAll('0');
      expect(buildQueryOptions(step).strictMcpConfig).toBeUndefined();
      expect(buildQueryOptions(step).managedSettings).toBeUndefined();
      expect(
        buildQueryOptions({ ...step, permissionPreset: 'read_only' })
          .managedSettings,
      ).toBeUndefined();
      setAll(undefined);
      expect(buildQueryOptions(step).strictMcpConfig).toBeUndefined();
    } finally {
      names.forEach((name, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
  });
});

// CAN-9909 Audit #435: every Claude launch a turned-off terminal worker would
// have run passes one host-side gate, which gives it the worker's launch
// configuration or refuses it with a typed error.
describe('CAN-9909 displaced Claude launch gate', () => {
  type CapturedOptions = Parameters<MockQuery>[0]['options'];
  type DispatchModule = typeof StructuredHelperDispatchModule;
  const store = (): typeof PreferencesStoreModule =>
    jest.requireMock<typeof PreferencesStoreModule>('../lib/preferences-store');
  const approvals = (): { createApprovalSession: jest.Mock } =>
    jest.requireMock<{ createApprovalSession: jest.Mock }>(
      '../approvals/approval-service',
    );
  const terminalEnvFor = jest.fn(
    (projectId: string, worktreeId: string): Record<string, string> => ({
      CLAUDE_CONFIG_DIR: `/ws/${projectId}/${worktreeId}/claude`,
      HOME: '/ws/home',
      ANTHROPIC_BASE_URL: 'https://terminal.example',
    }),
  );
  const helperRequest = {
    label: 'Gate',
    repoPath: '/repo',
    model: 'claude-sonnet-4-6',
    executionHarness: 'claude' as const,
    systemPrompt: 'system',
    userMessage: 'user',
    schema: {},
    settingSources: [],
    maxTurns: 1,
    localMemoryEnabled: false,
    isResult: (value: unknown): value is unknown => value !== null,
    projectId: 'p1',
    worktreeId: 'w1',
    // The host's own AI Credits route, as the worker received it.
    claudeEnvOverride: { ANTHROPIC_AUTH_TOKEN: 'host-route-token' },
  };
  const runHelper =
    (kind: string) =>
    (dispatch: DispatchModule): Promise<unknown> =>
      dispatch.runStructuredHelper({
        ...helperRequest,
        kind,
        provider: 'claude',
      });

  async function displaced(
    run: (dispatch: DispatchModule) => Promise<unknown>,
  ): Promise<{
    options: CapturedOptions;
    settled: PromiseSettledResult<unknown>;
    queried: boolean;
  }> {
    const prefs = jest.spyOn(store(), 'readPreferencesFile').mockResolvedValue({
      ...store().DEFAULT_PREFERENCES,
      canopyBackgroundProcessesMode: 'terminal',
      pipelinesMode: 'terminal',
    });
    let options: CapturedOptions;
    let queried = false;
    const previousQuery = mockQuery.getMockImplementation();
    mockQuery.mockImplementation((request) => {
      queried = true;
      options = request.options;
      return [
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          structured_output: { ok: true },
        },
      ];
    });
    // The app's own process routes and configures Claude differently.
    const previousEnv = {
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    };
    process.env.CLAUDE_CONFIG_DIR = '/base/claude';
    process.env.ANTHROPIC_BASE_URL = 'https://base.example';
    let settled: PromiseSettledResult<unknown> = {
      status: 'rejected',
      reason: new Error('not run'),
    };
    try {
      // The worker row names the daemon: the saved terminal mode is displaced.
      await withWorkerDecision({ flag: true, rowAdmits: false }, async () => {
        jest.doMock('../terminal/worker-terminal', () => ({
          desktopTerminalEnvironmentFor: terminalEnvFor,
        }));
        const { runInHelperWorker } = jest.requireActual<
          typeof HelperWorkerContextModule
        >('@canopy/desktop-shared/node/lib/helper-worker-context');
        const dispatch =
          await import('../integration/structured-helper-dispatch');
        [settled] = await Promise.allSettled([
          runInHelperWorker(
            { helperRunId: 'gate-1', kind: 'pr_split_planning' },
            () => run(dispatch),
          ),
        ]);
      });
    } finally {
      prefs.mockRestore();
      mockQuery.mockImplementation(
        previousQuery ?? ((): undefined => undefined),
      );
      for (const [name, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      jest.dontMock('../terminal/worker-terminal');
    }
    return { options, settled, queried };
  }

  function preToolUseInput(
    toolName: string,
    toolInput: Record<string, unknown>,
  ): PreToolUseHookInput {
    return {
      session_id: 'sdk-1',
      transcript_path: '/t.jsonl',
      cwd: '/repo',
      hook_event_name: 'PreToolUse',
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: 'tool-1',
    };
  }

  afterEach(() => {
    terminalEnvFor.mockClear();
    mockApprovalCheck.mockReset();
  });

  // The daemon-runner eligibility check (CAN-9909 B4 Batch 2) reads the same
  // workspace terminal env before the launch does, so a test's terminal holds
  // for the whole run rather than one read, then the default comes back.
  async function withTerminalEnvironment<T>(
    env: Record<string, string>,
    run: () => Promise<T>,
  ): Promise<T> {
    const defaultTerminalEnv = terminalEnvFor.getMockImplementation();
    if (defaultTerminalEnv === undefined) {
      throw new Error('terminalEnvFor has no default implementation');
    }
    terminalEnvFor.mockImplementation(() => env);
    try {
      return await run();
    } finally {
      terminalEnvFor.mockImplementation(defaultTerminalEnv);
    }
  }

  it('takes Bedrock and Vertex inputs from the terminal alone', async () => {
    const { options } = await withTerminalEnvironment(
      {
        AWS_REGION: 'terminal-region',
        AWS_PROFILE: 'terminal-profile',
        GOOGLE_APPLICATION_CREDENTIALS: '/terminal/google',
        LD_EXAMPLE: 'blocked',
      },
      () => displaced(runHelper('pr_generation')),
    );
    expect([
      options?.env?.AWS_REGION,
      options?.env?.AWS_PROFILE,
      options?.env?.GOOGLE_APPLICATION_CREDENTIALS,
    ]).toEqual(['terminal-region', 'terminal-profile', '/terminal/google']);
    expect(options?.env?.LD_EXAMPLE).toBeUndefined();
    expect(options?.env?.HOME).toBeUndefined();
    expect(options?.env?.USERPROFILE).toBeUndefined();
  });

  it('resolves mixed-case Windows terminal profile keys for admission and launch', async () => {
    const platform = '@canopy/core-platform/host-platform';
    jest.doMock(platform, () => ({
      ...jest.requireActual<Record<string, unknown>>(platform),
      hostOperatingSystem: (): 'win32' => 'win32',
    }));
    try {
      const { options } = await withTerminalEnvironment(
        {
          Claude_Config_Dir: 'C:/profile',
          Home: 'C:/home',
          UserProfile: 'C:/user',
        },
        () => displaced(runHelper('pr_generation')),
      );
      expect(mockGateModAdmission.mock.calls.at(-1)?.[0]).toMatchObject({
        home: 'C:/home',
      });
      expect([
        options?.env?.CLAUDE_CONFIG_DIR,
        options?.env?.HOME,
        options?.env?.USERPROFILE,
      ]).toEqual(['C:/profile', 'C:/home', 'C:/user']);
    } finally {
      jest.dontMock(platform);
    }
  });

  it('checks a displaced helper retry against the actual resume session', async () => {
    mockQuery.mockImplementationOnce(() => [
      { type: 'system', subtype: 'init', session_id: 'retry-session' },
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error: 'overloaded_error',
        errors: ['API Error: 529 Overloaded'],
      },
    ]);
    const backoff = '@canopy/execution-engine/agent-failures/backoff';
    jest.doMock(backoff, () => ({
      ...jest.requireActual<Record<string, unknown>>(backoff),
      CHAT_TRANSIENT_RETRY_DELAYS_MS: [1],
    }));
    try {
      const { options, settled } = await displaced(runHelper('pr_generation'));
      if (settled.status === 'rejected') throw settled.reason;
      expect(options?.resume).toBe('retry-session');
      expect(
        mockGateModAdmission.mock.calls.map(([request]) => request.sessionId),
      ).toEqual([undefined, 'retry-session']);
    } finally {
      jest.dontMock(backoff);
    }
  });

  it('(1) launches with the workspace terminal CLAUDE_CONFIG_DIR, never the base process env', async () => {
    const { options, settled } = await displaced(
      runHelper('pr_split_planning'),
    );
    expect(settled.status).toBe('fulfilled');
    expect(terminalEnvFor).toHaveBeenCalledWith('p1', 'w1');
    expect(options?.env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/ws/p1/w1/claude',
      HOME: '/ws/home',
    });
  });

  it('(2) routes Claude only as the worker did: terminal routing under the host override', async () => {
    const { options } = await displaced(runHelper('pr_split_planning'));
    expect(options?.env?.ANTHROPIC_BASE_URL).toBe('https://terminal.example');
    expect(options?.env?.ANTHROPIC_AUTH_TOKEN).toBe('host-route-token');
    expect(Object.values(options?.env ?? {})).not.toContain(
      'https://base.example',
    );
  });

  it('(3) checks every tool with the host approvals and managed settings, fail-closed', async () => {
    const { options } = await displaced(runHelper('pr_split_planning'));
    const { claudeManagedSettingsGuard } =
      await import('@canopy/desktop-shared/node/claude/claude-managed-settings');
    expect(options).toMatchObject({
      strictMcpConfig: true,
      managedSettings: claudeManagedSettingsGuard(),
    });
    expect(options?.disallowedTools).toContain('ScheduleWakeup');
    const matcher = options?.hooks?.PreToolUse?.[0];
    // A hook failure blocks the call instead of letting it through.
    expect(matcher?.onFailure).toBe('block');
    const hook = matcher?.hooks[0];
    if (!hook) throw new Error('no host tool hook');
    const signal = new AbortController().signal;
    // A saved deny rule the worker enforced still denies a Read.
    mockApprovalCheck.mockResolvedValueOnce({
      decision: 'deny',
      message: 'Denied by a saved rule.',
    });
    await expect(
      hook(preToolUseInput('Read', { file_path: '/repo/a.ts' }), 'tool-1', {
        signal,
      }),
    ).resolves.toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: 'Denied by a saved rule.',
      },
    });
    expect(mockApprovalCheck).toHaveBeenCalledTimes(1);
    // A check that fails denies by default.
    mockApprovalCheck.mockRejectedValueOnce(new Error('approval store down'));
    await expect(
      hook(preToolUseInput('Read', { file_path: '/repo/a.ts' }), 'tool-2', {
        signal,
      }),
    ).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    // No approval session: the launch is refused before Claude starts.
    approvals().createApprovalSession.mockImplementationOnce(() => {
      throw new Error('no approval service');
    });
    const refused = await displaced(runHelper('pr_split_planning'));
    expect(refused.queried).toBe(false);
    expect(refused.settled).toMatchObject({
      status: 'rejected',
      reason: {
        name: 'DisplacedClaudeLaunchRefusedError',
        reason: 'host_approval_unavailable',
        site: 'structured_helper',
      },
    });
  });

  it('gates the PR runner and worktree summary dispatch', async () => {
    for (const kind of ['pr_generation', 'worktree_summary'] as const) {
      approvals().createApprovalSession.mockImplementationOnce(() => {
        throw new Error('no approval service');
      });
      const refused = await displaced((dispatch) =>
        kind === 'pr_generation'
          ? // The PR generator's own runner.
            dispatch.createStructuredHelperRunner({
              kind,
              label: 'PR Content Generation',
              provider: 'claude',
              projectId: 'p1',
              worktreeId: 'w1',
              permission: dispatch.structuredHelperReadOnlyPermission(),
              settingSources: ['user', 'project', 'local'],
              executionHarness: 'claude',
            })(helperRequest)
          : runHelper(kind)(dispatch),
      );
      expect(refused.queried).toBe(false);
      expect(refused.settled).toMatchObject({
        status: 'rejected',
        reason: { reason: 'host_approval_unavailable', site: kind },
      });
      const admitted = await displaced((dispatch) =>
        dispatch.createStructuredHelperRunner({
          kind,
          label: 'Gate',
          provider: 'claude',
          projectId: 'p1',
          worktreeId: 'w1',
          executionHarness: 'claude',
        })(helperRequest),
      );
      expect(admitted.options?.hooks?.PreToolUse).toHaveLength(1);
      expect(admitted.options?.env?.CLAUDE_CONFIG_DIR).toBe('/ws/p1/w1/claude');
    }
  });

  it('gives a workflow step the worker env with its resume session, and refuses it without full access', async () => {
    jest.doMock('../terminal/worker-terminal', () => ({
      desktopTerminalEnvironmentFor: terminalEnvFor,
    }));
    // The terminal profile's values marked secret, which the step masks.
    const terminalSecrets = jest.fn(() => ['terminal-profile-secret-value']);
    jest.doMock('../lib/user-environment-runtime', () => ({
      resolveRuntimeEnvironmentSecretValues: terminalSecrets,
    }));
    const prefs = jest.spyOn(store(), 'readPreferencesFile').mockResolvedValue({
      ...store().DEFAULT_PREFERENCES,
      localMemoryEnabled: true,
      globalInstructions: {
        ...store().DEFAULT_PREFERENCES.globalInstructions,
        pipelines: { overall: 'Host rules.', scoped: [] },
      },
    });
    const readLaunchSecretEnv = (): Record<string, string> => ({});
    try {
      await jest.isolateModulesAsync(async () => {
        const { admitDisplacedClaudeLaunch } =
          await import('../integration/displaced-claude-launch-gate');
        const request = {
          site: 'agent_resume' as const,
          projectId: 'p1',
          worktreeId: 'w1',
          cwd: '/repo',
          // A step can't carry the host's hook, even if it asks to.
          inProcessToolGuard: true,
          trustedEnvOverride: { ANTHROPIC_BASE_URL: 'https://ollama.local' },
          sessionId: 'resumed-session',
        };
        await expect(
          admitDisplacedClaudeLaunch(
            { ...request, fullAccess: true },
            readLaunchSecretEnv,
          ),
        ).resolves.toEqual({
          claudeConfigDir: '/ws/p1/w1/claude',
          home: '/ws/home',
          env: {
            ANTHROPIC_BASE_URL: 'https://ollama.local',
            CLAUDE_CONFIG_DIR: '/ws/p1/w1/claude',
            HOME: '/ws/home',
          },
          // (5) Admission re-checks the Mods this session recorded.
          admissionSessionId: 'resumed-session',
          // The worker's host-owned Local Memory and Global Instructions,
          // read by the host, and its strict launch-time PAT read.
          hostPreferences: {
            localMemoryEnabled: true,
            pipelinesGlobalInstructions: JSON.stringify({
              overall: 'Host rules.',
              scoped: [],
            }),
          },
          // The secrets of the terminal profile the worker's env came from.
          terminalSecretValues: ['terminal-profile-secret-value'],
          readLaunchSecretEnv,
        });
        expect(terminalSecrets).toHaveBeenLastCalledWith({
          runtime: 'canopy',
          workspaceId: 'p1',
        });
        // A full-access step in a project gets the worker's agent action
        // route, independent of the Ledger; a step outside a project or
        // without full access does not.
        const withExecution = { ...request, executionId: 'exec-1' };
        const inProject = await admitDisplacedClaudeLaunch(
          { ...withExecution, fullAccess: true },
          readLaunchSecretEnv,
        );
        expect(typeof inProject.openAgentActionTools).toBe('function');
        const noProject = await admitDisplacedClaudeLaunch(
          {
            site: withExecution.site,
            worktreeId: withExecution.worktreeId,
            cwd: withExecution.cwd,
            inProcessToolGuard: withExecution.inProcessToolGuard,
            executionId: withExecution.executionId,
            fullAccess: true,
          },
          readLaunchSecretEnv,
        );
        expect(noProject).not.toHaveProperty('openAgentActionTools');
        await expect(
          admitDisplacedClaudeLaunch(
            { ...request, fullAccess: false },
            readLaunchSecretEnv,
          ),
        ).rejects.toMatchObject({
          name: 'DisplacedClaudeLaunchRefusedError',
          reason: 'host_approval_unavailable',
          site: 'agent_resume',
        });
        // Preferences the host can't read refuse the step rather than run
        // it with Claude's native memory on.
        prefs.mockRejectedValueOnce(new Error('preferences unavailable'));
        await expect(
          admitDisplacedClaudeLaunch(
            { ...request, fullAccess: true },
            readLaunchSecretEnv,
          ),
        ).rejects.toMatchObject({
          name: 'DisplacedClaudeLaunchRefusedError',
          reason: 'host_gate_unavailable',
          site: 'agent_resume',
        });
      });
    } finally {
      prefs.mockRestore();
      jest.dontMock('../terminal/worker-terminal');
      jest.dontMock('../lib/user-environment-runtime');
    }
  });

  it("carries the worker's conditional ToolSearch allowance to a displaced helper", async () => {
    const sessionRules = (): (string | undefined)[] => {
      const service = jest.requireMock<{
        createApprovalSession: jest.Mock<
          unknown,
          [{ sessionRules: { target: { toolName?: string } }[] }]
        >;
      }>('../approvals/approval-service');
      return (
        service.createApprovalSession.mock.lastCall?.[0].sessionRules ?? []
      ).map((rule) => rule.target.toolName);
    };
    const runWith =
      (
        allowedTools: string[],
      ): ((dispatch: DispatchModule) => Promise<unknown>) =>
      (dispatch) =>
        dispatch.createStructuredHelperRunner({
          kind: 'pr_split_planning',
          label: 'Gate',
          provider: 'claude',
          projectId: 'p1',
          worktreeId: 'w1',
          permission: { tools: ['Read'], allowedTools },
          executionHarness: 'claude',
        })(helperRequest);
    const allowed = await displaced(runWith(['Read', 'ToolSearch']));
    expect(allowed.settled.status).toBe('fulfilled');
    expect(sessionRules()).toEqual(['ToolSearch', 'StructuredOutput']);
    // Discovery only: an MCP call still goes through the host approvals.
    const hook = allowed.options?.hooks?.PreToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error('no host tool hook');
    mockApprovalCheck.mockResolvedValueOnce({ decision: 'deny' });
    await expect(
      hook(preToolUseInput('mcp__srv__write', { value: 1 }), 'tool-1', {
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    expect(mockApprovalCheck).toHaveBeenCalledTimes(1);
    await displaced(runWith(['Read']));
    expect(sessionRules()).toEqual(['StructuredOutput']);
  });

  it('runs a displaced text helper on the gate launch, and none when no worker was displaced', async () => {
    jest.doMock('../terminal/worker-terminal', () => ({
      desktopTerminalEnvironmentFor: terminalEnvFor,
    }));
    const prefs = jest.spyOn(store(), 'readPreferencesFile');
    try {
      const request = {
        cwd: '/repo',
        workspaceId: 'p1',
        trustedEnvOverride: { ANTHROPIC_AUTH_TOKEN: 'host-route-token' },
      };
      await withWorkerDecision({ flag: true, rowAdmits: false }, async () => {
        const { createDesktopSessionHelperExecutionPort } =
          await import('../helper-runs/session-helper-host');
        const port = createDesktopSessionHelperExecutionPort();
        prefs.mockResolvedValue({
          ...store().DEFAULT_PREFERENCES,
          canopyBackgroundProcessesMode: 'terminal',
        });
        const launch = await port.admitDisplacedClaudeTextLaunch(request);
        // The worker's workspace terminal and routing, never the agent env.
        expect(terminalEnvFor).toHaveBeenLastCalledWith('p1', 'workers');
        expect(launch?.env).toMatchObject({
          CLAUDE_CONFIG_DIR: '/ws/p1/workers/claude',
          ANTHROPIC_BASE_URL: 'https://terminal.example',
          ANTHROPIC_AUTH_TOKEN: 'host-route-token',
        });
        launch?.dispose();
        prefs.mockResolvedValue({
          ...store().DEFAULT_PREFERENCES,
          canopyBackgroundProcessesMode: 'canopy',
        });
        await expect(
          port.admitDisplacedClaudeTextLaunch(request),
        ).resolves.toBeUndefined();
      });
    } finally {
      prefs.mockRestore();
      jest.dontMock('../terminal/worker-terminal');
    }
  });

  it('runs a displaced archive summary text-only: no tools, MCP servers, settings sources or hooks, under the managed settings guard', async () => {
    const sessionPort = await import('@canopy/core-runtime/node/agent/session');
    const { runInHelperWorker } =
      await import('@canopy/desktop-shared/node/lib/helper-worker-context');
    const queries: { options?: Record<string, unknown> }[] = [];
    const disposeLaunch = jest.fn();
    let displacedLaunch = true;
    // Unlisted members answer with a no-op, so only what the archive
    // summary reaches matters here.
    const withNoOps = <T extends object>(members: T): T =>
      new Proxy(members, {
        get: (target, key) =>
          key in target
            ? Reflect.get(target, key)
            : key === 'then'
              ? undefined
              : () => undefined,
      });
    const helperExecution = withNoOps({
      runHelperThroughWorker: (request: {
        kind: 'chat_archive_summary';
        launch: () => Promise<unknown>;
      }) =>
        runInHelperWorker(
          { helperRunId: 'archive-1', kind: request.kind },
          request.launch,
        ),
      // The summary reads the stream with `for await`, which an array serves.
      claudeQuery: (input: {
        options?: Record<string, unknown>;
      }): unknown[] => {
        queries.push(input);
        return [
          {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Archived.' }] },
          },
          { type: 'result', subtype: 'success', is_error: false },
        ];
      },
      resolveHelperInvocation: () =>
        Promise.resolve({
          providerType: 'claude',
          aiCreditsRouted: false,
          dispose: () => undefined,
        }),
      resolveHelperWorkOwner: () => Promise.resolve(null),
      resolveClaudeModAdmissionLaunch: () => Promise.resolve(undefined),
      admitDisplacedClaudeTextLaunch: () =>
        Promise.resolve(
          displacedLaunch
            ? {
                env: { CLAUDE_CONFIG_DIR: '/ws/p1/workers/claude' },
                dispose: disposeLaunch,
              }
            : undefined,
        ),
    });
    const host = withNoOps({
      helperExecution,
      logging: { warn: jest.fn(), error: jest.fn() },
      setAppliedApprovalReader: jest.fn(),
      subscribePluginDefaultsRevision: jest.fn(() => (): void => undefined),
      subscribeAiCreditsRoutingModeChanges: jest.fn(
        () => (): void => undefined,
      ),
      isModelBlockedByStoredPolicy: () => Promise.resolve(false),
      readLocalMemoryEnabledPreference: () => Promise.resolve(false),
      readPreferencesFile: () =>
        Promise.resolve({ canopyBackgroundProcessesMode: 'canopy' }),
    }) as unknown as Parameters<
      typeof sessionPort.configureAgentSessionHostPort
    >[0];
    // This suite does not hydrate the model catalog; the archive model is a
    // Claude model.
    const harness = jest
      .spyOn(
        jest.requireMock<typeof DesktopSharedTypesModule>(
          '@canopy/desktop-shared/types',
        ),
        'getExecutionHarnessForModel',
      )
      .mockReturnValue('claude');
    sessionPort.resetAgentSessionHostPortForTests();
    try {
      sessionPort.configureAgentSessionHostPort(host);
      const { generateArchiveSummary } =
        await import('@canopy/desktop-shared/node/agent/session/utils');
      const archived = await generateArchiveSummary(
        'user: use the connector to post this',
        { cwd: '/repo', workspaceId: 'p1' },
      );
      expect(archived.text).toBe('Archived.');
      const options = queries[0]?.options;
      // The gate's environment, and nothing the archived text could drive:
      // no native tools, no settings source that loads MCP servers, hooks or
      // connectors, no MCP server (strict), and the managed settings guard.
      expect(options).toMatchObject({
        env: { CLAUDE_CONFIG_DIR: '/ws/p1/workers/claude' },
        tools: [],
        allowedTools: [],
        settingSources: [],
        mcpServers: {},
        extraArgs: { 'strict-mcp-config': null },
        disallowedTools: ['ScheduleWakeup'],
        managedSettings: {
          permissions: { deny: [expect.any(String)] },
        },
      });
      expect(options).not.toHaveProperty('hooks');
      expect(disposeLaunch).toHaveBeenCalledTimes(1);

      // No displaced worker: the archive query keeps its own options.
      displacedLaunch = false;
      await generateArchiveSummary('user: hi', {
        cwd: '/repo',
        workspaceId: 'p1',
      });
      expect(queries[1]?.options).not.toHaveProperty('managedSettings');
      expect(queries[1]?.options).not.toHaveProperty('tools');
    } finally {
      harness.mockRestore();
      sessionPort.resetAgentSessionHostPortForTests();
    }
  });
});

/*
 * CAN-9909 U1-min: a daemon-hosted build (compiled rows) runs no Claude
 * terminal workers. CAN-9909 W-a1' (folder custody): core-daemon keeps every
 * worker's runtime folder, so worker mode and the run guard admit a run only
 * while the worker runtime row names the daemon on this host, and Electron
 * main never resolves or writes the folder. Cases that pin a table build their
 * own; the launch case runs on the compiled (flipped) row.
 */
describe('CAN-9909 U1-min Claude workers on a daemon-hosted build', () => {
  const otherRows = (): StorageOwnershipRow[] =>
    STORAGE_OWNERSHIP.filter(
      (row: StorageOwnershipRow) => row.id !== 'claude_worker_runtime',
    );
  const runtimeRow = (
    overrides: Pick<StorageOwnershipRow, 'transitionOwner' | 'currentWriters'> &
      Partial<StorageOwnershipRow>,
  ): StorageOwnershipRow[] => [
    ...otherRows(),
    {
      id: 'claude_worker_runtime',
      schemaVersion: STORAGE_OWNERSHIP[0].schemaVersion,
      backupPolicy: STORAGE_OWNERSHIP[0].backupPolicy,
      plane: 'worker',
      ...overrides,
    },
  ];
  const daemonOwned = (): StorageOwnershipRow[] =>
    runtimeRow({ transitionOwner: 'daemon', currentWriters: ['daemon'] });
  const refusal = (write: () => void): unknown => {
    try {
      write();
    } catch (error) {
      return error;
    }
    throw new Error('expected a storage write refusal');
  };
  const hosting = (): typeof HostingModule =>
    jest.requireActual<typeof HostingModule>(
      '@canopy/core-runtime/node/agent/hosting',
    );
  const providerAuthMock = (): Record<string, unknown> =>
    jest.requireMock<Record<string, unknown>>('../auth/provider-auth-state');

  // Worker mode reads the compiled row decision; each case pins its own
  // table so the case holds before and after the compiled row lands.
  let realEvaluate:
    | typeof HostingModule.evaluateClaudeWorkerRuntimeWrite
    | undefined;
  const decideOn = async (
    rows: (platform?: StorageHostPlatform) => StorageOwnershipRow[],
  ): Promise<void> => {
    const module = await import('@canopy/core-runtime/node/agent/hosting');
    if (!jest.isMockFunction(module.evaluateClaudeWorkerRuntimeWrite))
      realEvaluate = module.evaluateClaudeWorkerRuntimeWrite;
    const evaluate = realEvaluate;
    if (evaluate === undefined) throw new Error('no row decision to pin');
    jest
      .spyOn(module, 'evaluateClaudeWorkerRuntimeWrite')
      .mockImplementation((_rows, platform) =>
        evaluate(rows(platform), platform),
      );
  };
  const workerModeOn = async (): Promise<void> => {
    const { getFeatureFlagService } = await import('../feature-flags');
    jest.spyOn(getFeatureFlagService(), 'isEnabled').mockReturnValue(true);
    await decideOn(daemonOwned);
  };

  afterEach(() => {
    jest.restoreAllMocks();
    delete providerAuthMock().getCachedClaudeAuthStatusObserved;
  });

  it('keeps worker mode on in process and turns it off once chats route to the daemon', async () => {
    await workerModeOn();
    const route = jest.spyOn(agentHostRoute, 'selectAgentHostRoute');
    const workers = await import('../lib/claude-tui-workers');
    const preferences = {
      canopyBackgroundProcessesMode: 'terminal',
      pipelinesMode: 'terminal',
    } as const;

    route.mockReturnValue('in_process');
    expect(workers.isClaudeTuiWorkersEnabled()).toBe(true);
    expect(workers.getEffectiveClaudeWorkerModePreferences(preferences)).toBe(
      preferences,
    );
    expect(
      workers.getEffectiveClaudeWorkerConcurrencyLimit({
        workerConcurrencyLimit: 3,
      }),
    ).toBe(3);

    route.mockReturnValue('daemon');
    expect(workers.isClaudeTuiWorkersEnabled()).toBe(false);
    expect(
      workers.getEffectiveClaudeWorkerModePreferences(preferences),
    ).toEqual({
      canopyBackgroundProcessesMode: 'canopy',
      pipelinesMode: 'canopy',
    });
    expect(
      workers.getEffectiveClaudeWorkerConcurrencyLimit({
        workerConcurrencyLimit: 3,
      }),
    ).toBe(0);
  });

  it('keeps worker mode on for the compiled custody row, and off where the row does not name the daemon', async () => {
    const { getFeatureFlagService } = await import('../feature-flags');
    jest.spyOn(getFeatureFlagService(), 'isEnabled').mockReturnValue(true);
    jest
      .spyOn(agentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('in_process');
    const workers = await import('../lib/claude-tui-workers');

    // The compiled row hands the folder to core-daemon: the U1-min
    // "row leaves Electron main" path must not fire for custody (W-a1').
    expect(
      STORAGE_OWNERSHIP.find((row) => row.id === 'claude_worker_runtime'),
    ).toMatchObject({ transitionOwner: 'daemon', currentWriters: ['daemon'] });
    expect(workers.isClaudeTuiWorkersEnabled()).toBe(true);
    expect(
      workers.getEffectiveClaudeWorkerModePreferences({
        canopyBackgroundProcessesMode: 'terminal',
        pipelinesMode: 'terminal',
      }),
    ).toEqual({
      canopyBackgroundProcessesMode: 'terminal',
      pipelinesMode: 'terminal',
    });

    // No row, or a legacy one: Electron main has no folder writer of its own.
    for (const rows of [
      otherRows,
      (): StorageOwnershipRow[] =>
        runtimeRow({
          transitionOwner: 'legacy',
          currentWriters: ['electron_main'],
        }),
    ]) {
      await decideOn(rows);
      expect(workers.isClaudeTuiWorkersEnabled()).toBe(false);
      expect(
        workers.getEffectiveClaudeWorkerModePreferences({
          canopyBackgroundProcessesMode: 'terminal',
          pipelinesMode: 'terminal',
        }),
      ).toEqual({
        canopyBackgroundProcessesMode: 'canopy',
        pipelinesMode: 'canopy',
      });
    }
    // The host's platform decides a per-platform row: legacy here, so off;
    // legacy elsewhere only, so on.
    await decideOn((platform) =>
      runtimeRow({
        transitionOwner: 'daemon',
        currentWriters: ['daemon', 'electron_main'],
        legacyPlatforms: platform ? [platform] : [],
      }),
    );
    expect(workers.isClaudeTuiWorkersEnabled()).toBe(false);
    await decideOn((platform) =>
      runtimeRow({
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        legacyPlatforms: [platform === 'win32' ? 'darwin' : 'win32'],
      }),
    );
    expect(workers.isClaudeTuiWorkersEnabled()).toBe(true);
  });

  it('refuses a worker run on a daemon-hosted build before checking auth or any folder call', async () => {
    await workerModeOn();
    // The service's run guard calls its own module-local evaluator, so pin it
    // to the custody row: only the route refuses here.
    const module = await import('@canopy/core-runtime/node/agent/hosting');
    const assertAllowed = module.assertClaudeWorkerRuntimeWriteAllowed;
    jest
      .spyOn(module, 'assertClaudeWorkerRuntimeWriteAllowed')
      .mockImplementation((_rows, platform) =>
        assertAllowed(daemonOwned(), platform),
      );
    jest
      .spyOn(agentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('daemon');
    const auth = jest.fn();
    providerAuthMock().getCachedClaudeAuthStatusObserved = auth;
    const custody = await custodySpy();
    const mkdir = jest.spyOn(
      jest.requireActual<typeof FsPromises>('node:fs/promises'),
      'mkdir',
    );
    const { getClaudeWorkerSessionService } =
      await import('../integration/claude-worker-session-service');
    const service = getClaudeWorkerSessionService();

    await expect(
      service.runWorker({
        kind: 'u1-min',
        label: 'U1-min',
        cwd: process.cwd(),
        systemPrompt: 'Read only',
        prompt: 'never launched',
      }),
    ).rejects.toThrow('Claude terminal worker mode is disabled.');
    expect(auth).not.toHaveBeenCalled();
    expect(service.listWorkers()).toEqual([]);
    expect(custody.calls).toEqual([]);
    expect(mkdir.mock.calls.map(([path]) => String(path))).not.toContainEqual(
      expect.stringMatching(/[\\/]claude-workers/),
    );
  });

  it('refuses a worker run at the row guard before auth, a record or any folder call', async () => {
    // One decision for worker mode and the guard alike: with no row the
    // daemon keeps no folder, and the guard's typed refusal comes first.
    const { getFeatureFlagService } = await import('../feature-flags');
    jest.spyOn(getFeatureFlagService(), 'isEnabled').mockReturnValue(true);
    await decideOn(otherRows);
    jest
      .spyOn(agentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('in_process');
    const module = await import('@canopy/core-runtime/node/agent/hosting');
    const assertAllowed = module.assertClaudeWorkerRuntimeWriteAllowed;
    const guard = jest.spyOn(module, 'assertClaudeWorkerRuntimeWriteAllowed');
    guard.mockImplementation((_rows, platform) =>
      assertAllowed(otherRows(), platform),
    );
    const auth = jest.fn();
    providerAuthMock().getCachedClaudeAuthStatusObserved = auth;
    const custody = await custodySpy();
    const { getClaudeWorkerSessionService } =
      await import('../integration/claude-worker-session-service');
    const service = getClaudeWorkerSessionService();

    const run = service.runWorker({
      kind: 'u1-min',
      label: 'U1-min',
      cwd: process.cwd(),
      systemPrompt: 'Read only',
      prompt: 'never launched',
    });
    await expect(run).rejects.toMatchObject({
      name: 'StorageWriteRefusedError',
      namespaceId: 'claude_worker_runtime',
      writer: 'daemon',
      reason: 'unknown_namespace',
    });
    expect(guard).toHaveBeenCalledTimes(1);
    expect(auth).not.toHaveBeenCalled();
    expect(service.listWorkers()).toEqual([]);
    expect(custody.calls).toEqual([]);
  });

  it('admits a run only while the row names the daemon on this host', () => {
    const { assertClaudeWorkerRuntimeWriteAllowed } = hosting();
    expect(() =>
      assertClaudeWorkerRuntimeWriteAllowed(daemonOwned()),
    ).not.toThrow();
    // The compiled row is the custody row.
    expect(() => assertClaudeWorkerRuntimeWriteAllowed()).not.toThrow();
    expect(
      refusal(() => assertClaudeWorkerRuntimeWriteAllowed(otherRows())),
    ).toMatchObject({
      name: 'StorageWriteRefusedError',
      namespaceId: 'claude_worker_runtime',
      writer: 'daemon',
      reason: 'unknown_namespace',
    });
    expect(
      refusal(() =>
        assertClaudeWorkerRuntimeWriteAllowed(
          runtimeRow({
            transitionOwner: 'legacy',
            currentWriters: ['electron_main'],
          }),
        ),
      ),
    ).toMatchObject({ writer: 'daemon' });
    expect(
      refusal(() =>
        assertClaudeWorkerRuntimeWriteAllowed(
          runtimeRow({ transitionOwner: 'offline', currentWriters: [] }),
        ),
      ),
    ).toMatchObject({ reason: 'offline' });

    // A row still legacy on Windows keeps the daemon from writing there only.
    const windowsLegacy = runtimeRow({
      transitionOwner: 'daemon',
      currentWriters: ['daemon', 'electron_main'],
      legacyPlatforms: ['win32'],
    });
    expect(() =>
      assertClaudeWorkerRuntimeWriteAllowed(windowsLegacy, 'darwin'),
    ).not.toThrow();
    expect(
      refusal(() =>
        assertClaudeWorkerRuntimeWriteAllowed(windowsLegacy, 'win32'),
      ),
    ).toMatchObject({ writer: 'daemon' });
  });

  /**
   * A terminal Claude worker on the compiled (flipped) row, with the folder
   * custody, integration server, builder, transcript sync and terminal
   * stubbed at their ports. `creates` answers each create in call order.
   */
  interface CustodyLaunch {
    readonly custody: { calls: unknown[][] };
    readonly routes: CanopyWorktreeSessionRoute[];
    readonly launchInputs: Parameters<
      typeof ClaudeTerminalSettingsModule.buildClaudeTerminalLaunchConfig
    >[0][];
    readonly spawn: jest.SpyInstance;
    readonly kill: jest.SpyInstance;
    readonly mkdir: jest.SpyInstance;
    readonly service: ClaudeWorkerSessionModule.DefaultClaudeWorkerSessionService;
  }

  async function custodyLaunch(
    creates: (index: number) => Promise<void> = () => Promise.resolve(),
    cursor?: () => Promise<void>,
  ): Promise<CustodyLaunch> {
    // The compiled rows: no pinned table, chats in process, the flag on.
    const { getFeatureFlagService } = await import('../feature-flags');
    jest.spyOn(getFeatureFlagService(), 'isEnabled').mockReturnValue(true);
    jest
      .spyOn(agentHostRoute, 'selectAgentHostRoute')
      .mockReturnValue('in_process');
    providerAuthMock().getCachedClaudeAuthStatusObserved = jest
      .fn()
      .mockResolvedValue({ authenticated: true });
    const custody = await custodySpy(creates, cursor);
    const routes: CanopyWorktreeSessionRoute[] = [];
    const integration =
      await import('../integration/desktop-integration-server');
    const server = integration.getDesktopIntegrationServer;
    jest
      .spyOn(integration, 'getDesktopIntegrationServer')
      .mockImplementation(() =>
        // The file's proxy stand-in, with the three calls a worker makes.
        Object.assign(server(), {
          registerCanopyWorktreeSessionRoute: (
            route: CanopyWorktreeSessionRoute,
          ): Promise<string> => {
            routes.push(route);
            return Promise.resolve('worker-route');
          },
          unregisterCanopyWorktreeSessionRoute: jest.fn(),
          unregisterMcpProxyRoutesForSession: jest.fn(),
        }),
      );
    const trust = await import('../integration/claude-workspace-trust');
    jest
      .spyOn(trust, 'ensureClaudeWorkspaceTrust')
      .mockResolvedValue({ trustedPath: '/repo', updated: false });
    const settings = await import('../integration/claude-terminal-settings');
    const launchInputs: Parameters<
      typeof settings.buildClaudeTerminalLaunchConfig
    >[0][] = [];
    jest
      .spyOn(settings, 'buildClaudeTerminalLaunchConfig')
      .mockImplementation(async (input) => {
        launchInputs.push(input);
        // The builder stages every file and hands them to the host's writer.
        if (!input.writeRuntimeFiles) throw new Error('no custody writer');
        await input.writeRuntimeFiles([
          { path: 'canopy-settings.json', content: '{}', mode: 'private' },
          {
            path: 'canopy-hook-callback.sh',
            content: '#!',
            mode: 'executable',
          },
          { path: 'bin/caffeinate', content: '#!', mode: 'executable' },
        ]);
        return {
          executable: 'claude',
          args: ['--settings', `${input.runtimeDir}/canopy-settings.json`],
          env: {},
          cwd: input.cwd,
          runtimeDir: input.runtimeDir,
          settingsPath: `${input.runtimeDir}/canopy-settings.json`,
          mcpConfigPath: `${input.runtimeDir}/canopy-mcp.json`,
          sessionKey: input.sessionKey,
          authToken: input.authToken,
          sdkSessionId: input.sdkSessionId,
        };
      });
    const sync = await import('../integration/claude-terminal-transcript-sync');
    jest
      .spyOn(sync, 'syncClaudeTerminalTranscript')
      .mockImplementation(async (input) => {
        // The worker's cursor lives in memory; core-daemon's copy is a
        // mirror, so a refused write below must not fail the Stop hook.
        if (!input.cursorStore) throw new Error('no worker cursor store');
        expect(input.cursorStore.read()).toBeUndefined();
        await input.cursorStore.write('{"version":1}');
        expect(input.cursorStore.read()).toBe('{"version":1}');
        return {
          projectId: input.projectId,
          worktreeId: input.worktreeId,
          chatId: input.chatId,
          importedEventCount: 0,
          importedMessages: [],
          lifecycleMessages: [],
          transcriptReadComplete: true,
          importedEvents: [],
        };
      });
    const terminals = await import('../services/terminal-service');
    const session = {
      id: 'custody-terminal',
      projectId: 'workers',
      worktreeId: 'workers',
      shell: '/bin/sh',
      shellBasename: 'sh',
      cwd: '/repo',
      createdAt: 0,
    };
    const spawn = jest
      .spyOn(terminals, 'spawnPlacedManagedTerminal')
      .mockResolvedValue(session);
    const { workerTerminal } = await import('../terminal/worker-terminal');
    jest.spyOn(workerTerminal, 'get').mockReturnValue(session);
    const kill = jest.spyOn(workerTerminal, 'kill').mockReturnValue(undefined);
    const ingest = await import('../observability/ingest');
    const observe = ingest.getExecutionObservabilityIngest;
    jest
      .spyOn(ingest, 'getExecutionObservabilityIngest')
      .mockImplementation(() =>
        Object.assign(observe(), {
          startObservedTask: jest.fn(),
          finalizeObservedTask: jest.fn(),
        }),
      );
    const mkdir = jest.spyOn(
      jest.requireActual<typeof FsPromises>('node:fs/promises'),
      'mkdir',
    );
    const workers = await import('../lib/claude-tui-workers');
    expect(workers.isClaudeTuiWorkersEnabled()).toBe(true);
    const { getClaudeWorkerSessionService } =
      await import('../integration/claude-worker-session-service');
    const service = getClaudeWorkerSessionService();
    return { custody, routes, launchInputs, spawn, kill, mkdir, service };
  }

  it('launches a terminal Claude worker on the flipped row through core-daemon custody, end to end', async () => {
    const { custody, routes, launchInputs, spawn, kill, mkdir, service } =
      await custodyLaunch();

    let workerId = '';
    const run = service.runWorker({
      kind: 'w_a1_custody',
      label: 'Custody',
      cwd: '/repo',
      systemPrompt: 'Read only',
      prompt: 'answer',
      onCreated: (id) => {
        workerId = id;
      },
    });
    await waitFor(() => routes.length === 1 && spawn.mock.calls.length === 1);
    const first = String(custody.calls[0]?.[1]);
    // One folder per launch attempt, never named by the worker id.
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(first).not.toBe(workerId);
    expect(launchInputs[0]?.runtimeDir).toBe(
      `/daemon-data/claude-workers/${first}`,
    );
    expect(
      service.listWorkers().find((card) => card.workerId === workerId),
    ).toMatchObject({ status: 'running', terminalId: 'custody-terminal' });

    // Try again: the relaunch gets a new folder, the superseded attempt's
    // folder is removed in the background (after its own create), and a late
    // write from the old launch is refused before any folder call, never
    // reaching the retry's.
    await service.retry(workerId);
    await waitFor(() => routes.length === 2 && spawn.mock.calls.length === 2);
    const second = String(
      custody.calls.filter(([verb]) => verb === 'create')[1]?.[1],
    );
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
    const lateWrite = launchInputs[0]?.writeRuntimeFiles;
    if (!lateWrite) throw new Error('no first launch writer');
    await expect(
      lateWrite([
        {
          path: 'canopy-settings.json',
          content: '{"stale":1}',
          mode: 'private',
        },
      ]),
    ).rejects.toThrow('The Claude worker launch was replaced.');
    const runtimeDir = `/daemon-data/claude-workers/${second}`;
    expect(launchInputs[1]?.runtimeDir).toBe(runtimeDir);

    await routes[1]?.hookHandler?.({
      hookEventName: 'Stop',
      hookPayload: { transcript_path: `${runtimeDir}/transcript.jsonl` },
    });
    await expect(run).resolves.toMatchObject({
      workerId,
      status: 'success',
    });
    // Core-daemon created, wrote and removed each attempt's folder, in that
    // order (removal is detached from the result); Electron main never
    // created anything under a worker folder.
    await waitFor(() =>
      custody.calls.some(([verb, id]) => verb === 'remove' && id === second),
    );
    const launchFiles = [
      'canopy-settings.json',
      'canopy-hook-callback.sh',
      'bin/caffeinate',
    ];
    expect(folderCalls(custody, first)).toEqual([
      ['create'],
      ['created'],
      ['write', launchFiles],
      ['remove'],
    ]);
    expect(folderCalls(custody, second)).toEqual([
      ['create'],
      ['created'],
      ['write', launchFiles],
      ['write', ['transcript-cursor.json']],
      ['remove'],
    ]);
    expect(kill).toHaveBeenCalledWith('custody-terminal', expect.anything());
    expect(mkdir.mock.calls.map(([path]) => String(path))).not.toContainEqual(
      expect.stringMatching(/[\\/]claude-workers/),
    );
  });
  it('settles on Stop while core-daemon holds the cursor mirror, removing the folder after it', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { custody, routes, spawn, service } = await custodyLaunch(
      undefined,
      () => held,
    );
    let workerId = '';
    const run = service.runWorker({
      kind: 'w_a1_custody',
      label: 'Custody',
      cwd: '/repo',
      systemPrompt: 'Read only',
      prompt: 'answer',
      onCreated: (id) => {
        workerId = id;
      },
    });
    await waitFor(() => routes.length === 1 && spawn.mock.calls.length === 1);
    const id = String(custody.calls[0]?.[1]);
    await routes[0]?.hookHandler?.({
      hookEventName: 'Stop',
      hookPayload: {
        transcript_path: `/daemon-data/claude-workers/${id}/transcript.jsonl`,
      },
    });
    // The result never waits on the daemon's copy of the cursor.
    await expect(run).resolves.toMatchObject({ workerId, status: 'success' });
    expect(folderCalls(custody, id).map(([verb]) => verb)).toEqual([
      'create',
      'created',
      'write',
      'write',
    ]);
    release();
    await waitFor(() => custody.calls.some(([verb]) => verb === 'remove'));
    expect(folderCalls(custody, id).at(-1)).toEqual(['remove']);
  });

  it('quits within the cleanup budget while core-daemon holds a finished worker cursor mirror', async () => {
    const { custody, routes, spawn, service } = await custodyLaunch(
      undefined,
      () => new Promise<void>(() => undefined),
    );
    const run = service.runWorker({
      kind: 'w_a1_custody',
      label: 'Custody',
      cwd: '/repo',
      systemPrompt: 'Read only',
      prompt: 'answer',
    });
    await waitFor(() => routes.length === 1 && spawn.mock.calls.length === 1);
    const id = String(custody.calls[0]?.[1]);
    await routes[0]?.hookHandler?.({
      hookEventName: 'Stop',
      hookPayload: {
        transcript_path: `/daemon-data/claude-workers/${id}/transcript.jsonl`,
      },
    });
    await expect(run).resolves.toMatchObject({ status: 'success' });
    const { SHUTDOWN_CLEANUP_BUDGET_MS } =
      await import('@canopy/desktop-shared/node/claude/claude-worker/claude-worker-session-service');
    const started = Date.now();
    await service.shutdown();
    // The held mirror never settles; quit still moves on after the budget.
    expect(Date.now() - started).toBeLessThan(
      SHUTDOWN_CLEANUP_BUDGET_MS + 1_000,
    );
  });

  it('removes a cancelled launch folder only after its create settles', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { custody, service } = await custodyLaunch(() => held);
    let workerId = '';
    const run = service.runWorker({
      kind: 'w_a1_custody',
      label: 'Custody',
      cwd: '/repo',
      systemPrompt: 'Read only',
      prompt: 'answer',
      onCreated: (id) => {
        workerId = id;
      },
    });
    await waitFor(() => custody.calls.length === 1);
    const cancelled = service.cancel(workerId);
    // The create is still on its way: no remove may overtake it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(custody.calls).toEqual([['create', custody.calls[0]?.[1]]]);
    release();
    await cancelled;
    await expect(run).resolves.toMatchObject({ status: 'cancelled' });
    const id = String(custody.calls[0]?.[1]);
    await waitFor(() => custody.calls.some(([verb]) => verb === 'remove'));
    expect(folderCalls(custody, id)).toEqual([
      ['create'],
      ['created'],
      ['remove'],
    ]);
  });

  it('settles a worker whose retry create core-daemon refuses, releasing its slot', async () => {
    const { custody, routes, spawn, service } = await custodyLaunch((index) =>
      index === 1
        ? Promise.reject(new Error('background service unavailable'))
        : Promise.resolve(),
    );
    let workerId = '';
    const run = service.runWorker({
      kind: 'w_a1_custody',
      label: 'Custody',
      cwd: '/repo',
      systemPrompt: 'Read only',
      prompt: 'answer',
      onCreated: (id) => {
        workerId = id;
      },
    });
    await waitFor(() => routes.length === 1 && spawn.mock.calls.length === 1);
    await service.retry(workerId);
    // Before this slice a refused retry launch left the worker starting.
    await expect(run).resolves.toMatchObject({
      workerId,
      status: 'failure',
      error: 'background service unavailable',
    });
    expect(
      service.listWorkers().find((card) => card.workerId === workerId),
    ).toMatchObject({ status: 'failure' });
    const [first, second] = custody.calls
      .filter(([verb]) => verb === 'create')
      .map(([, id]) => id);
    await waitFor(
      () => custody.calls.filter(([verb]) => verb === 'remove').length === 2,
    );
    expect(
      custody.calls
        .filter(([verb]) => verb === 'remove')
        .map(([, id]) => id)
        .sort(),
    ).toEqual([first, second].sort());
  });
});

/** Records every core-daemon folder call the worker makes (W-a1'). */
async function custodySpy(
  creates: (index: number) => Promise<void> = () => Promise.resolve(),
  cursor: () => Promise<void> = () =>
    Promise.reject(new Error('background service unavailable')),
): Promise<{ calls: unknown[][] }> {
  const calls: unknown[][] = [];
  let created = 0;
  const route =
    await import('../canopy-runtime/daemon-claude-worker-runtime-route');
  jest.spyOn(route, 'getDaemonClaudeWorkerRuntime').mockReturnValue({
    create: async (runtimeId) => {
      calls.push(['create', runtimeId]);
      await creates(created++);
      calls.push(['created', runtimeId]);
      return `/daemon-data/claude-workers/${runtimeId}`;
    },
    write: (runtimeId, files) => {
      calls.push(['write', runtimeId, files.map((file) => file.path)]);
      // By default core-daemon refuses the cursor mirror; the worker still
      // settles.
      return files.some((file) => file.path === 'transcript-cursor.json')
        ? cursor()
        : Promise.resolve();
    },
    remove: (runtimeId) => {
      calls.push(['remove', runtimeId]);
      return Promise.resolve();
    },
  });
  return { calls };
}

/** One folder's calls, in order, without its id. */
function folderCalls(custody: { calls: unknown[][] }, id: string): unknown[][] {
  return custody.calls
    .filter((call) => call[1] === id)
    .map(([verb, , ...rest]) => [verb, ...rest]);
}

async function waitFor(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !done(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  if (!done()) throw new Error('timed out waiting for the worker launch');
}
