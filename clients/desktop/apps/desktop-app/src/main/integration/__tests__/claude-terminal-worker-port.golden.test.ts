/**
 * CAN-5097 migration golden: Claude Code terminal mode over the real routed
 * worker.terminal port and terminal service, with a recording engine in
 * place of node-pty. The CLI is created (worker.terminal.create), written to
 * (worker.terminal.write) and killed (worker.terminal.kill) through the port.
 */
import type {
  CanonicalChatAddress,
  ChatWatcherEvidence,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  DEFAULT_APPROVAL_DEFAULTS,
  IPC_CHANNELS,
  TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
  type AgentProviderAuthStatus,
} from '@canopy/desktop-shared/types';
import { DESKTOP_INTEGRATION_TOKEN_ENV_VAR } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import type { CanopyWorktreeSessionRoute } from '../../mcp/http-proxy-service';
import type * as RoutedWorkerTerminalModule from '../../terminal/routed-worker-terminal';
import type * as RecordingTerminalEngineModule from './helpers/recording-terminal-engine';
import type * as DaemonTerminalRouteModule from '../../terminal/daemon-terminal-route';
import type { RecordingTerminalEngine } from './helpers/recording-terminal-engine';

type MockTabsFile = {
  tabs: Array<Record<string, unknown>>;
  activeTabId?: string;
  version?: number;
};
type MockTranscriptSyncResult = {
  projectId: string;
  worktreeId: string;
  chatId: string;
  importedEventCount: number;
  importedMessages: Array<Record<string, unknown>>;
  importedEvents?: unknown[];
  transcriptPath: string;
  compactionAppended: boolean;
  errors?: string[];
  transcriptReadComplete?: boolean;
  replayedFromStart?: boolean;
};
type MockLaunchConfig = {
  executable: string;
  args: string[];
  env: Record<string, string>;
};
type RmOptions = { recursive?: boolean; force?: boolean };
type ShutdownService = { shutdown(): Promise<void> };

async function shutdownServices(
  services: Iterable<ShutdownService>,
): Promise<void> {
  const results = await Promise.allSettled(
    Array.from(services, (service) => service.shutdown()),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure) {
    throw failure.reason;
  }
}

const mockSyncClaudeTerminalTranscript = jest.fn<
  Promise<MockTranscriptSyncResult>,
  [unknown]
>();
const mockRecordSessionDiagnostic = jest.fn<void, [Record<string, unknown>]>();
const mockStartChatTurn = jest.fn<void, [Record<string, unknown>]>();
const mockObserveChatEvent = jest.fn<void, [string, string, string, unknown]>();
const mockCompleteChatTurn = jest.fn<
  void,
  [string, string, string, string, string?]
>();
const mockRecordInjectedPromptForOpenChatTurn = jest.fn<
  void,
  [string, string, string, Record<string, unknown>]
>();
const mockCaptureTurnStart = jest.fn<Promise<void>, [string, string, string]>(
  () => Promise.resolve(),
);
const mockCaptureTurnEndAndDiff = jest.fn<Promise<unknown>, [string]>(() =>
  Promise.resolve(undefined),
);
const mockRm = jest.fn<Promise<void>, [string, RmOptions?]>(() =>
  Promise.resolve(),
);
const mockAccess = jest.fn<Promise<void>, [string]>(() =>
  Promise.reject(new Error('missing')),
);
const mockReaddir = jest.fn<
  Promise<never[]>,
  [string, { withFileTypes: true }]
>(() => Promise.resolve([]));
const mockWriteChatTabsFile = jest.fn<
  Promise<void>,
  [string, string, MockTabsFile]
>(() => Promise.resolve());
const mockReadChatTabsFile = jest.fn<Promise<MockTabsFile>, [string, string]>(
  () => Promise.resolve({ tabs: [{ id: 'chat' }] }),
);
const mockGetInitialChatTitlePrompt = jest.fn(
  (): Promise<string | null> => Promise.resolve(null),
);
const mockEnsureStarted = jest.fn<Promise<void>, [number?]>(() =>
  Promise.resolve(),
);
const mockRegisterCanopyWorktreeSessionRoute = jest.fn<
  Promise<void>,
  [CanopyWorktreeSessionRoute]
>(() => Promise.resolve());
const mockUnregisterCanopyWorktreeSessionRoute = jest.fn<void, [string]>();
const mockUnregisterMcpProxyRoutesForSession = jest.fn<void, [string]>();
const mockRecordInterruptedChats = jest.fn(() => Promise.resolve());
jest.mock('../../lib/usage-limited-chats-registry', () => ({
  get recordInterruptedChats(): typeof mockRecordInterruptedChats {
    return mockRecordInterruptedChats;
  },
}));
const mockReadPreferencesFile = jest.fn<Promise<Record<string, unknown>>, []>(
  () => Promise.resolve({ approvalDefaults: DEFAULT_APPROVAL_DEFAULTS }),
);
const mockReadWorkspaceApprovals = jest.fn<
  Promise<{
    version: 1;
    rules: unknown[];
    defaultMode?: 'ask' | 'auto' | 'full-access';
  }>,
  []
>(() => Promise.resolve({ version: 1, rules: [] }));
const mockReadWorkspaceApprovalsManifest = jest.fn(() =>
  Promise.resolve({ rules: [] }),
);
const mockHandleChatTerminalEvent = jest.fn();
const mockCanonicalStarted = jest.fn();
const mockCanonicalTerminal = jest.fn();
let mockWatcherObservations: unknown[] = [];
const mockWriteWatcherObservations = jest.fn(
  (_runtimeDir: string, observations: unknown[]): Promise<void> => {
    mockWatcherObservations = structuredClone(observations);
    return Promise.resolve();
  },
);
const mockWatcherIngress = jest.fn(
  (
    request: unknown,
  ): Promise<
    | { allowed: true }
    | { allowed: false; outcome: 'held'; reason: 'owner_boundary' }
  > => {
    void request;
    return Promise.resolve({ allowed: true });
  },
);
const mockReadWatcherObservations = jest.fn(
  (): Promise<unknown[]> =>
    Promise.resolve(structuredClone(mockWatcherObservations)),
);
const mockReleaseWatcherAuthority = jest.fn(
  (deliveryId: string): Promise<void> => {
    void deliveryId;
    return Promise.resolve();
  },
);
const mockAuthorizeRetainedPaste = jest.fn(() => Promise.resolve(undefined));
const mockHandleNewChatStartedEvent = jest.fn();
const mockResolveWorktreeCwd = jest.fn<string, [string, string, string?]>(
  () => '/worktree',
);
const mockResolveWorktreeTargetIds = jest.fn(
  (
    projectId: string,
    worktreeId: string,
  ): { projectId: string; worktreeId: string } | null => ({
    projectId,
    worktreeId,
  }),
);
const mockBuildClaudeTerminalLaunchConfig = jest.fn<
  Promise<MockLaunchConfig>,
  [Record<string, unknown>]
>(() =>
  Promise.resolve({
    executable: '/bin/claude',
    args: [],
    env: {},
  }),
);
const mockEnsureClaudeWorkspaceTrust = jest.fn<
  Promise<{ trustedPath: string; updated: boolean }>,
  [string]
>((cwd) => Promise.resolve({ trustedPath: cwd, updated: false }));
const mockGetCachedClaudeAuthStatusObserved = jest.fn<
  Promise<AgentProviderAuthStatus>,
  [
    string,
    {
      forceAuthenticatedInvalidation?: boolean;
      forceRefresh?: boolean;
      maxAgeMs?: number;
    }?,
  ]
>(() =>
  Promise.resolve({
    authenticated: true,
    accountLabel: 'dev@example.com',
    detail: null,
    error: null,
  }),
);
const mockIsClaudeTuiChatsEnabled = jest.fn(() => true);
const mockIngestProviderEvent = jest.fn<
  Promise<void>,
  [Record<string, unknown>]
>(() => Promise.resolve());
const mockCreateApprovalSession = jest.fn(
  (context: Record<string, unknown>) => {
    void context;
    return {
      check: jest.fn(() => Promise.resolve({ decision: 'deny' as const })),
      setMode: jest.fn(),
      invalidatePending: jest.fn(),
      dispose: jest.fn(),
    };
  },
);
const mockHasCodeGraph = jest.fn(() => false);
type MockLedgerTools = {
  systemPrompt: jest.Mock<string, []>;
  assignmentHint: jest.Mock<Promise<string | undefined>, []>;
  execute: jest.Mock;
  dispose: jest.Mock<void, []>;
};
type MockOpenLedgerChatToolsOptions = {
  target: Record<string, unknown>;
  harness: string;
  readSettings: () => Record<string, unknown>;
  selectedRepoId?: string;
};
const mockMayExposeLedgerTools = jest.fn<boolean, [Record<string, unknown>]>(
  () => false,
);
const mockOpenLedgerChatTools = jest.fn<
  Promise<MockLedgerTools | null>,
  [MockOpenLedgerChatToolsOptions]
>(() => Promise.resolve(null));
jest.mock('../../canopy-tools/ledger-tools-runtime', () => ({
  mayExposeLedgerTools: (target: Record<string, unknown>): boolean =>
    mockMayExposeLedgerTools(target),
  openLedgerChatTools: (
    options: MockOpenLedgerChatToolsOptions,
  ): Promise<MockLedgerTools | null> => mockOpenLedgerChatTools(options),
}));

const mockCaptureSessionWorkOwner = jest.fn();
const mockResolveSessionWorkOwner = jest.fn();

jest.mock('../../agents/work-owner', () => ({
  captureSessionWorkOwner: (...args: unknown[]): unknown =>
    mockCaptureSessionWorkOwner(...args),
  resolveSessionWorkOwner: (...args: unknown[]): unknown =>
    mockResolveSessionWorkOwner(...args),
}));

// Lazy wrappers: `config-paths` now imports this module while the test file's
// own imports are still loading, before the `const mock*` bindings initialize.
jest.mock('node:fs/promises', () => ({
  access: (
    ...args: Parameters<typeof mockAccess>
  ): ReturnType<typeof mockAccess> => mockAccess(...args),
  mkdir: jest.fn(() => Promise.resolve(undefined)),
  readdir: (
    ...args: Parameters<typeof mockReaddir>
  ): ReturnType<typeof mockReaddir> => mockReaddir(...args),
  rm: (...args: Parameters<typeof mockRm>): ReturnType<typeof mockRm> =>
    mockRm(...args),
}));

jest.mock('../../lib/app-advisor-workspace', () => ({
  ensureAppAdvisorHomeScaffold: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    get recordSessionDiagnostic(): typeof mockRecordSessionDiagnostic {
      return mockRecordSessionDiagnostic;
    },
    get startChatTurn(): typeof mockStartChatTurn {
      return mockStartChatTurn;
    },
    get observeChatEvent(): typeof mockObserveChatEvent {
      return mockObserveChatEvent;
    },
    get completeChatTurn(): typeof mockCompleteChatTurn {
      return mockCompleteChatTurn;
    },
    get recordInjectedPromptForOpenChatTurn(): typeof mockRecordInjectedPromptForOpenChatTurn {
      return mockRecordInjectedPromptForOpenChatTurn;
    },
  })),
}));

jest.mock('../../auth/provider-auth-state', () => ({
  get getCachedClaudeAuthStatusObserved(): typeof mockGetCachedClaudeAuthStatusObserved {
    return mockGetCachedClaudeAuthStatusObserved;
  },
}));

jest.mock('../../lib/claude-tui-chats', () => ({
  get isClaudeTuiChatsEnabled(): typeof mockIsClaudeTuiChatsEnabled {
    return mockIsClaudeTuiChatsEnabled;
  },
}));

jest.mock('../../lib/turn-diff-capture', () => ({
  get captureTurnStart(): typeof mockCaptureTurnStart {
    return mockCaptureTurnStart;
  },
  get captureTurnEndAndDiff(): typeof mockCaptureTurnEndAndDiff {
    return mockCaptureTurnEndAndDiff;
  },
}));

const mockScheduleCodeGraphBuild = jest.fn();
jest.mock('../../lib/code-graph-scheduler', () => ({
  get scheduleCodeGraphBuild(): typeof mockScheduleCodeGraphBuild {
    return mockScheduleCodeGraphBuild;
  },
}));

jest.mock('@canopy/desktop-shared/node/code-graph/service', () => ({
  getCodeGraphWorktreeService: (): { hasGraph: jest.Mock } => ({
    get hasGraph(): typeof mockHasCodeGraph {
      return mockHasCodeGraph;
    },
  }),
}));

jest.mock('../../integration/desktop-integration-server', () => ({
  getDesktopIntegrationServer: jest.fn(() => ({
    get ensureStarted(): typeof mockEnsureStarted {
      return mockEnsureStarted;
    },
    get registerCanopyWorktreeSessionRoute(): typeof mockRegisterCanopyWorktreeSessionRoute {
      return mockRegisterCanopyWorktreeSessionRoute;
    },
    get unregisterCanopyWorktreeSessionRoute(): typeof mockUnregisterCanopyWorktreeSessionRoute {
      return mockUnregisterCanopyWorktreeSessionRoute;
    },
    get unregisterMcpProxyRoutesForSession(): typeof mockUnregisterMcpProxyRoutesForSession {
      return mockUnregisterMcpProxyRoutesForSession;
    },
  })),
}));

jest.mock('../../integration/claude-terminal-transcript-sync', () => ({
  isAllowedClaudeTerminalTranscriptPath: (
    transcriptPath: string,
    runtimeDir: string,
  ): boolean =>
    transcriptPath === runtimeDir ||
    transcriptPath.startsWith(`${runtimeDir}/`),
  get syncClaudeTerminalTranscript(): typeof mockSyncClaudeTerminalTranscript {
    return mockSyncClaudeTerminalTranscript;
  },
  readTerminalWatcherObservations: (): Promise<unknown[]> =>
    mockReadWatcherObservations(),
  get writeTerminalWatcherObservations(): typeof mockWriteWatcherObservations {
    return mockWriteWatcherObservations;
  },
  terminalWatcherObservationsPath: (runtimeDir: string): string =>
    `${runtimeDir}.watcher-observations.json`,
}));

jest.mock('../../lib/chat-tabs-reader', () => ({
  get readChatTabsFile(): typeof mockReadChatTabsFile {
    return mockReadChatTabsFile;
  },
}));

jest.mock('../../lib/chat-tabs', () => ({
  get writeChatTabsFile(): typeof mockWriteChatTabsFile {
    return mockWriteChatTabsFile;
  },
}));

jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFileDetailed: async (): Promise<{
    preferences: Awaited<ReturnType<typeof mockReadPreferencesFile>>;
    authority: 'ok';
  }> => ({ preferences: await mockReadPreferencesFile(), authority: 'ok' }),
  // Not degraded: approval resolution fails closed when this is non-null.
  peekPreferencesLoadError: (): null => null,
  get readPreferencesFile(): typeof mockReadPreferencesFile {
    return mockReadPreferencesFile;
  },
  readLocalMemoryEnabledPreference: (): Promise<boolean> =>
    Promise.resolve(mockBotMemory.localMemoryOn),
}));

// Bot memory in terminal mode (CAN-7385): the `bots` experiment and the
// Bot's memory block are the only seams; the session and admission rules are
// the real ones.
const mockBotMemory = { experimentOn: false, localMemoryOn: true };
jest.mock('../../bots/gate', () => ({
  ...jest.requireActual<object>('../../bots/gate'),
  isBotsExperimentEnabled: (): boolean => mockBotMemory.experimentOn,
}));
const mockPrepareBotMemoryContext = jest.fn<
  Promise<{ renderedBlock: string } | null>,
  [{ userText: string; projectId: string; worktreeId: string }]
>();
jest.mock('../../memory/local/prepare', () => ({
  ...jest.requireActual<object>('../../memory/local/prepare'),
  prepareBotMemoryContext: (options: {
    userText: string;
    projectId: string;
    worktreeId: string;
  }): Promise<{ renderedBlock: string } | null> =>
    mockPrepareBotMemoryContext(options),
}));

jest.mock('../../lib/approvals-persistence', () => ({
  get readWorkspaceApprovals(): typeof mockReadWorkspaceApprovals {
    return mockReadWorkspaceApprovals;
  },
}));

jest.mock('../../lib/workspace-approvals-manifest', () => ({
  get readWorkspaceApprovalsManifest(): typeof mockReadWorkspaceApprovalsManifest {
    return mockReadWorkspaceApprovalsManifest;
  },
}));

jest.mock('../../lib/resolve-worktree', () => ({
  get resolveWorktreeCwd(): typeof mockResolveWorktreeCwd {
    return mockResolveWorktreeCwd;
  },
  get resolveWorktreeTargetIds(): typeof mockResolveWorktreeTargetIds {
    return mockResolveWorktreeTargetIds;
  },
}));

jest.mock('../../approvals/approval-service', () => ({
  createApprovalSession: (context: Record<string, unknown>): unknown =>
    mockCreateApprovalSession(context),
}));

jest.mock('../../integration/claude-terminal-settings', () => ({
  get buildClaudeTerminalLaunchConfig(): typeof mockBuildClaudeTerminalLaunchConfig {
    return mockBuildClaudeTerminalLaunchConfig;
  },
}));

jest.mock('../../integration/claude-workspace-trust', () => ({
  get ensureClaudeWorkspaceTrust(): typeof mockEnsureClaudeWorkspaceTrust {
    return mockEnsureClaudeWorkspaceTrust;
  },
}));

const mockRecordTerminalPlanImplementation = jest.fn<
  Promise<boolean>,
  [unknown, string]
>(() => Promise.resolve(false));
const mockObserveTerminalPrompt = jest.fn<
  Promise<void>,
  [unknown, { promptId: string; remote: boolean; startsTurn: boolean }]
>(() => Promise.resolve());
const mockTurnHasRemoteInput = jest.fn<Promise<boolean>, [unknown]>(() =>
  Promise.resolve(false),
);

jest.mock('../../services/chat-state-service', () => ({
  getChatStateService: jest.fn(() => ({
    recordTerminalPlanImplementation: mockRecordTerminalPlanImplementation,
    get observeTerminalPrompt(): typeof mockObserveTerminalPrompt {
      return mockObserveTerminalPrompt;
    },
    get turnHasRemoteInput(): typeof mockTurnHasRemoteInput {
      return mockTurnHasRemoteInput;
    },
    get ingestProviderEvent(): typeof mockIngestProviderEvent {
      return mockIngestProviderEvent;
    },
    get authorizeRetainedTerminalAgentInputWrite(): typeof mockAuthorizeRetainedPaste {
      return mockAuthorizeRetainedPaste;
    },
    get getInitialChatTitlePrompt(): typeof mockGetInitialChatTitlePrompt {
      return mockGetInitialChatTitlePrompt;
    },
  })),
}));

type MockPlanFileScope = { projectId: string; worktreeId: string };
type MockPlanTurnLease = { end: jest.Mock<void, []> };
const mockPlanTurnLeases: MockPlanTurnLease[] = [];
const mockBeginPlanTurn = jest.fn<
  MockPlanTurnLease,
  [string, MockPlanFileScope]
>(() => {
  const lease: MockPlanTurnLease = { end: jest.fn<void, []>() };
  mockPlanTurnLeases.push(lease);
  return lease;
});
const mockResolvePlanTurnScope = jest.fn<
  MockPlanFileScope | null,
  [string, string]
>();
jest.mock('../../lib/plan-file-sync', () => ({
  getPlanFileSyncService: (): { beginTurn: typeof mockBeginPlanTurn } => ({
    get beginTurn(): typeof mockBeginPlanTurn {
      return mockBeginPlanTurn;
    },
  }),
  planChatTurnKey: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): string => JSON.stringify([projectId, worktreeId, chatId]),
  resolvePlanTurnScope: (
    projectId: string,
    worktreeId: string,
  ): MockPlanFileScope | null =>
    mockResolvePlanTurnScope(projectId, worktreeId),
}));

jest.mock('../../app-advisor/watchers', () => ({
  getAppAdvisorWatcherService: jest.fn(() => ({
    get handleChatTerminalEvent(): typeof mockHandleChatTerminalEvent {
      return mockHandleChatTerminalEvent;
    },
    get handleCanonicalChatStartedEvent(): typeof mockCanonicalStarted {
      return mockCanonicalStarted;
    },
    get handleCanonicalChatTerminalEvent(): typeof mockCanonicalTerminal {
      return mockCanonicalTerminal;
    },
    get handleNewChatStartedEvent(): typeof mockHandleNewChatStartedEvent {
      return mockHandleNewChatStartedEvent;
    },
    get releaseChatDeliveryAuthority(): typeof mockReleaseWatcherAuthority {
      return mockReleaseWatcherAuthority;
    },
  })),
}));

const mockResolveCanonicalChatAddress = jest.fn<
  Promise<CanonicalChatAddress | null>,
  [{ projectId: string; worktreeId: string; chatId: string }]
>();
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: jest.fn(),
}));

jest.mock('../../services/active-chat-input', () => ({
  get resolveCanonicalChatAddress(): typeof mockResolveCanonicalChatAddress {
    return mockResolveCanonicalChatAddress;
  },
  captureChatWatcherEvidence: (): Promise<ChatWatcherEvidence> =>
    Promise.resolve({
      sourceOwner: { kind: 'personal' },
      accountEpoch: 4,
    }),
  get checkWatcherDeliveryIngress(): typeof mockWatcherIngress {
    return mockWatcherIngress;
  },
  WatcherDeliveryHeldError: class extends Error {
    public readonly outcome = 'held';
    public constructor(public readonly reason: string) {
      super('held');
    }
  },
}));

jest.mock('../../terminal/worker-terminal', () => {
  const { RoutedWorkerTerminal } = jest.requireActual<
    typeof RoutedWorkerTerminalModule
  >('../../terminal/routed-worker-terminal');
  const { createRecordingTerminalEngine } = jest.requireActual<
    typeof RecordingTerminalEngineModule
  >('./helpers/recording-terminal-engine');
  const engine = createRecordingTerminalEngine();
  return {
    workerTerminal: new RoutedWorkerTerminal(engine),
    mockEngine: engine,
  };
});
jest.mock('../../services/split-lock-service', () => ({
  assertNotSplitLocked: (): void => undefined,
}));
jest.mock('../../lib/workspace-target-exclusion', () => ({
  withWorkspaceTargetRuntimeStartReservation: (
    _project: string,
    _worktree: string,
    start: () => Promise<unknown>,
  ): Promise<unknown> => start(),
}));
jest.mock('../../terminal/persistence', () => ({
  terminalPersistenceStore: {
    getPersistedTerminalEntry: (): null => null,
    registerLiveSession: (): void => undefined,
    appendTerminalOutput: (): void => undefined,
    markTerminalExited: (): void => undefined,
  },
}));
jest.mock('../../terminal/daemon-terminal-route', () => ({
  ...jest.requireActual<typeof DaemonTerminalRouteModule>(
    '../../terminal/daemon-terminal-route',
  ),
  selectDaemonManagedTerminalTarget: jest.fn(() => Promise.resolve(null)),
  sweepOrphanedDaemonManagedTerminals: jest.fn(() => Promise.resolve()),
}));

import { getBundledClaudeBinaryPath } from '../../pipelines/config-paths';
import { DefaultClaudeTerminalSessionService } from '../../integration/claude-terminal-session-service';
import {
  forgetTerminalInput,
  recordTerminalInput,
  resetTerminalInputOriginForTests,
  takeTerminalPromptOrigin,
  trackedTerminalChatsForTests,
} from '../../remote-control/host/terminal-input-origin';
import { isRemoteTurn } from '../../remote-control/host/remote-turn';
import { dispatchScopedBrowserAction } from '../../canopy-tools/worktree-actions';
import { setBrowserService } from '../../browser/browser-service-registry';
import { getRegisteredResumeHandler } from '../../deferred-tools/reload-coordinator';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import { APP_ADVISOR_SYSTEM_PROMPT } from '../../app-advisor/system-prompt';
import {
  BOT_MEMORY_OFF_PROMPT,
  BOT_MEMORY_PROMPT,
} from '../../bots/memory-prompt';
import * as botMemorySessions from '../../bots/memory-session';
import { listCanopyRouteTools } from '../../mcp/canopy-route-tools';

const mockEngine = jest.requireMock<{ mockEngine: RecordingTerminalEngine }>(
  '../../terminal/worker-terminal',
).mockEngine;
const mockSelectDaemonManagedTerminalTarget = jest.mocked(
  jest.requireMock<typeof DaemonTerminalRouteModule>(
    '../../terminal/daemon-terminal-route',
  ).selectDaemonManagedTerminalTarget,
);

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const TARGET = { projectId: 'p', worktreeId: 'w', chatId: 'chat-1' };
const LAUNCH = { ...TARGET, cols: 80, rows: 24 };
/** A launch from this computer's own window (CAN-8491). */
const LOCAL_LAUNCH = { initialPromptOrigin: 'local' } as const;

async function flushTerminalEventTasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('Claude Code terminal mode on the worker.terminal port (CAN-5097)', () => {
  const services = new Set<DefaultClaudeTerminalSessionService>();

  function createService(): DefaultClaudeTerminalSessionService {
    const service = new DefaultClaudeTerminalSessionService();
    services.add(service);
    return service;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine.reset();
    mockResolveSessionWorkOwner.mockResolvedValue({ kind: 'personal' });
    mockResolveCanonicalChatAddress.mockImplementation((target) =>
      Promise.resolve({
        projectId: target.projectId,
        taskId: target.worktreeId,
        chatId: target.chatId,
      }),
    );
    mockReadChatTabsFile.mockResolvedValue({ tabs: [{ id: 'chat-1' }] });
    mockSyncClaudeTerminalTranscript.mockResolvedValue({
      ...TARGET,
      importedEventCount: 0,
      importedMessages: [],
      transcriptPath: '/runtime/allowed.jsonl',
      compactionAppended: false,
    });
    mockBuildClaudeTerminalLaunchConfig.mockImplementation((input) =>
      Promise.resolve({
        executable: getBundledClaudeBinaryPath(),
        args: [],
        env: { [DESKTOP_INTEGRATION_TOKEN_ENV_VAR]: String(input.authToken) },
      }),
    );
  });

  afterEach(async () => {
    try {
      await shutdownServices(services);
    } finally {
      services.clear();
    }
  });

  it('a terminal-mode launch creates its managed terminal through the routed worker.terminal port', async () => {
    const response = await createService().launch(LAUNCH, LOCAL_LAUNCH);

    expect(mockEngine.creates).toHaveLength(1);
    const managedCommand = mockEngine.creates[0]?.managedCommand;
    expect(managedCommand).toMatchObject({
      kind: 'claude-code',
      title: 'Claude Code',
      chatId: 'chat-1',
      sessionKey: response.sessionKey,
    });
    const token = managedCommand?.env?.[DESKTOP_INTEGRATION_TOKEN_ENV_VAR];
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.terminalId).toBe('terminal-1');
    expect(mockRegisterCanopyWorktreeSessionRoute).toHaveBeenCalledTimes(1);
    expect(mockRegisterCanopyWorktreeSessionRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: response.sessionKey,
        authToken: token,
      }),
    );
  });

  it('hands a fresh terminal only remote prompts whose turn was accepted, and every local one (CAN-8775)', async () => {
    const prompt = (
      id: string,
      text: string,
      remote: boolean,
    ): Record<string, unknown> => ({
      id,
      role: 'user',
      timestamp: 1,
      ...(remote ? { remoteInput: true } : {}),
      blocks: [{ type: 'text', text }],
    });
    // Another computer's prompts: one ran, one is running, one is in flight
    // (committed, not yet accepted or refused), one was refused and kept.
    // This computer's own prompt has no turn record at all.
    mockReadChatTabsFile.mockResolvedValue({
      tabs: [
        {
          id: 'chat-1',
          messages: [
            prompt('ran', 'Remote prompt that ran', true),
            prompt('local', 'Local prompt', false),
            prompt('refused', 'Implement the refused plan', true),
            prompt('in-flight', 'Remote prompt in flight', true),
            prompt('running', 'Remote prompt running now', true),
          ],
          turnEnds: {
            ran: { outcome: 'completed', endedAt: 2 },
            refused: { outcome: 'failed', endedAt: 3 },
          },
          unacceptedTurnEnds: { refused: 'failed' },
          lastAcceptedUserMessageId: 'running',
        },
      ],
    });
    // A fresh terminal with no session to resume and no initial prompt gets
    // the chat as its handoff: a remote prompt reaches Claude only once it
    // was accepted, so neither refused nor in-flight text ever does.
    await createService().launch(LAUNCH, LOCAL_LAUNCH);
    const handoff =
      mockBuildClaudeTerminalLaunchConfig.mock.calls.at(-1)?.[0]
        .systemPromptAppend;
    expect(handoff).toContain('Remote prompt that ran');
    expect(handoff).toContain('Remote prompt running now');
    expect(handoff).toContain('Local prompt');
    expect(handoff).not.toContain('Implement the refused plan');
    expect(handoff).not.toContain('Remote prompt in flight');
  });

  it("an interrupt ends the turn's tool calls on its route until the next turn starts (CAN-4169)", async () => {
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    const route = mockRegisterCanopyWorktreeSessionRoute.mock.calls.at(-1)?.[0];
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'post a comment' },
    });
    // The signal the proxy merges into each of this turn's tool calls.
    const during = route?.turnSignal;
    expect(during?.aborted).toBe(false);

    await service.interrupt({
      projectId: LAUNCH.projectId,
      worktreeId: LAUNCH.worktreeId,
      chatId: LAUNCH.chatId,
    });
    expect(during?.aborted).toBe(true);
    expect(route?.turnSignal?.aborted).toBe(true);

    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'next turn' },
    });
    expect(route?.turnSignal?.aborted).toBe(false);
    await service.shutdown();
  });

  it("decides each submitted prompt's origin from who wrote its input, before the hook answers (CAN-8335)", async () => {
    resetTerminalInputOriginForTests();
    mockObserveTerminalPrompt.mockClear();
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    const submit = (hookPayload: Record<string, unknown>): Promise<void> =>
      service.markHookState({
        sessionKey: response.sessionKey,
        hookEventName: 'UserPromptSubmit',
        hookPayload,
      });
    const last = (): { remote: boolean; startsTurn: boolean } | undefined =>
      mockObserveTerminalPrompt.mock.calls.at(-1)?.[1];
    // A remote bridge's write, as the terminal write handler records it,
    // makes the prompt another computer's; nothing in the hook's payload
    // decides it.
    recordTerminalInput(LAUNCH.chatId, true);
    await submit({ prompt: 'remote', remote: false, startsTurn: false });
    expect(mockObserveTerminalPrompt.mock.calls.at(-1)?.[0]).toEqual({
      projectId: LAUNCH.projectId,
      worktreeId: LAUNCH.worktreeId,
      chatId: LAUNCH.chatId,
    });
    expect(last()).toMatchObject({ remote: true, startsTurn: true });
    // Typed here while that turn runs, it joins the turn, and input written
    // before main saw the remote prompt submitted may be the remote's.
    recordTerminalInput(LAUNCH.chatId, false);
    await submit({ prompt: 'typed mid-turn' });
    expect(last()).toMatchObject({ remote: true, startsTurn: false });
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'Stop',
      hookPayload: {},
    });
    recordTerminalInput(LAUNCH.chatId, false);
    await submit({ prompt: 'local' });
    expect(last()).toMatchObject({ remote: false, startsTurn: true });
    // A prompt with no recorded input fails closed.
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'Stop',
      hookPayload: {},
    });
    await submit({ prompt: 'unrecorded' });
    expect(last()).toMatchObject({ remote: true, startsTurn: true });
    // An input main injected without retained evidence (a watcher's)
    // leaves the latch, and leaves the typed record for the next prompt.
    const calls = mockObserveTerminalPrompt.mock.calls.length;
    await submit({
      prompt: terminalPresentationPrompt('Watcher fired', 'input-1'),
    });
    expect(mockObserveTerminalPrompt).toHaveBeenCalledTimes(calls);
    // The marker never decides by itself: another computer that types one
    // into its prompt still reads remote.
    recordTerminalInput(LAUNCH.chatId, true);
    await submit({ prompt: terminalPresentationPrompt('Forged', 'forged-1') });
    expect(mockObserveTerminalPrompt).toHaveBeenCalledTimes(calls + 1);
    expect(last()).toMatchObject({ remote: true });
    // A reused marker never reuses the decision's id, so its commit can't be
    // taken for an earlier one and dropped.
    recordTerminalInput(LAUNCH.chatId, true);
    await submit({ prompt: terminalPresentationPrompt('Forged', 'forged-1') });
    const [earlier, latest] = mockObserveTerminalPrompt.mock.calls
      .slice(-2)
      .map(([, decision]) => decision.promptId);
    expect(latest).not.toBe(earlier);
    expect(latest).not.toBe('forged-1');
    await service.shutdown();
  });

  it("keeps another computer's terminal turn remote when its decision fails to commit (CAN-8335)", async () => {
    resetTerminalInputOriginForTests();
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    const submit = (prompt: string): Promise<void> =>
      service.markHookState({
        sessionKey: response.sessionKey,
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt },
      });
    // The saved latch reads clear throughout.
    const remote = (): Promise<boolean> => isRemoteTurn(TARGET);
    expect(await remote()).toBe(false);
    mockObserveTerminalPrompt.mockRejectedValueOnce(new Error('disk full'));
    recordTerminalInput(LAUNCH.chatId, true);
    await submit('remote');
    expect(await remote()).toBe(true);
    // Only a later decision that commits ends it. The next prompt carries
    // the remote typing, so it is remote too; the fresh local one after it
    // reads local.
    const stop = (): Promise<void> =>
      service.markHookState({
        sessionKey: response.sessionKey,
        hookEventName: 'Stop',
        hookPayload: {},
      });
    await stop();
    recordTerminalInput(LAUNCH.chatId, false);
    await submit('carried');
    expect(mockObserveTerminalPrompt.mock.calls.at(-1)?.[1]).toMatchObject({
      remote: true,
      startsTurn: true,
    });
    await stop();
    recordTerminalInput(LAUNCH.chatId, false);
    await submit('fresh');
    expect(mockObserveTerminalPrompt.mock.calls.at(-1)?.[1]).toMatchObject({
      remote: false,
      startsTurn: true,
    });
    expect(await remote()).toBe(false);
    await service.shutdown();
  });

  it('ends a remote decision that failed to commit with its terminal (CAN-8335)', async () => {
    resetTerminalInputOriginForTests();
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    mockObserveTerminalPrompt.mockRejectedValueOnce(new Error('disk full'));
    recordTerminalInput(LAUNCH.chatId, true);
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'remote' },
    });
    expect(await isRemoteTurn(TARGET)).toBe(true);
    // The remote turn ended with its terminal; a later native turn decides
    // by its own inputs.
    await service.cleanup({ ...TARGET, reason: 'chat-closed' });
    expect(await isRemoteTurn(TARGET)).toBe(false);
    await service.shutdown();
  });

  it("refuses this computer's browser to a turn another computer typed into its terminal, and allows a local one (CAN-8335, CAN-8489)", async () => {
    resetTerminalInputOriginForTests();
    // The latch the repository's commit step keeps, as the one-window golden
    // pins it: a remote decision sets it, a local one that starts a turn
    // clears it.
    let latched = false;
    mockObserveTerminalPrompt.mockImplementation((_target, decision) => {
      if (decision.remote) latched = true;
      else if (decision.startsTurn) latched = false;
      return Promise.resolve();
    });
    mockTurnHasRemoteInput.mockImplementation(() => Promise.resolve(latched));
    try {
      const service = createService();
      const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
      const hook = (
        hookEventName: 'UserPromptSubmit' | 'Stop',
        prompt?: string,
      ): Promise<void> =>
        service.markHookState({
          sessionKey: response.sessionKey,
          hookEventName,
          hookPayload: prompt === undefined ? {} : { prompt },
        });
      // An empty in-app browser: a local turn's browser.list succeeds.
      setBrowserService({
        loadWorktreeState: () => Promise.resolve(),
        listWorktreeBrowsers: () => [],
        resolveActiveBrowserId: () => null,
      } as unknown as Parameters<typeof setBrowserService>[0]);
      const browser = (): ReturnType<typeof dispatchScopedBrowserAction> =>
        dispatchScopedBrowserAction(
          { action: { type: 'browser.list' } },
          // The gate reads only the chat this turn runs in.
          { ...TARGET } as unknown as Parameters<
            typeof dispatchScopedBrowserAction
          >[1],
        );
      const refused = {
        ok: false,
        error: { code: 'surface_unavailable' },
      };
      // Another computer's write, then its prompt.
      recordTerminalInput(LAUNCH.chatId, true);
      await hook('UserPromptSubmit', 'remote');
      expect(await browser()).toMatchObject(refused);
      await hook('Stop');
      // The carried prompt stays remote; a fresh local one is allowed.
      recordTerminalInput(LAUNCH.chatId, false);
      await hook('UserPromptSubmit', 'carried');
      expect(await browser()).toMatchObject(refused);
      await hook('Stop');
      recordTerminalInput(LAUNCH.chatId, false);
      await hook('UserPromptSubmit', 'local');
      expect(await browser()).toMatchObject({
        ok: true,
        result: { browsers: [] },
      });
      await service.shutdown();
    } finally {
      setBrowserService(null);
      mockObserveTerminalPrompt.mockImplementation(() => Promise.resolve());
      mockTurnHasRemoteInput.mockImplementation(() => Promise.resolve(false));
    }
  });

  it("takes a launch's initial prompt's origin from its launcher, recorded as the terminal starts (CAN-8491)", async () => {
    const decisions = async (
      origin: 'remote' | 'local' | 'main',
    ): Promise<unknown[]> => {
      resetTerminalInputOriginForTests();
      mockObserveTerminalPrompt.mockClear();
      const service = createService();
      const response = await service.launch(
        { ...LAUNCH, initialPrompt: 'hello' },
        { initialPromptOrigin: origin },
      );
      const hook = (
        hookEventName: 'UserPromptSubmit' | 'Stop',
        prompt?: string,
      ): Promise<void> =>
        service.markHookState({
          sessionKey: response.sessionKey,
          hookEventName,
          hookPayload: prompt === undefined ? {} : { prompt },
        });
      await hook('UserPromptSubmit', 'hello');
      await hook('Stop');
      // The launch's origin decides its own prompt only: this computer's
      // next typed prompt reads local.
      recordTerminalInput(LAUNCH.chatId, false);
      await hook('UserPromptSubmit', 'typed');
      await service.shutdown();
      return mockObserveTerminalPrompt.mock.calls.map(([, decision]) => ({
        remote: decision.remote,
        startsTurn: decision.startsTurn,
      }));
    };
    expect(await decisions('local')).toEqual([
      { remote: false, startsTurn: true },
      { remote: false, startsTurn: true },
    ]);
    expect(await decisions('remote')).toEqual([
      { remote: true, startsTurn: true },
      { remote: false, startsTurn: true },
    ]);
    // A hook's launch is main's own prompt: it decides nothing.
    expect(await decisions('main')).toEqual([
      { remote: false, startsTurn: true },
    ]);
  });

  it("gives a retried launch's prompt the retry's own origin when the first launch never started (CAN-8491)", async () => {
    resetTerminalInputOriginForTests();
    mockObserveTerminalPrompt.mockClear();
    const service = createService();
    // Another computer's launch records its prompt, then never starts.
    mockSelectDaemonManagedTerminalTarget.mockImplementationOnce(() =>
      Promise.reject(new Error('no terminal target')),
    );
    await expect(
      service.launch(
        { ...LAUNCH, initialPrompt: 'hello' },
        { initialPromptOrigin: 'remote' },
      ),
    ).rejects.toThrow('no terminal target');
    // This computer retries; its replacement terminal submits the prompt.
    const response = await service.launch(
      { ...LAUNCH, initialPrompt: 'hello' },
      { initialPromptOrigin: 'local' },
    );
    expect(response.initialPromptSubmitted).toBe(true);
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'hello' },
    });
    expect(mockObserveTerminalPrompt.mock.calls.at(-1)?.[1]).toMatchObject({
      remote: false,
      startsTurn: true,
    });
    await service.shutdown();
  });

  it("keeps a running terminal's failed remote decision remote when its input record is evicted and recreated meanwhile (CAN-8491)", async () => {
    resetTerminalInputOriginForTests();
    const service = createService();
    // The chat's earlier terminal ended, so its state is not a first one.
    await service.launch(LAUNCH, LOCAL_LAUNCH);
    await service.cleanup({ ...TARGET, reason: 'chat-closed' });
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    let reject: (error: Error) => void = () => undefined;
    mockObserveTerminalPrompt.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, rejectCommit) => {
          reject = rejectCommit;
        }),
    );
    recordTerminalInput(LAUNCH.chatId, true);
    const submitted = service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'remote' },
    });
    await flushTerminalEventTasks();
    // Other chats' input evicts this chat's record; new typing recreates it.
    for (let index = 0; index < 600; index += 1)
      recordTerminalInput(`other-chat-${index}`, false);
    recordTerminalInput(LAUNCH.chatId, false);
    reject(new Error('disk full'));
    await submitted;
    expect(await isRemoteTurn(TARGET)).toBe(true);
    await service.shutdown();
  });

  it("keeps a live chat's input record when many other chats' terminals end (CAN-8491)", () => {
    resetTerminalInputOriginForTests();
    recordTerminalInput('live-chat', false);
    for (let index = 0; index < 600; index += 1)
      forgetTerminalInput(`ended-chat-${index}`);
    expect(takeTerminalPromptOrigin('live-chat', true)).toBe('local');
  });

  it('lets a launch origin decide exactly one prompt, then drops it (CAN-8491)', async () => {
    const nextTypedPrompt = async (
      launchFirst: (service: DefaultClaudeTerminalSessionService) => Promise<{
        sessionKey: string;
        firstPrompt?: string;
      }>,
    ): Promise<{ remote: boolean } | undefined> => {
      resetTerminalInputOriginForTests();
      mockObserveTerminalPrompt.mockClear();
      const service = createService();
      const { sessionKey, firstPrompt } = await launchFirst(service);
      const hook = (
        hookEventName: 'UserPromptSubmit' | 'Stop',
        prompt?: string,
      ): Promise<void> =>
        service.markHookState({
          sessionKey,
          hookEventName,
          hookPayload: prompt === undefined ? {} : { prompt },
        });
      if (firstPrompt !== undefined) {
        await hook('UserPromptSubmit', firstPrompt);
        await hook('Stop');
      }
      // Nothing recorded for this one: it fails closed.
      await hook('UserPromptSubmit', 'typed');
      await service.shutdown();
      return mockObserveTerminalPrompt.mock.calls.at(-1)?.[1];
    };
    // A marked launch prompt only reads the typed record, but still uses up
    // its launch's origin.
    const marked = terminalPresentationPrompt('Watcher fired', 'input-1');
    expect(
      await nextTypedPrompt(async (service) => ({
        ...(await service.launch(
          { ...LAUNCH, initialPrompt: marked },
          { initialPromptOrigin: 'local' },
        )),
        firstPrompt: marked,
      })),
    ).toMatchObject({ remote: true });
    // A launch that never started sent no prompt, so its origin goes too,
    // and holds no slot until the next launch cleans up after it.
    resetTerminalInputOriginForTests();
    const failed = createService();
    mockSelectDaemonManagedTerminalTarget.mockImplementationOnce(() =>
      Promise.reject(new Error('no terminal target')),
    );
    await failed
      .launch(
        { ...LAUNCH, initialPrompt: 'hello' },
        { initialPromptOrigin: 'local' },
      )
      .catch(() => undefined);
    expect(takeTerminalPromptOrigin(LAUNCH.chatId, false)).toBe('none');
    await failed.shutdown();
  });

  it('keeps terminal input state for a bounded number of chats (CAN-8491)', () => {
    resetTerminalInputOriginForTests();
    for (let index = 0; index < 600; index += 1)
      forgetTerminalInput(`ended-chat-${index}`);
    expect(trackedTerminalChatsForTests()).toBeLessThanOrEqual(512);
  });

  it("ignores a decision's commit that settles after its terminal ended (CAN-8491)", async () => {
    resetTerminalInputOriginForTests();
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    let reject: (error: Error) => void = () => undefined;
    mockObserveTerminalPrompt.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, rejectCommit) => {
          reject = rejectCommit;
        }),
    );
    recordTerminalInput(LAUNCH.chatId, true);
    const submitted = service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'remote' },
    });
    await flushTerminalEventTasks();
    // The terminal exits while the commit is in flight; it then fails.
    mockEngine.emitEvent({
      type: 'exit',
      payload: {
        projectId: 'p',
        worktreeId: 'w',
        terminalId: 'terminal-1',
        kind: 'claude-code',
        exitCode: 0,
        signal: null,
      },
    });
    await flushTerminalEventTasks();
    reject(new Error('disk full'));
    await submitted;
    expect(await isRemoteTurn(TARGET)).toBe(false);
    await service.shutdown();
  });

  it('the next prompt ends the calls of a turn that finished normally (CAN-4169)', async () => {
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    const route = mockRegisterCanopyWorktreeSessionRoute.mock.calls.at(-1)?.[0];
    const submit = (prompt: string): Promise<void> =>
      service.markHookState({
        sessionKey: response.sessionKey,
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt },
      });
    await submit('first turn');
    const first = route?.turnSignal;
    expect(first?.aborted).toBe(false);
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'Stop',
      hookPayload: {},
    });

    await submit('next turn');
    expect(first?.aborted).toBe(true);
    const next = route?.turnSignal;
    expect(next?.aborted).toBe(false);

    // A prompt typed while that turn runs joins it, so its calls stay live.
    await submit('typed mid-turn');
    expect(route?.turnSignal).toBe(next);
    expect(next?.aborted).toBe(false);
    await service.shutdown();
  });

  it("closing the chat or the terminal exiting ends the turn's tool calls (CAN-4169)", async () => {
    const startTurn = async (
      service: DefaultClaudeTerminalSessionService,
    ): Promise<AbortSignal | undefined> => {
      const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
      const route =
        mockRegisterCanopyWorktreeSessionRoute.mock.calls.at(-1)?.[0];
      await service.markHookState({
        sessionKey: response.sessionKey,
        hookEventName: 'UserPromptSubmit',
        hookPayload: { prompt: 'post a comment' },
      });
      const during = route?.turnSignal;
      expect(during?.aborted).toBe(false);
      return during;
    };

    const closed = createService();
    const closing = await startTurn(closed);
    await closed.cleanup({ ...TARGET, reason: 'chat-closed' });
    expect(closing?.aborted).toBe(true);

    const exited = createService();
    const exiting = await startTurn(exited);
    mockEngine.emitEvent({
      type: 'exit',
      payload: {
        projectId: 'p',
        worktreeId: 'w',
        terminalId: 'terminal-2',
        kind: 'claude-code',
        exitCode: 1,
        signal: null,
      },
    });
    await flushTerminalEventTasks();
    expect(exited.getState('p', 'w', 'chat-1')).toBeUndefined();
    expect(exiting?.aborted).toBe(true);
  });

  it('interruptTurn stops only the running turn it names (CAN-4169)', async () => {
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    const route = mockRegisterCanopyWorktreeSessionRoute.mock.calls.at(-1)?.[0];
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'post a comment' },
    });
    const turn = service.runningTurnUserMessageId('p', 'w', 'chat-1');
    expect(turn).toEqual(expect.any(String));

    // A stale or other turn's id never reaches the terminal.
    await service.interruptTurn({ ...TARGET, userMessageId: 'older-turn' });
    expect(mockEngine.writes).not.toContainEqual(['terminal-1', '\u001b']);
    expect(route?.turnSignal?.aborted).toBe(false);

    await service.interruptTurn({ ...TARGET, userMessageId: turn ?? '' });
    expect(mockEngine.writes).toContainEqual(['terminal-1', '\u001b']);
    expect(route?.turnSignal?.aborted).toBe(true);
    await service.shutdown();
  });

  it('interrupt writes Escape and cleanup kills through the port', async () => {
    const service = createService();
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);
    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'long running task' },
    });

    // Main writes Escape itself only when it interrupts a running turn at shutdown.
    const stopping = service.shutdown({ recordInterrupted: true });
    await flushTerminalEventTasks();
    expect(mockEngine.writes).toContainEqual(['terminal-1', '\u001b']);

    await service.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'Stop',
      hookPayload: {},
    });
    await stopping;
    expect(mockEngine.kills).toContainEqual([
      'terminal-1',
      { signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL },
    ]);
  });

  it('an exit from the port ends the runtime and unregisters its routes', async () => {
    const service = createService();
    const eventSender = jest.fn<void, [string, unknown]>();
    service.setEventSender(eventSender);
    const response = await service.launch(LAUNCH, LOCAL_LAUNCH);

    mockEngine.emitEvent({
      type: 'exit',
      payload: {
        projectId: 'p',
        worktreeId: 'w',
        terminalId: 'terminal-1',
        kind: 'claude-code',
        exitCode: 0,
        signal: null,
      },
    });
    await flushTerminalEventTasks();

    // An exited runtime is announced, then forgotten; the next send relaunches.
    const states = eventSender.mock.calls.filter(
      ([channel]) => channel === IPC_CHANNELS.claudeTerminalStateChanged,
    );
    expect(states.at(-1)?.[1]).toMatchObject({
      ...TARGET,
      turnState: 'exited',
    });
    expect(service.getState('p', 'w', 'chat-1')).toBeUndefined();
    expect(mockUnregisterCanopyWorktreeSessionRoute).toHaveBeenCalledWith(
      response.sessionKey,
    );
  });
  it('output that arrived before the launch resumed is marked as first output', async () => {
    const replayText = jest
      .spyOn(mockEngine, 'replayText')
      .mockImplementation((id) => (id === 'terminal-1' ? 'x' : ''));
    const service = createService();
    try {
      await service.launch(LAUNCH, LOCAL_LAUNCH);
    } finally {
      replayText.mockRestore();
    }

    expect(typeof service.getState('p', 'w', 'chat-1')?.firstOutputAt).toBe(
      'number',
    );
    expect(
      mockRecordSessionDiagnostic.mock.calls.filter(
        ([diagnostic]) => diagnostic.kind === 'claude_terminal_first_output',
      ),
    ).toHaveLength(1);
  });

  it('a terminal gone before the launch resumed ends the runtime as exited', async () => {
    const get = jest.spyOn(mockEngine, 'get').mockReturnValue(null);
    let response: Awaited<
      ReturnType<DefaultClaudeTerminalSessionService['launch']>
    >;
    try {
      response = await createService().launch(LAUNCH, LOCAL_LAUNCH);
    } finally {
      get.mockRestore();
    }

    expect(response.state.turnState).toBe('exited');
    expect(mockUnregisterCanopyWorktreeSessionRoute).toHaveBeenCalledWith(
      response.sessionKey,
    );
  });

  it('a launch cleaned up while its terminal started kills that terminal', async () => {
    const target = deferred<null>();
    mockSelectDaemonManagedTerminalTarget.mockImplementationOnce(
      () => target.promise,
    );
    const service = createService();
    const launching = service.launch(LAUNCH, LOCAL_LAUNCH);
    const outcome = launching.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'rejected'),
    );
    while (mockSelectDaemonManagedTerminalTarget.mock.calls.length === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));

    // A plan toggle tears the runtime down at once; cleanup waits for the launch.
    await service.setPlanMode('p', 'w', 'chat-1', true);
    target.resolve(null);

    await expect(outcome).resolves.toBe(
      'Terminal launch was superseded while its terminal started.',
    );
    expect(mockEngine.kills).toContainEqual([
      'terminal-1',
      { signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL },
    ]);
  });
  it('a hook received while a placed terminal started keeps its turn running (review fix)', async () => {
    const target = deferred<null>();
    mockSelectDaemonManagedTerminalTarget.mockImplementationOnce(
      () => target.promise,
    );
    const service = createService();
    const launching = service.launch(LAUNCH, LOCAL_LAUNCH);
    while (mockSelectDaemonManagedTerminalTarget.mock.calls.length === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));
    const sessionKey =
      mockRegisterCanopyWorktreeSessionRoute.mock.calls[0]?.[0]?.sessionKey ??
      '';

    // A daemon-placed CLI can submit its first prompt before the create resolves.
    await service.markHookState({
      sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'initial prompt' },
    });
    target.resolve(null);
    await launching;

    expect(service.getState('p', 'w', 'chat-1')?.turnState).toBe('running');
  });
  it('a placed terminal that starts while cleanup persists its exit is killed (review fix)', async () => {
    const target = deferred<null>();
    mockSelectDaemonManagedTerminalTarget.mockImplementationOnce(
      () => target.promise,
    );
    const service = createService();
    const launching = service.launch(LAUNCH, LOCAL_LAUNCH);
    const outcome = launching.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : 'rejected'),
    );
    while (mockSelectDaemonManagedTerminalTarget.mock.calls.length === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));

    // Hold the teardown's exit-state write, so the record stays registered as exited.
    const persisted = deferred<undefined>();
    mockWriteChatTabsFile.mockImplementationOnce(() => persisted.promise);
    const toggling = service.setPlanMode('p', 'w', 'chat-1', true);
    while (service.getState('p', 'w', 'chat-1')?.turnState !== 'exited')
      await new Promise<void>((resolve) => setImmediate(resolve));
    target.resolve(null);
    for (let i = 0; i < 5; i += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    persisted.resolve(undefined);
    await toggling;

    await expect(outcome).resolves.toBe(
      'Terminal launch was superseded while its terminal started.',
    );
    expect(mockEngine.kills).toContainEqual([
      'terminal-1',
      { signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL },
    ]);
  });
  it('a settings restart tears down only an idle live terminal', async () => {
    const idle = createService();
    await idle.launch(LAUNCH, LOCAL_LAUNCH);
    await idle.restartForSettingsChange(TARGET);
    expect(mockEngine.kills).toContainEqual([
      'terminal-1',
      { signal: TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL },
    ]);

    mockEngine.reset();
    const busy = createService();
    const response = await busy.launch(LAUNCH, LOCAL_LAUNCH);
    await busy.markHookState({
      sessionKey: response.sessionKey,
      hookEventName: 'UserPromptSubmit',
      hookPayload: { prompt: 'long running task' },
    });
    await busy.restartForSettingsChange(TARGET);
    expect(mockEngine.kills).toEqual([]);
  });
  describe("a live terminal and another computer's modes (CAN-8142)", () => {
    const AUTO = { ...LAUNCH, interfaceMode: 'auto' as const };
    it.each([
      ['a visible', LAUNCH],
      ['an auto-mode', AUTO],
    ] as const)(
      'reports %s terminal live while its process runs, so another computer is refused its modes',
      async (_kind, launch) => {
        const service = createService();
        expect(service.runsLiveTerminal('p', 'w', 'chat-1')).toBe(false);
        await service.launch(launch, LOCAL_LAUNCH);
        expect(service.runsLiveTerminal('p', 'w', 'chat-1')).toBe(true);
        await service.cleanup({ ...TARGET, reason: 'chat-closed' });
        expect(service.runsLiveTerminal('p', 'w', 'chat-1')).toBe(false);
      },
    );
  });

  it('a relaunch takes the thinking level the core committed (review fix)', async () => {
    // core.chat.update commits thinking to modelConfig only (CAN-4110).
    mockReadChatTabsFile.mockResolvedValue({
      tabs: [
        {
          id: 'chat-1',
          thinkingLevel: 'high',
          modelConfig: { thinkingLevel: 'low' },
        },
      ],
    });
    await createService().launch(LAUNCH, LOCAL_LAUNCH);

    expect(mockBuildClaudeTerminalLaunchConfig).toHaveBeenCalledWith(
      expect.objectContaining({ thinkingLevel: 'low' }),
    );
  });
  it('a Remote Control launch stays in process across a deferred-tools reload (review fix)', async () => {
    await createService().launch(LAUNCH, {
      fromRemoteBridge: true,
      initialPromptOrigin: 'remote',
    });
    await getRegisteredResumeHandler(TARGET)?.({
      scope: TARGET,
      requestId: 'reload-1',
      toolCallId: 'tool-1',
      userMessageId: 'user-1',
      continuationText: 'Continue.',
      enabledResources: [],
      signal: new AbortController().signal,
    });

    expect(
      mockSelectDaemonManagedTerminalTarget.mock.calls.map(
        ([request]) => request.fromRemoteBridge,
      ),
    ).toEqual([true, true]);
  });
});

describe('Bot memory in Orchestrator terminal mode (CAN-7385)', () => {
  const services = new Set<DefaultClaudeTerminalSessionService>();
  const BOT = {
    projectId: APP_ADVISOR_PROJECT_ID,
    worktreeId: APP_ADVISOR_PROJECT_ID,
  };
  const BLOCK = '<local_memory>\nBot notes\n</local_memory>';
  const MEMORY_TOOLS = ['SaveMemory', 'SearchMemory', 'ReadMemory'];
  let chatCount = 0;
  let chatId = '';

  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine.reset();
    // A fresh chat per case: the session records live in Electron main.
    chatCount += 1;
    chatId = `bot-chat-${chatCount}`;
    mockBotMemory.experimentOn = true;
    mockBotMemory.localMemoryOn = true;
    mockPrepareBotMemoryContext.mockResolvedValue({ renderedBlock: BLOCK });
    mockResolveSessionWorkOwner.mockResolvedValue({ kind: 'personal' });
    mockResolveCanonicalChatAddress.mockImplementation((target) =>
      Promise.resolve({
        projectId: target.projectId,
        taskId: target.worktreeId,
        chatId: target.chatId,
      }),
    );
    mockReadChatTabsFile.mockImplementation(() =>
      Promise.resolve({ tabs: [{ id: chatId }] }),
    );
    mockSyncClaudeTerminalTranscript.mockImplementation(() =>
      Promise.resolve({
        ...BOT,
        chatId,
        importedEventCount: 0,
        importedMessages: [],
        transcriptPath: '/runtime/allowed.jsonl',
        compactionAppended: false,
      }),
    );
    mockBuildClaudeTerminalLaunchConfig.mockImplementation((input) =>
      Promise.resolve({
        executable: getBundledClaudeBinaryPath(),
        args: [],
        env: { [DESKTOP_INTEGRATION_TOKEN_ENV_VAR]: String(input.authToken) },
      }),
    );
  });

  afterEach(async () => {
    try {
      await shutdownServices(services);
    } finally {
      services.clear();
    }
  });

  async function launchBotChat(
    options: {
      initialPrompt?: string;
      fromLocalPersonWindow?: boolean;
    } = {},
  ): Promise<{
    service: DefaultClaudeTerminalSessionService;
    route: CanopyWorktreeSessionRoute;
    systemPrompt: unknown;
  }> {
    const service = new DefaultClaudeTerminalSessionService();
    services.add(service);
    await service.launch(
      {
        ...BOT,
        chatId,
        cols: 80,
        rows: 24,
        assistantMode: 'app-advisor',
        ...(options.initialPrompt === undefined
          ? {}
          : { initialPrompt: options.initialPrompt }),
      },
      {
        initialPromptOrigin: 'local',
        ...(options.fromLocalPersonWindow === undefined
          ? {}
          : { fromLocalPersonWindow: options.fromLocalPersonWindow }),
      },
    );
    const route = mockRegisterCanopyWorktreeSessionRoute.mock.calls.at(-1)?.[0];
    if (!route) throw new Error('No route registered');
    return {
      service,
      route,
      systemPrompt:
        mockBuildClaudeTerminalLaunchConfig.mock.calls.at(-1)?.[0]
          .systemPromptAppend,
    };
  }

  /** One terminal write into the chat, as the terminal IPC records it. */
  function typed(localPersonInput: boolean): void {
    botMemorySessions.recordBotTerminalInput({
      projectId: BOT.projectId,
      chatId,
      localPersonInput,
    });
  }

  async function hook(
    route: CanopyWorktreeSessionRoute,
    hookEventName: 'UserPromptSubmit' | 'Stop',
    prompt = 'remember that I deploy on Fridays',
  ): Promise<unknown> {
    if (!route.hookHandler) throw new Error('No hook handler');
    return await route.hookHandler({
      hookEventName,
      hookPayload: hookEventName === 'UserPromptSubmit' ? { prompt } : {},
    });
  }

  const memoryBlockAnswer = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: BLOCK,
    },
  };

  /** The desktop memory host's answer for a memory tool call now (R8-D02). */
  function memoryCallsAdmitted(): boolean {
    return botMemorySessions.isLocalPersonBotMemoryTurn({
      botId: APP_ADVISOR_BOT_ID,
      projectId: BOT.projectId,
      chatId,
    });
  }

  function listedMemoryTools(route: CanopyWorktreeSessionRoute): string[] {
    return listCanopyRouteTools(route, false)
      .map((tool) => tool.name)
      .filter((name) => MEMORY_TOOLS.includes(name));
  }

  it('with the Bots experiment off, an Orchestrator terminal launches and answers exactly as before', async () => {
    mockBotMemory.experimentOn = false;
    const { route, systemPrompt } = await launchBotChat();

    expect(systemPrompt).toBe(
      [
        APP_ADVISOR_SYSTEM_PROMPT,
        chatAddressPrompt({
          botId: APP_ADVISOR_BOT_ID,
          taskId: BOT.worktreeId,
          chatId,
        }),
      ].join('\n\n'),
    );
    expect(route).not.toHaveProperty('appAdvisorMemoryTools');
    expect(listedMemoryTools(route)).toEqual([]);

    typed(true);
    await expect(hook(route, 'UserPromptSubmit')).resolves.toBeUndefined();
    expect(mockPrepareBotMemoryContext).not.toHaveBeenCalled();
    expect(memoryCallsAdmitted()).toBe(false);
  });

  it('a session started with Bots on gets the memory paragraph and the three tools, and a turn the person typed here gets the memory block', async () => {
    const { route, systemPrompt } = await launchBotChat();

    expect(systemPrompt).toBe(
      [
        APP_ADVISOR_SYSTEM_PROMPT,
        BOT_MEMORY_PROMPT,
        chatAddressPrompt({
          botId: APP_ADVISOR_BOT_ID,
          taskId: BOT.worktreeId,
          chatId,
        }),
      ].join('\n\n'),
    );
    expect(route.appAdvisorMemoryTools).toEqual({ provider: 'claude' });
    expect(listedMemoryTools(route)).toEqual(MEMORY_TOOLS);

    // The composer pastes the prompt, then presses Enter.
    typed(true);
    typed(true);
    await expect(hook(route, 'UserPromptSubmit')).resolves.toEqual(
      memoryBlockAnswer,
    );
    expect(mockPrepareBotMemoryContext).toHaveBeenCalledWith({
      userText: 'remember that I deploy on Fridays',
      ...BOT,
    });
    expect(memoryCallsAdmitted()).toBe(true);

    await hook(route, 'Stop');
    expect(memoryCallsAdmitted()).toBe(false);
  });

  it('memory off at session start gives the memory-off paragraph', async () => {
    mockBotMemory.localMemoryOn = false;
    const { route, systemPrompt } = await launchBotChat();

    expect(systemPrompt).toBe(
      [
        APP_ADVISOR_SYSTEM_PROMPT,
        BOT_MEMORY_OFF_PROMPT,
        chatAddressPrompt({
          botId: APP_ADVISOR_BOT_ID,
          taskId: BOT.worktreeId,
          chatId,
        }),
      ].join('\n\n'),
    );
    expect(listedMemoryTools(route)).toEqual(MEMORY_TOOLS);
  });

  it('a prompt not provably typed by the person here gets no block, and memory calls refuse', async () => {
    const { route } = await launchBotChat();
    const notThePerson = async (): Promise<void> => {
      await expect(hook(route, 'UserPromptSubmit')).resolves.toBeUndefined();
      expect(memoryCallsAdmitted()).toBe(false);
      await hook(route, 'Stop');
    };

    // A Portal, paired-viewer or bridge write, or another window's.
    typed(true);
    typed(false);
    await notThePerson();
    // Input written after that prompt's Enter may land in the next prompt.
    typed(true);
    await notThePerson();
    // The person's own prompt again.
    typed(true);
    await expect(hook(route, 'UserPromptSubmit')).resolves.toEqual(
      memoryBlockAnswer,
    );
    expect(memoryCallsAdmitted()).toBe(true);
    await hook(route, 'Stop');

    // An agent send, automation, hook, watcher, answer or delegate input
    // carries main's input marker, even when this window wrote it.
    typed(true);
    await expect(
      hook(
        route,
        'UserPromptSubmit',
        terminalPresentationPrompt('Watcher fired', 'input-1'),
      ),
    ).resolves.toBeUndefined();
    expect(memoryCallsAdmitted()).toBe(false);
    await hook(route, 'Stop');

    // No recorded input at all (after a restart, or unknown).
    await notThePerson();
    expect(mockPrepareBotMemoryContext).toHaveBeenCalledTimes(1);
  });

  it('an initial prompt counts as the person’s only when the launch came from this computer’s own window', async () => {
    const remote = await launchBotChat({ initialPrompt: 'hello' });
    await expect(
      hook(remote.route, 'UserPromptSubmit', 'hello'),
    ).resolves.toBeUndefined();
    expect(memoryCallsAdmitted()).toBe(false);
    await shutdownServices([remote.service]);
    services.delete(remote.service);

    chatCount += 1;
    chatId = `bot-chat-${chatCount}`;
    const local = await launchBotChat({
      initialPrompt: 'hello',
      fromLocalPersonWindow: true,
    });
    await expect(
      hook(local.route, 'UserPromptSubmit', 'hello'),
    ).resolves.toEqual(memoryBlockAnswer);
    expect(memoryCallsAdmitted()).toBe(true);
  });

  it('a steered input that is not the person’s withdraws the turn’s memory, and a steered input never grants it', async () => {
    const { route } = await launchBotChat();
    typed(true);
    await expect(hook(route, 'UserPromptSubmit')).resolves.toEqual(
      memoryBlockAnswer,
    );
    expect(memoryCallsAdmitted()).toBe(true);

    // Typed into the running turn from a Portal or paired viewer.
    typed(false);
    await expect(
      hook(route, 'UserPromptSubmit', 'also this'),
    ).resolves.toBeUndefined();
    expect(memoryCallsAdmitted()).toBe(false);
    typed(true);
    await hook(route, 'UserPromptSubmit', 'and this');
    expect(memoryCallsAdmitted()).toBe(false);
    await hook(route, 'Stop');

    // A turn the person did not start stays without memory when they steer.
    typed(false);
    await hook(route, 'UserPromptSubmit');
    await hook(route, 'Stop');
    typed(false);
    await hook(route, 'UserPromptSubmit');
    typed(true);
    await expect(
      hook(route, 'UserPromptSubmit', 'steer'),
    ).resolves.toBeUndefined();
    expect(memoryCallsAdmitted()).toBe(false);
  });

  /**
   * A deferred-tools reload relaunches the terminal with main's continuation
   * prompt, which the relaunched CLI submits, then the turn ends.
   */
  async function reloadAndFinishTurn(): Promise<CanopyWorktreeSessionRoute> {
    const resume = getRegisteredResumeHandler({ ...BOT, chatId });
    if (!resume) throw new Error('No resume handler');
    await resume({
      scope: { ...BOT, chatId },
      requestId: 'reload-1',
      toolCallId: 'tool-1',
      userMessageId: 'user-1',
      continuationText: 'Continue.',
      enabledResources: [],
      signal: new AbortController().signal,
    });
    const route = mockRegisterCanopyWorktreeSessionRoute.mock.calls.at(-1)?.[0];
    if (!route) throw new Error('No relaunched route');
    await expect(
      hook(route, 'UserPromptSubmit', 'Continue.'),
    ).resolves.toBeUndefined();
    return route;
  }

  it('a deferred-tools reload keeps who started the turn, so the person’s next prompt here gets the block', async () => {
    const { route } = await launchBotChat();
    typed(true);
    await expect(hook(route, 'UserPromptSubmit')).resolves.toEqual(
      memoryBlockAnswer,
    );

    const relaunched = await reloadAndFinishTurn();
    expect(memoryCallsAdmitted()).toBe(true);
    await hook(relaunched, 'Stop');
    expect(memoryCallsAdmitted()).toBe(false);

    typed(true);
    await expect(
      hook(relaunched, 'UserPromptSubmit', 'what do I deploy on Fridays'),
    ).resolves.toEqual(memoryBlockAnswer);
    expect(memoryCallsAdmitted()).toBe(true);
  });

  it('a deferred-tools reload after input that was not the person’s keeps that input’s protection', async () => {
    const { route } = await launchBotChat();
    typed(false);
    await expect(hook(route, 'UserPromptSubmit')).resolves.toBeUndefined();

    const relaunched = await reloadAndFinishTurn();
    expect(memoryCallsAdmitted()).toBe(false);
    await hook(relaunched, 'Stop');

    // As without the reload: input written after that prompt's Enter may
    // land in the next prompt, so the next prompt is not the person's.
    typed(true);
    await expect(
      hook(relaunched, 'UserPromptSubmit', 'next'),
    ).resolves.toBeUndefined();
    expect(memoryCallsAdmitted()).toBe(false);
    await hook(relaunched, 'Stop');

    typed(true);
    await expect(hook(relaunched, 'UserPromptSubmit')).resolves.toEqual(
      memoryBlockAnswer,
    );
  });

  it('an interrupt or the terminal exiting ends the turn’s memory', async () => {
    const { service, route } = await launchBotChat();
    typed(true);
    await hook(route, 'UserPromptSubmit');
    expect(memoryCallsAdmitted()).toBe(true);
    await service.interrupt({ ...BOT, chatId });
    expect(memoryCallsAdmitted()).toBe(false);

    typed(true);
    await hook(route, 'UserPromptSubmit');
    expect(memoryCallsAdmitted()).toBe(true);
    mockEngine.emitEvent({
      type: 'exit',
      payload: {
        ...BOT,
        terminalId: 'terminal-1',
        kind: 'claude-code',
        exitCode: 0,
        signal: null,
      },
    });
    await flushTerminalEventTasks();
    expect(memoryCallsAdmitted()).toBe(false);
  });
});
