/**
 * One-window `chat.create_tab` (CAN-7907) driven end-to-end through the real
 * `chat:command` IPC handler (`registerChatStateHandlers`), `core.chat.create`
 * (`createDesktopRuntime` + `ChatCommandKeyFingerprints`), `ChatStateService`
 * over a real V2 repository, and the real `resolveLaneAwareDefaultSelection`.
 *
 * Pins the CAN-7907 invariants:
 * 1. A one-window create gets this computer's defaults (model, provider
 *    settings, deferred-tools default and billing seed) while keeping the
 *    controller's tabId, model and planMode; local creates stay unchanged.
 * 2. A bare inheriting Agent ID is pinned to the admitted route while keeping
 *    the resolved billing lane (including AI Credits when native auth is
 *    unavailable) and omitting `defaultStampModel`; the idempotency
 *    fingerprint stays bound to the controller's original request.
 * 3. A retried AI Credits create with the same command ID returns the saved
 *    receipt instead of conflicting on a fresh `activatedAt`, while reusing
 *    the command ID with different controller parameters conflicts both
 *    in-process and across a real disk-backed restart.
 * 4. A create refused at the commit guard (`canCommitCreate`), model preflight
 *    (unavailable explicit model, disconnected Antigravity/Cursor runtime,
 *    gateway requirement, policy block, no dispatchable model), or unreadable
 *    preferences saves no tab, no receipt and no preferences (no recovery
 *    writes, no remembered billing lane).
 * 5. Remembered lane persistence runs only after commit, orders scoped and
 *    scalar writes against committed versions (so unrelated preflights never
 *    drop a committed create's lane, a newer chat write keeps the scalar while
 *    letting worktree persist its scope, and a newer worktree write is never
 *    overwritten by an older create).
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  IPC_CHANNELS,
  getExecutionHarnessForModel,
  getProviderForModel,
  toOllamaModelId,
  type ChatCommandResult,
  type ModelDefaultsByProvider,
  type AgentProviderType,
  type ModelHarness,
  type ChatStateChangedEvent,
  type PersistedChatMessage,
  type PersistedChatTab,
  type ChatStateChange,
  type PersistedPendingQuestion,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  hasHydratedGatewayCatalog,
  initAgentModels,
  initAiGatewayModels,
  initClaudeModels,
  initCodexModels,
  initOllamaModels,
  resetGatewayCatalogHydrationForTests,
} from '@canopy/execution-engine/model-catalog';
import {
  AGENT_DEFAULT_BASE_MODEL,
  type AgentModelDefinition,
} from '@canopy/execution-engine/types/agent-models';
import { applyModelRegistrySnapshot } from '@canopy/execution-engine/builtin-actions/_lib/model-registry';
import { buildModelRegistrySnapshot } from '@canopy/execution-engine/node/pipelines/executor/model-registry-snapshot';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { IpcMainInvokeEvent } from 'electron';

type RegisteredIpcHandler = (
  event: IpcMainInvokeEvent,
  ...args: unknown[]
) => unknown;

const registeredHandlers = new Map<string, RegisteredIpcHandler>();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: RegisteredIpcHandler,
  ): void => {
    registeredHandlers.set(channel, handler);
  },
}));

// A hook into the answer's commit transaction: settlement asks whether the
// question's request was cancelled while it builds the commit's events,
// after every check before the transaction and before it publishes.
const mockAnswerStaging: { onStage: (() => void) | undefined } = {
  onStage: undefined,
};
jest.mock('../../mcp/pending-requests', () => {
  const actual = jest.requireActual<typeof PendingRequests>(
    '../../mcp/pending-requests',
  );
  return {
    ...actual,
    isAskUserRequestCancelled: (requestId: string): boolean => {
      const onStage = mockAnswerStaging.onStage;
      mockAnswerStaging.onStage = undefined;
      onStage?.();
      return actual.isAskUserRequestCancelled(requestId);
    },
  };
});

const oneWindowSenders = new Set<number>();
const commitGuardBySender = new Map<number, () => boolean>();
jest.mock('../host/bridge-window', () => ({
  remoteBridgeIsOneWindow: (sender: { id: number }): boolean =>
    oneWindowSenders.has(sender.id),
  remoteBridgeCommitGuard: (sender: {
    id: number;
  }): (() => boolean) | undefined => commitGuardBySender.get(sender.id),
  remoteBridgeWindows: (): unknown[] => [],
  resolveRemoteBridgeSender: (): null => null,
}));

interface PreferencesReadResult {
  preferences: PreferencesData;
  authority: 'ok' | 'absent' | 'unreadable';
}

const mockReadPreferencesFile = jest.fn<Promise<PreferencesData>, []>();
const mockReadPreferencesFileDetailed = jest.fn<
  Promise<PreferencesReadResult>,
  []
>();
const mockUpdatePreferencesFile = jest.fn<
  Promise<PreferencesData>,
  [(current: PreferencesData) => Partial<PreferencesData>]
>();
jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<PreferencesData> =>
    mockReadPreferencesFile(),
  readPreferencesFileDetailed: (): Promise<PreferencesReadResult> =>
    mockReadPreferencesFileDetailed(),
  updatePreferencesFile: (
    updater: (current: PreferencesData) => Partial<PreferencesData>,
  ): Promise<PreferencesData> => mockUpdatePreferencesFile(updater),
}));

const INHERITING_AGENT_ID = 'agent_model_inherit_default';
const INHERITING_AGENT_DEF: AgentModelDefinition = {
  id: INHERITING_AGENT_ID,
  name: 'Inherit Default Agent',
  baseModel: AGENT_DEFAULT_BASE_MODEL,
  instructions: '',
  pluginSelections: {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

jest.mock('../../agents/agent-model-store', () => ({
  getAgentModel: (id: string): Promise<AgentModelDefinition | null> =>
    Promise.resolve(id === INHERITING_AGENT_ID ? INHERITING_AGENT_DEF : null),
}));

jest.mock('../../organization-capabilities/agent-gate', () => ({
  organizationAgentGateAllows: (): Promise<boolean> => Promise.resolve(true),
}));

const registeredWorkspaces = new Map<
  string,
  'single-repo' | 'multi-repo' | 'cowork'
>();
const registeredWorktrees = new Map<string, Set<string>>();
const registeredWorkEntries = new Map<string, Set<string>>();

const mockIsCoworkWorkspace = jest.fn<boolean, [string]>(
  (projectId) => registeredWorkspaces.get(projectId) === 'cowork',
);
jest.mock('../../lib/workspace-registry', () => ({
  isCoworkWorkspace: (projectId: string): boolean =>
    mockIsCoworkWorkspace(projectId),
  getWorkspaceType: (
    projectId: string,
  ): 'single-repo' | 'multi-repo' | 'cowork' | null =>
    registeredWorkspaces.get(projectId) ?? null,
}));
jest.mock('../../lib/sidebar-items', () => ({
  readWorkspaceIndexEntryDetailed: (
    workspaceId: string,
  ): Promise<{
    entry: { id: string; type: string };
    storedFields: Record<string, unknown>;
  } | null> => {
    const type = registeredWorkspaces.get(workspaceId);
    return Promise.resolve(
      type ? { entry: { id: workspaceId, type }, storedFields: {} } : null,
    );
  },
}));
jest.mock('../../lib/workspace-persistence', () => ({
  readWorkspaceWorktreesDetailed: (
    workspaceId: string,
  ): Promise<{
    worktrees: Array<{ uuid: string; displayName: string }>;
    authority: 'ok';
  }> => {
    const ids = registeredWorktrees.get(workspaceId);
    return Promise.resolve({
      worktrees: ids
        ? Array.from(ids, (uuid) => ({ uuid, displayName: `name-of-${uuid}` }))
        : [],
      authority: 'ok',
    });
  },
  isWorkspaceWorktreeRecentlyRemoved: (): boolean => false,
}));
jest.mock('../../lib/cowork-work-entries-file', () => ({
  readWorkEntriesFile: (
    workspaceId: string,
  ): Promise<{
    version: 1;
    entries: Array<{ id: string; createdAt: string }>;
  }> => {
    const ids = registeredWorkEntries.get(workspaceId);
    return Promise.resolve({
      version: 1,
      entries: ids
        ? Array.from(ids, (id) => ({
            id,
            createdAt: '2026-01-01T00:00:00.000Z',
          }))
        : [],
    });
  },
}));

const mockModelBlocked = jest.fn<Promise<boolean>, [string, unknown]>(() =>
  Promise.resolve(false),
);
const mockPolicyActive = jest.fn<Promise<boolean>, [unknown]>(() =>
  Promise.resolve(false),
);
jest.mock('../../lib/model-policy-state', () => ({
  isModelBlockedByStoredPolicy: (
    model: string,
    owner?: unknown,
  ): Promise<boolean> => mockModelBlocked(model, owner),
  isModelBlockedByCurrentPolicy: (): boolean => false,
  isOrgModelPolicyActiveForStoredAccount: (owner?: unknown): Promise<boolean> =>
    mockPolicyActive(owner),
  isStoredModelPolicyReadDegraded: (): boolean => false,
}));

const mockCursorAvailable = jest.fn<
  Promise<boolean>,
  [{ allowPreferenceRecovery?: boolean }?]
>(() => Promise.resolve(true));
jest.mock('../../cursor/runtime-availability', () => ({
  isCursorRuntimeAvailable: (options?: {
    allowPreferenceRecovery?: boolean;
  }): Promise<boolean> => mockCursorAvailable(options),
}));
jest.mock('../../copilot/runtime-availability', () => ({
  isCopilotRuntimeAvailable: (): Promise<boolean> => Promise.resolve(true),
}));
jest.mock('../../opencode/runtime-availability', () => ({
  isOpenCodeRuntimeAvailable: (): Promise<boolean> => Promise.resolve(true),
}));

const mockAntigravityEnabled = jest.fn<Promise<boolean>, []>(() =>
  Promise.resolve(true),
);
const mockAntigravityRuntimeInstalled = jest.fn<Promise<boolean>, []>(() =>
  Promise.resolve(true),
);
jest.mock('../../antigravity/connection', () => ({
  isAntigravityConnectionEnabled: (): Promise<boolean> =>
    mockAntigravityEnabled(),
  antigravityRuntimeStatus: async (): Promise<{ installed: boolean }> => ({
    installed: await mockAntigravityRuntimeInstalled(),
  }),
}));

const mockNativeAuth: {
  claude: boolean | undefined;
  codex: boolean | undefined;
} = { claude: false, codex: false };
const mockNativeAuthCheck = jest.fn<Promise<boolean>, ['claude' | 'codex']>(
  (provider) => Promise.resolve(mockNativeAuth[provider] === true),
);
jest.mock('../../auth/provider-auth-state', () => ({
  isProviderNativelyAuthenticatedForRouting: (
    provider: 'claude' | 'codex',
  ): Promise<boolean> => mockNativeAuthCheck(provider),
  peekProviderNativeAuthAvailability: (): {
    claude: boolean | undefined;
    codex: boolean | undefined;
  } => ({ ...mockNativeAuth }),
  peekFreshProviderNativeAuthAvailability: (): {
    claude: boolean | undefined;
    codex: boolean | undefined;
  } => ({ ...mockNativeAuth }),
  peekClaudeAuthInconclusiveWithoutSignIn: (): boolean => false,
}));

const mockCreditsContext = jest.fn(() =>
  Promise.resolve({
    context: {
      creditsEligibilityKnown: true,
      creditsEligible: true,
    },
    degraded: false,
  }),
);
jest.mock('../../agents/ai-credits-routing', () => ({
  getAiCreditsRoutingContextWithStatus: (): Promise<unknown> =>
    mockCreditsContext(),
  hasUserSuppliedProviderCredential: (): boolean => false,
}));

jest.mock('../../agents/work-owner', () => ({
  resolveAiCreditsScopeOwner: (): Promise<{ kind: 'personal' }> =>
    Promise.resolve({ kind: 'personal' }),
  resolveInvocationWorkOwner: (): Promise<undefined> =>
    Promise.resolve(undefined),
  resolveNavigationWorkOwner: (): Promise<undefined> =>
    Promise.resolve(undefined),
  resolveSessionWorkOwner: (): Promise<undefined> => Promise.resolve(undefined),
}));

jest.mock('../../lib/canopy-cloud-account-store', () => ({
  loadCanopyCloudAccount: (): Promise<null> => Promise.resolve(null),
  // Recovery (CAN-7866) loads the terminal session service, whose modules
  // follow the signed-in account; none is signed in here.
  peekCanopyCloudAccount: (): null => null,
  peekCanopyCloudAccountId: (): null => null,
  subscribeCanopyCloudAccountChanges: (): (() => void) => () => undefined,
  subscribeCanopyCloudAccountConfirmations: (): (() => void) => () => undefined,
}));

jest.mock('../../canopy-cloud/model-library-access', () => ({
  modelLibraryAccountKey: (): string => 'local',
  readRetainedModelLibraryAccess: (): undefined => undefined,
}));

type GatewayRouteCheck =
  | { ok: true; orgRoute: boolean }
  | { ok: false; message: string };
const mockCheckModelGatewayRoute = jest.fn<
  Promise<GatewayRouteCheck>,
  [string | undefined, unknown]
>(() => Promise.resolve({ ok: true, orgRoute: false }));
jest.mock('../../lib/model-gateway-state', () => ({
  checkModelGatewayRoute: (
    modelId: string | undefined,
    owner?: unknown,
  ): Promise<GatewayRouteCheck> => mockCheckModelGatewayRoute(modelId, owner),
  getCurrentModelGatewayIndex: (): { gateways: unknown[] } => ({
    gateways: [],
  }),
  getModelGatewayRequirementForOwner: (): Promise<{
    kind: 'unrestricted';
  }> => Promise.resolve({ kind: 'unrestricted' }),
}));

jest.mock('../../lib/model-gateway-credential-store', () => ({
  hasUsableModelGatewayCredential: (): Promise<boolean> =>
    Promise.resolve(false),
}));

let mockAccountProxyFlagEnabled = false;
jest.mock('../../account-proxy/feature-flag', () => ({
  isAccountProxyFlagEnabled: (): boolean => mockAccountProxyFlagEnabled,
  isAccountProxyFlagSettled: (): boolean => true,
}));
const mockAccountProxyCredentials = jest.fn<
  Promise<{
    managementKey: string;
    clientKey: string | null;
    keyRejection: null;
  } | null>,
  [string]
>(() => Promise.resolve(null));
const mockSaveAccountProxyCredentials = jest.fn<
  Promise<void>,
  [string, { managementKey: string; clientKey: string | null }]
>(() => Promise.resolve());
const mockMarkAccountProxyKeyRejected = jest.fn<Promise<void>, unknown[]>(() =>
  Promise.resolve(),
);
jest.mock('../../lib/account-proxy-credential-store', () => ({
  AccountProxyStorageUnavailableError: class AccountProxyStorageUnavailableError extends Error {},
  deleteAccountProxyCredentials: (): Promise<void> => Promise.resolve(),
  loadAccountProxyCredentials: (connectionId: string): Promise<unknown> =>
    mockAccountProxyCredentials(connectionId),
  markAccountProxyKeyRejected: (...args: unknown[]): Promise<void> =>
    mockMarkAccountProxyKeyRejected(...args),
  saveAccountProxyCredentials: (
    connectionId: string,
    creds: { managementKey: string; clientKey: string | null },
  ): Promise<void> => mockSaveAccountProxyCredentials(connectionId, creds),
}));
interface MockProxyManagementRequest {
  baseUrl: string;
  managementKey: unknown;
  method?: string;
  path: string;
  body?: unknown;
}
const mockAccountProxyManagement = jest.fn<
  Promise<{ body: unknown }>,
  [MockProxyManagementRequest]
>(() => Promise.resolve({ body: {} }));
jest.mock('../../account-proxy/management-client', () => ({
  AccountProxyManagementError: class AccountProxyManagementError extends Error {
    code: string;
    constructor(code: string) {
      super(code);
      this.code = code;
    }
  },
  requestAccountProxyManagement: (
    request: MockProxyManagementRequest,
  ): Promise<{ body: unknown }> => mockAccountProxyManagement(request),
}));
jest.mock('../../lib/window-send', () => ({
  sendToAllWindows: (): void => undefined,
}));
jest.mock('../../lib/open-external', () => ({
  openExternalGuarded: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../../lib/secure-storage-policy', () => ({
  getSecureStorageFailure: (): null => null,
}));

jest.mock('../../model-routing/codex-account-models', () => ({
  peekCodexAccountModelIds: (): null => null,
  readCodexSpeedCatalog: (): Promise<undefined> => Promise.resolve(undefined),
}));

jest.mock('../../lib/web-contents-send', () => ({
  addRendererDeliveryBarrier: (): (() => void) => () => undefined,
  sendToWebContents: (): void => undefined,
  setRendererDeliveryFilter: (): (() => void) => () => undefined,
}));

import { REMOTE_PROTOCOL_VERSION, type HelloResult } from '../remote-protocol';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import {
  createOneWindowSessionPolicy,
  oneWindowHostCapabilities,
} from '../client/one-window-session-policy';
import {
  registerChatStateHandlers,
  setChatStateCommandPort,
} from '../../ipc/chat-state';
import { AccountProxyManagementError } from '../../account-proxy/management-client';
import { previewAccountProxySessionRoute } from '../../account-proxy/routing';
import { getAccountProxyStatus } from '../../account-proxy/service';
import {
  ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
  remoteCreateTabModelRefusal,
} from '../host/remote-chat-create';
import {
  REMOTE_AUTO_PROVIDER_REFUSAL,
  REMOTE_SPEED_PROVIDER_REFUSAL,
  REMOTE_TERMINAL_MODES_REFUSAL,
} from '../../lib/remote-chat-settings';
import { setCoreChatSettingsHost } from '../../canopy-runtime/core-chat-command-adapter';
import { createCoreChatSettingsHost } from '../../services/chat-settings-host';
import { getClaudeTerminalSessionService } from '../../integration/claude-terminal-session-service';
import {
  captureDeferredDefaultLaneVersion,
  rememberResolvedDefaultLane,
  resolveLaneAwareDefaultSelection,
} from '../../lib/default-model-lane-resolver';
import { ChatStateService } from '../../services/chat-state-service';
import { ChatStateV2Repository } from '../../services/chat-state-v2-repository';
import { createPendingRequest } from '../../mcp/pending-requests';
import type * as PendingRequests from '../../mcp/pending-requests';
import { resetDesktopChatWaitsForTest } from '../../chat-waits/desktop-chat-waits';
import { oneWindowInvocationAllowed } from '@canopy/protocol/remote-control/channels';
import {
  CHAT_MARKER_RAISE_REASONS,
  type ChatMarkerRaiseReason,
} from '../../services/chat-markers';
import {
  observeTurn,
  turnEnded,
  turnStarted,
} from '../../__tests__/helpers/turn-lifecycle-events';
import { reopenAsyncQuestionMutations } from '../../services/async-question-reopen';
import { projectChatStateChanges } from '../../services/chat-state-projection';
import { isStreamedChatStateEvent } from '@canopy/desktop-shared/lib/chat-state-cadence';

function makeModelDefaults(): ModelDefaultsByProvider {
  return {
    claude: { model: DEFAULT_CLAUDE_MODEL, thinkingLevel: 'medium' },
    codex: { model: DEFAULT_CODEX_MODEL, thinkingLevel: 'medium' },
    ollama: null,
    aiCredits: { model: DEFAULT_CLAUDE_MODEL, thinkingLevel: 'medium' },
  };
}

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const ONE_WINDOW_SENDER_ID = 41;
const LOCAL_SENDER_ID = 99;

function makePreferences(
  overrides: Partial<PreferencesData> = {},
): PreferencesData {
  return {
    defaultChatProvider: 'claude',
    defaultWorktreeProvider: 'claude',
    defaultChatModelByProvider: makeModelDefaults(),
    defaultWorktreeModelByProvider: makeModelDefaults(),
    deferredToolsWorktreeChatsEnabled: false,
    deferredToolsStandaloneChatsEnabled: false,
    lastChatBillingFramework: 'subscription',
    ...overrides,
  } as PreferencesData;
}

function makeEvent(senderId: number): IpcMainInvokeEvent {
  return {
    sender: {
      id: senderId,
      isDestroyed: (): boolean => false,
      once: (): void => undefined,
    },
    senderFrame: null,
  } as unknown as IpcMainInvokeEvent;
}

const CALLER: CanopyCallerDescriptor = {
  principalId: 'remote-device:controller-1',
  clientInstanceId: 'one-window:controller-1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

function commandEnvelope(
  commandId: string,
  command: Record<string, unknown>,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    commandId,
    ...SCOPE,
    command,
  };
}

const mockApprovePlanReview = jest.fn(
  (): Promise<boolean> => Promise.resolve(true),
);

function createDiskBackedChatState(storageDir: string): {
  service: ChatStateService;
  repository: ChatStateV2Repository;
  dispose: () => Promise<void>;
} {
  const repository = new ChatStateV2Repository({
    resolvePaths: (
      scope,
    ): { tabs: string; archives: string; journal: string } => {
      const prefix = join(
        storageDir,
        `${scope.projectId}--${scope.worktreeId}`,
      );
      return {
        tabs: `${prefix}-chats.json`,
        archives: `${prefix}-archives.json`,
        journal: `${prefix}-journal.jsonl`,
      };
    },
  });
  let ids = 0;
  const service = new ChatStateService({
    repository,
    now: (): number => 1_786_104_000_000,
    createId: (): string => `event-${(ids += 1)}`,
    dispatch: (): Promise<void> => Promise.resolve(),
    onInputPickup: (): Promise<void> => Promise.resolve(),
    authorizeSend: (): Promise<void> => Promise.resolve(),
    approvePlanReview: (): Promise<boolean> => mockApprovePlanReview(),
    withPlanReviewRevision: async <T>(
      _request: unknown,
      commit: () => Promise<T>,
    ): Promise<{ accepted: true; result: T }> => ({
      accepted: true,
      result: await commit(),
    }),
    cleanupSession: (): Promise<void> => Promise.resolve(),
    recordDiagnostic: (): void => undefined,
  });
  return {
    service,
    repository,
    dispose: async (): Promise<void> => {
      await repository.drainAll();
    },
  };
}

describe("one-window session's new chat (CAN-7907)", () => {
  let previousCatalog: ReturnType<typeof buildModelRegistrySnapshot>;
  let hadGatewayCatalog = false;

  beforeAll(() => {
    previousCatalog = buildModelRegistrySnapshot();
    hadGatewayCatalog = hasHydratedGatewayCatalog();
    initClaudeModels([
      {
        id: DEFAULT_CLAUDE_MODEL,
        label: 'Claude Default',
        description: 'Default Claude model',
      },
    ]);
    initCodexModels([
      {
        id: DEFAULT_CODEX_MODEL,
        label: 'Codex Default',
        description: 'Default Codex model',
      },
    ]);
    initAiGatewayModels(
      [],
      [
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
          modelId: DEFAULT_CODEX_MODEL,
          gatewayId: `openai/${DEFAULT_CODEX_MODEL}`,
          family: 'openai',
          recommendedHarness: 'codex',
          gatewayOnly: false,
          contextWindow: 200_000,
          supportsPromptCaching: true,
          supportedThinkingLevels: ['off', 'medium', 'high'],
          toolSchemaProfile: 'standard',
        },
      ],
    );
    initAgentModels([{ ...INHERITING_AGENT_DEF, available: true }]);
  });

  afterAll(() => {
    applyModelRegistrySnapshot(previousCatalog);
    if (!hadGatewayCatalog) resetGatewayCatalogHydrationForTests();
    initAgentModels([]);
  });

  let storageDir: string | undefined;
  let activeState:
    | {
        service: ChatStateService;
        repository: ChatStateV2Repository;
        dispose: () => Promise<void>;
      }
    | undefined;
  let unregister: (() => void) | undefined;
  const service = (): ChatStateService => {
    if (!activeState) throw new Error('chat state not initialized');
    return activeState.service;
  };
  const repository = (): ChatStateV2Repository => {
    if (!activeState) throw new Error('chat state not initialized');
    return activeState.repository;
  };
  let chatCommandHandler: (
    event: IpcMainInvokeEvent,
    value: unknown,
  ) => Promise<ChatCommandResult>;
  let currentPreferences: PreferencesData;

  const mountFromDisk = async (): Promise<void> => {
    unregister?.();
    unregister = undefined;
    registeredHandlers.clear();
    if (activeState) {
      await activeState.dispose();
      activeState = undefined;
    }
    if (!storageDir) throw new Error('storageDir not initialized');
    const mounted = createDiskBackedChatState(storageDir);
    activeState = mounted;
    setChatStateCommandPort(mounted.service);
    const runtime = createDesktopRuntime({
      chatCommandPort: mounted.service,
      getChatStatePort: () => mounted.service,
    });
    unregister = registerChatStateHandlers(activeState.service, () => [], {
      dispatcher: runtime,
      resolveCaller: () => CALLER,
    });
    const handler = registeredHandlers.get(IPC_CHANNELS.chatCommand);
    if (!handler) throw new Error('chat:command handler not registered');
    chatCommandHandler = handler as typeof chatCommandHandler;
  };

  beforeEach(async () => {
    registeredHandlers.clear();
    oneWindowSenders.clear();
    commitGuardBySender.clear();
    registeredWorkspaces.clear();
    registeredWorktrees.clear();
    registeredWorkEntries.clear();
    registeredWorkspaces.set(SCOPE.projectId, 'single-repo');
    registeredWorktrees.set(SCOPE.projectId, new Set([SCOPE.worktreeId]));
    registeredWorkspaces.set('cowork-1', 'cowork');
    registeredWorkEntries.set('cowork-1', new Set(['entry-1']));
    mockReadPreferencesFile.mockReset();
    mockReadPreferencesFileDetailed.mockReset();
    mockUpdatePreferencesFile.mockReset();
    mockIsCoworkWorkspace
      .mockReset()
      .mockImplementation(
        (projectId) => registeredWorkspaces.get(projectId) === 'cowork',
      );
    mockModelBlocked.mockReset().mockResolvedValue(false);
    mockPolicyActive.mockReset().mockResolvedValue(false);
    mockCursorAvailable.mockReset().mockResolvedValue(true);
    mockAntigravityEnabled.mockReset().mockResolvedValue(true);
    mockAntigravityRuntimeInstalled.mockReset().mockResolvedValue(true);
    mockCheckModelGatewayRoute
      .mockReset()
      .mockResolvedValue({ ok: true, orgRoute: false });
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    mockNativeAuthCheck
      .mockReset()
      .mockImplementation((provider) =>
        Promise.resolve(mockNativeAuth[provider] === true),
      );
    mockAccountProxyFlagEnabled = false;
    mockAccountProxyCredentials.mockReset().mockResolvedValue(null);
    mockSaveAccountProxyCredentials.mockReset().mockResolvedValue(undefined);
    mockMarkAccountProxyKeyRejected.mockReset().mockResolvedValue(undefined);
    mockAccountProxyManagement.mockReset().mockResolvedValue({ body: {} });
    mockCreditsContext.mockReset().mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: true },
      degraded: false,
    });

    currentPreferences = makePreferences();
    mockReadPreferencesFile.mockImplementation(() =>
      Promise.resolve(structuredClone(currentPreferences)),
    );
    mockReadPreferencesFileDetailed.mockImplementation(() =>
      Promise.resolve({
        preferences: structuredClone(currentPreferences),
        authority: 'ok',
      }),
    );
    mockUpdatePreferencesFile.mockImplementation((updater) => {
      const patch = updater(structuredClone(currentPreferences));
      currentPreferences = { ...currentPreferences, ...patch };
      return Promise.resolve(structuredClone(currentPreferences));
    });

    mockApprovePlanReview
      .mockReset()
      .mockImplementation(() => Promise.resolve(true));
    storageDir = mkdtempSync(join(tmpdir(), 'canopy-one-window-create-'));
    await mountFromDisk();

    oneWindowSenders.add(ONE_WINDOW_SENDER_ID);
    commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => true);
  });

  afterEach(async () => {
    jest.useRealTimers();
    unregister?.();
    unregister = undefined;
    setChatStateCommandPort(null);
    if (activeState) {
      await activeState.dispose();
      activeState = undefined;
    }
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
      storageDir = undefined;
    }
  });

  // CAN-7877: a remote plan approval carries its controller's pairing check
  // into both the plan write and the message, like any other remote send.
  it.each(['before', 'during'] as const)(
    'refuses a remote plan approval unpaired %s its plan write, sending nothing and keeping the proposal pending',
    async (when) => {
      const REMOTE_SENDER_ID = 52;
      let connected = true;
      commitGuardBySender.set(REMOTE_SENDER_ID, () => connected);
      const chat = { ...SCOPE, chatId: 'plan-chat' };
      await chatCommandHandler(
        makeEvent(LOCAL_SENDER_ID),
        commandEnvelope('create-plan-chat', {
          type: 'chat.create_tab',
          tabId: 'plan-chat',
          providerType: 'opencode',
          model: 'opencode:fixture%2Fmodel',
        }),
      );
      await chatCommandHandler(
        makeEvent(LOCAL_SENDER_ID),
        commandEnvelope('enable-planning', {
          type: 'chat.patch_tab_settings',
          tabId: 'plan-chat',
          patch: { planMode: true },
        }),
      );
      await service().commitPlanExit({
        ...chat,
        requestId: 'proposal-request',
        source: 'opencode',
        reviewMode: 'proposal',
        planId: 'tracked-plan',
        revisionNumber: 2,
        toolInput: { source: 'opencode', plan: 'Implement the parser' },
      });
      if (when === 'before') {
        const getState = repository().getState.bind(repository());
        jest
          .spyOn(repository(), 'getState')
          .mockImplementationOnce(async (...args) => {
            connected = false;
            return getState(...args);
          });
      } else {
        mockApprovePlanReview.mockImplementation(() => {
          connected = false;
          return Promise.resolve(true);
        });
      }

      await expect(
        chatCommandHandler(
          makeEvent(REMOTE_SENDER_ID),
          commandEnvelope('remote-plan-approval', {
            type: 'chat.send_message',
            chatId: 'plan-chat',
            userMessageId: 'remote-implementation',
            text: 'Implement.',
            planReviewApproval: {
              requestId: 'proposal-request',
              planId: 'tracked-plan',
              revisionNumber: 2,
            },
          }),
        ),
      ).resolves.toMatchObject({ outcome: 'rejected' });

      expect(mockApprovePlanReview).toHaveBeenCalledTimes(
        when === 'before' ? 0 : 1,
      );
      const tab = (await service().getState(SCOPE)).tabsFile.tabs.find(
        (entry) => entry.id === 'plan-chat',
      );
      expect(tab).toMatchObject({
        planMode: true,
        pendingPlanExitRequestId: 'proposal-request',
      });
      expect(
        tab?.messages.some((message) => message.id === 'remote-implementation'),
      ).toBe(false);
      expect(
        (await service().getState(SCOPE)).runtimeByChatId['plan-chat']
          ?.activeTurn,
      ).toBeUndefined();
    },
  );

  // CAN-7865 part 2: the main window answers a chat's question on this
  // computer through its one-window session. The list admits the answer
  // under answerQuestions, and a blocking answer commits only while the
  // session's pairing holds (CAN-7877): one unpaired at entry or while its
  // commit is in flight saves nothing and resumes nothing.
  it.each(['at entry', 'while its commit is in flight'] as const)(
    'saves nothing for a one-window answer unpaired %s, leaving the question open for this computer',
    async (when) => {
      // The question's wait stays open with no window of this computer
      // attached, as it does while one is.
      resetDesktopChatWaitsForTest({ noClientMode: 'wait' });
      let connected = true;
      commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => connected);
      const chat = { ...SCOPE, chatId: 'question-chat' };
      await chatCommandHandler(
        makeEvent(LOCAL_SENDER_ID),
        commandEnvelope('create-question-chat', {
          type: 'chat.create_tab',
          tabId: 'question-chat',
          providerType: 'opencode',
          model: 'opencode:fixture%2Fmodel',
        }),
      );
      await service().upsertPendingQuestion(SCOPE, {
        requestId: 'question-1',
        chatId: 'question-chat',
        questions: [{ question: 'Pick', options: ['A', 'B'] }],
      });
      let settled: string | undefined;
      createPendingRequest('question-1', 'session-1', { scope: chat }).then(
        () => {
          settled = 'resolved';
        },
        () => {
          settled = 'rejected';
        },
      );
      const answer = (commandId: string): Record<string, unknown> =>
        commandEnvelope(commandId, {
          type: 'chat.answer_question',
          chatId: 'question-chat',
          questionId: 'question-1',
          answers: [{ question: 'Pick', selectedOptions: ['A'] }],
        });
      expect(
        oneWindowInvocationAllowed(
          IPC_CHANNELS.chatCommand,
          [answer('listed')],
          new Set(['answerQuestions']),
        ),
      ).toBe(true);
      if (when === 'at entry') {
        connected = false;
      } else {
        // Unpair inside the commit transaction, while it stages the answer
        // and before it publishes, so only the check at publication holds.
        mockAnswerStaging.onStage = (): void => {
          connected = false;
        };
      }

      await expect(
        chatCommandHandler(
          makeEvent(ONE_WINDOW_SENDER_ID),
          answer('one-window-answer'),
        ),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      await new Promise((resolve) => setImmediate(resolve));

      const pendingQuestion = async (): Promise<
        { answeredAt?: number; answers?: unknown } | undefined
      > =>
        (await service().getState(SCOPE)).tabsFile.pendingQuestions?.find(
          (question) => question.requestId === 'question-1',
        );
      expect(await pendingQuestion()).toBeDefined();
      expect((await pendingQuestion())?.answeredAt).toBeUndefined();
      expect((await pendingQuestion())?.answers).toBeUndefined();
      expect(settled).toBeUndefined();
      expect(mockAnswerStaging.onStage).toBeUndefined();

      // Paired again, the main window's answer settles it once.
      connected = true;
      await expect(
        chatCommandHandler(
          makeEvent(ONE_WINDOW_SENDER_ID),
          answer('one-window-answer-again'),
        ),
      ).resolves.toMatchObject({ outcome: 'applied' });
      await new Promise((resolve) => setImmediate(resolve));
      expect((await pendingQuestion())?.answeredAt).toBeDefined();
      expect(settled).toBe('resolved');
      resetDesktopChatWaitsForTest();
    },
  );

  // CAN-7866: the main window marks a chat on this computer read, unread or
  // seen through its one-window session. An acknowledgement names the
  // chat's marker revision it saw (`attentionVersion`), which every raise of
  // an unread or attention marker moves (`raiseMarker`), so a late one never
  // clears a marker raised after it.
  describe('read and attention acknowledgements (CAN-7866)', () => {
    const READ_CHAT = 'read-chat';
    const readTab = async (): Promise<
      | {
          unread?: boolean;
          unreadMarkedManually?: boolean;
          attentionDismissedAt?: number;
          markerRevision?: number;
          transcript?: { transcriptRevision: number };
        }
      | undefined
    > =>
      (await service().getState(SCOPE)).tabsFile.tabs.find(
        (tab) => tab.id === READ_CHAT,
      );
    const markerRevision = async (): Promise<number> =>
      (await readTab())?.markerRevision ?? 0;
    const local = (
      commandId: string,
      command: Record<string, unknown>,
    ): Promise<ChatCommandResult> =>
      chatCommandHandler(
        makeEvent(LOCAL_SENDER_ID),
        commandEnvelope(commandId, command),
      );
    const remote = (
      commandId: string,
      command: Record<string, unknown>,
    ): Promise<ChatCommandResult> =>
      chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope(commandId, command),
      );
    /** What a window saw of the chat: its marker and transcript revisions. */
    interface View {
      readonly marker: number;
      readonly transcript: number;
    }
    const view = async (): Promise<View> => {
      const tab = await readTab();
      return {
        marker: tab?.markerRevision ?? 0,
        transcript: tab?.transcript?.transcriptRevision ?? 0,
      };
    };
    const acknowledge = (
      commandId: string,
      type: 'chat.mark_read' | 'chat.dismiss_attention',
      seen: View,
    ): Promise<ChatCommandResult> =>
      remote(commandId, {
        type,
        chatId: READ_CHAT,
        attentionVersion: seen.marker,
        transcriptRevision: seen.transcript,
      });
    /** A tab write the way main's writers make one: through the reducer. */
    const patchTab = async (
      mutationId: string,
      patch: Record<string, unknown>,
    ): Promise<void> => {
      await repository().transactWith(
        SCOPE,
        () => [{ type: 'tab.metadata_patched', tabId: READ_CHAT, patch }],
        { source: 'provider', mutationId, chatIds: [READ_CHAT] },
      );
    };

    let sequence = 0;
    const lifecycle = (
      turnId: string,
      userMessageIds: string[] = [],
    ): {
      sequence: number;
      turnId: string;
      atMs: number;
      userMessageIds: string[];
    } => ({
      sequence: (sequence += 1),
      turnId,
      atMs: 1_786_104_000_000 + sequence,
      userMessageIds,
    });
    const chat = { ...SCOPE, chatId: READ_CHAT };
    const question = (id: string): PersistedPendingQuestion => ({
      requestId: `question-${id}`,
      chatId: READ_CHAT,
      delivery: 'async',
      questions: [{ question: 'Pick', options: ['A', 'B'] }],
    });

    interface RaisePoint {
      /** What comes before the raise; the window may have seen it. */
      readonly setup?: (id: string) => Promise<void>;
      readonly raise: (id: string) => Promise<void>;
    }
    /**
     * Each reason a marker is raised, with every way this computer raises
     * it. Adding a reason to `CHAT_MARKER_RAISE_REASONS` needs a row here.
     */
    /** A late reply row, as a whole-tab write or a provider event carries it. */
    const lateReply = (
      id: string,
      text = 'The late reply',
    ): PersistedChatMessage => ({
      id: `late-${id}`,
      role: 'assistant',
      timestamp: 5,
      blocks: [{ type: 'text', text }],
    });
    /** Commits the chat's whole tab with `extra` rows, as terminal sync does. */
    const wholeTabWrite = async (
      mutationId: string,
      extra: readonly PersistedChatMessage[],
    ): Promise<void> => {
      await repository().transactWith(
        SCOPE,
        (current) => {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === READ_CHAT,
          );
          if (!tab) throw new Error('Missing chat');
          const known = new Set(tab.messages.map((message) => message.id));
          return [
            {
              type: 'tab.created',
              tab: {
                ...tab,
                messages: [
                  ...tab.messages,
                  ...extra.filter((message) => !known.has(message.id)),
                ],
              },
            },
          ];
        },
        { source: 'provider', mutationId, chatIds: [READ_CHAT] },
      );
    };

    /** Replaces the chat's transcript with its rows plus `extra`, as recovery can. */
    const replaceTranscript = async (
      mutationId: string,
      extra: readonly PersistedChatMessage[],
    ): Promise<void> => {
      await repository().transactWith(
        SCOPE,
        (current) => {
          const tab = current.tabsFile.tabs.find(
            (candidate) => candidate.id === READ_CHAT,
          );
          if (!tab) throw new Error('Missing chat');
          const known = new Set(tab.messages.map((message) => message.id));
          return [
            {
              type: 'messages.replaced',
              chatId: READ_CHAT,
              messages: [
                ...tab.messages,
                ...extra.filter((message) => !known.has(message.id)),
              ],
              removedMessageIds: [],
            },
          ];
        },
        {
          source: 'provider',
          mutationId,
          chatIds: [READ_CHAT],
          fullTranscript: true,
        },
      );
    };

    const RAISES: Readonly<
      Record<ChatMarkerRaiseReason, Readonly<Record<string, RaisePoint>>>
    > = {
      output: {
        // Startup recovery can restore a visible row through a replacement.
        'a new row in a transcript replacement': {
          raise: async (id) => {
            await replaceTranscript(`replacement-${id}`, [lateReply(id)]);
          },
        },
        // Terminal sync commits a late reply through a whole-tab write.
        'a late reply in a whole-tab write': {
          raise: async (id) => {
            await wholeTabWrite(`terminal-sync-${id}`, [lateReply(id)]);
          },
        },
        // The turn's end and its unread mark committed first; the rest of
        // the reply commits after, on a chat already unread.
        'trailing output after the turn ended': {
          setup: async (id) => {
            await patchTab(`ended-${id}`, {
              turnEnds: { [id]: { outcome: 'completed', endedAt: 1 } },
            });
            await local(`unread-${id}`, {
              type: 'chat.mark_unread',
              chatId: READ_CHAT,
            });
          },
          raise: async (id) => {
            await repository().transactWith(
              SCOPE,
              () => [
                {
                  type: 'message.upserted',
                  chatId: READ_CHAT,
                  message: {
                    id: `trailing-${id}`,
                    role: 'assistant',
                    timestamp: 3,
                    blocks: [{ type: 'text', text: 'The rest of the reply' }],
                  },
                },
              ],
              {
                source: 'provider',
                mutationId: `trailing-${id}`,
                chatIds: [READ_CHAT],
              },
            );
          },
        },
      },
      unread: {
        // A new reply's mark, on a chat that is already unread.
        'a repeated mark': {
          setup: async (id) => {
            await local(`unread-before-${id}`, {
              type: 'chat.mark_unread',
              chatId: READ_CHAT,
            });
          },
          raise: async (id) => {
            await local(`unread-${id}`, {
              type: 'chat.mark_unread',
              chatId: READ_CHAT,
            });
          },
        },
      },
      attention: {
        'attention shown again': {
          setup: async (id) => {
            await local(`dismiss-${id}`, {
              type: 'chat.dismiss_attention',
              chatId: READ_CHAT,
            });
          },
          raise: async (id) => {
            await patchTab(`attention-${id}`, { attentionDismissedAt: null });
          },
        },
      },
      planReview: {
        'a plan review': {
          setup: async (id) => {
            await local(`plan-mode-${id}`, {
              type: 'chat.patch_tab_settings',
              tabId: READ_CHAT,
              patch: { planMode: true },
            });
          },
          raise: async (id) => {
            await service().commitPlanExit({
              ...chat,
              requestId: `plan-${id}`,
              source: 'opencode',
              reviewMode: 'proposal',
              planId: `tracked-plan-${id}`,
              revisionNumber: 1,
              toolInput: { source: 'opencode', plan: 'Implement the parser' },
            });
          },
        },
      },
      turnEnd: {
        "a prompt's turn": {
          setup: async (id) => {
            await local(`send-${id}`, {
              type: 'chat.send_message',
              chatId: READ_CHAT,
              userMessageId: id,
              text: 'Go',
            });
            await observeTurn(
              service(),
              turnStarted(chat, lifecycle(`turn-${id}`, [id])),
            );
          },
          raise: async (id) => {
            await observeTurn(
              service(),
              turnEnded(chat, {
                ...lifecycle(`turn-${id}`, [id]),
                outcome: 'cancelled',
              }),
            );
          },
        },
        // Turn ends are keyed by prompt id, which may match a name every
        // object inherits.
        "a prompt's turn whose id is an inherited name": {
          setup: async () => {
            await local('send-constructor', {
              type: 'chat.send_message',
              chatId: READ_CHAT,
              userMessageId: 'constructor',
              text: 'Go',
            });
            await observeTurn(
              service(),
              turnStarted(chat, lifecycle('turn-constructor', ['constructor'])),
            );
          },
          raise: async () => {
            await observeTurn(
              service(),
              turnEnded(chat, {
                ...lifecycle('turn-constructor', ['constructor']),
                outcome: 'cancelled',
              }),
            );
          },
        },
        // A prompt no provider accepted, such as one cancelled from the
        // queue or whose input failed, records its end apart from the rest.
        "an unaccepted prompt's end": {
          raise: async (id) => {
            await patchTab(`unaccepted-${id}`, {
              unacceptedTurnEnds: { [id]: 'cancelled' },
            });
          },
        },
        // Late output recovers a turn recorded as failed, under the same key.
        'a failed turn that later completed': {
          setup: async (id) => {
            await patchTab(`failed-${id}`, {
              turnEnds: { [id]: { outcome: 'failed', endedAt: 1 } },
            });
          },
          raise: async (id) => {
            await patchTab(`recovered-${id}`, {
              turnEnds: { [id]: { outcome: 'completed', endedAt: 2 } },
            });
          },
        },
        // The app restarts with a wake still running, and recovery cancels
        // it through its own settlement.
        'an autonomous turn cancelled by recovery': {
          setup: async (id) => {
            await observeTurn(
              service(),
              turnStarted(chat, lifecycle(`interrupted-${id}`)),
            );
          },
          raise: async () => {
            await mountFromDisk();
            listen();
            Object.defineProperty(service(), 'reconcileHostRuntime', {
              value: true,
            });
            await service().recoverHostRuntime(SCOPE);
          },
        },
        // A wake with no prompt records no turn end of its own.
        'an autonomous turn': {
          setup: async (id) => {
            await observeTurn(
              service(),
              turnStarted(chat, lifecycle(`wake-${id}`)),
            );
          },
          raise: async (id) => {
            await observeTurn(
              service(),
              turnEnded(chat, lifecycle(`wake-${id}`)),
            );
          },
        },
      },
      question: {
        'a new question': {
          raise: async (id) => {
            await service().upsertPendingQuestion(SCOPE, question(id));
          },
        },
        // An async question whose answer became ordinary text asks again
        // under the same request id.
        'a reopened question': {
          setup: async (id) => {
            await service().upsertPendingQuestion(SCOPE, {
              ...question(id),
              answers: [{ question: 'Pick', selectedOptions: ['A'] }],
              answeredAt: 1,
            });
          },
          // The mutations both reopen paths commit.
          raise: async (id) => {
            await repository().transactWith(
              SCOPE,
              (current) =>
                reopenAsyncQuestionMutations(
                  current.tabsFile.pendingQuestions,
                  READ_CHAT,
                  `question-${id}`,
                ),
              {
                source: 'provider',
                mutationId: `reopen-${id}`,
                chatIds: [READ_CHAT],
              },
            );
          },
        },
      },
    };
    const RAISE_POINTS = Object.entries(RAISES).flatMap(([reason, points]) =>
      Object.entries(points).map(
        ([name, point]): [string, string, RaisePoint] => [reason, name, point],
      ),
    );

    /** The marker revision the latest push for the chat carried. */
    let pushed: number | undefined;
    let unsubscribe: (() => void) | undefined;
    /** Follows the current service's pushes, also after a restart. */
    const listen = (): void => {
      unsubscribe?.();
      unsubscribe = service().subscribe((event) => {
        for (const change of event.changes) {
          if (change.type === 'tab.upserted' && change.tab.id === READ_CHAT)
            pushed = change.tab.markerRevision ?? pushed;
          else if (
            change.type === 'tab.metadata_patched' &&
            change.tabId === READ_CHAT &&
            typeof change.patch.markerRevision === 'number'
          )
            pushed = change.patch.markerRevision;
        }
      });
    };
    beforeEach(async () => {
      pushed = undefined;
      listen();
      await local('create-read-chat', {
        type: 'chat.create_tab',
        tabId: READ_CHAT,
        providerType: 'opencode',
        model: 'opencode:fixture%2Fmodel',
      });
    });
    afterEach(() => {
      unsubscribe?.();
    });

    it('has a raise for every reason a marker is raised', () => {
      expect(Object.keys(RAISES).sort()).toEqual(
        [...CHAT_MARKER_RAISE_REASONS].sort(),
      );
    });

    it.each(RAISE_POINTS)(
      'after a %s raise (%s), pushes the revision, ignores a read and an attention acknowledgement that saw the chat before it, and applies ones that saw it',
      async (_reason, _name, point) => {
        await point.setup?.('raise');
        const seen = await view();
        await point.raise('raise');
        const raised = await view();
        expect(raised.marker).toBeGreaterThan(seen.marker);
        // Other windows learn the revision from the push itself.
        expect(pushed).toBe(raised.marker);
        const before = await readTab();

        await expect(
          acknowledge('stale-read', 'chat.mark_read', seen),
        ).resolves.toMatchObject({ outcome: 'conflict' });
        await expect(
          acknowledge('stale-dismiss', 'chat.dismiss_attention', seen),
        ).resolves.toMatchObject({ outcome: 'conflict' });
        const after = await readTab();
        expect(after?.unread).toBe(before?.unread);
        expect(after?.attentionDismissedAt).toBe(before?.attentionDismissedAt);

        await expect(
          acknowledge('current-read', 'chat.mark_read', raised),
        ).resolves.toMatchObject({ outcome: 'applied' });
        await expect(
          acknowledge('current-dismiss', 'chat.dismiss_attention', raised),
        ).resolves.toMatchObject({ outcome: 'applied' });
        expect((await readTab())?.unread).not.toBe(true);
        expect((await readTab())?.attentionDismissedAt).toBeDefined();
      },
    );

    it('raises once for a turn end, however often its settlement is written again', async () => {
      await patchTab('unaccepted-first', {
        unacceptedTurnEnds: { first: 'cancelled' },
      });
      const raised = await markerRevision();
      await patchTab('unaccepted-again', {
        unacceptedTurnEnds: { first: 'cancelled' },
      });
      await patchTab('turn-end-first', {
        turnEnds: { done: { outcome: 'completed', endedAt: 1 } },
      });
      const afterTurnEnd = await markerRevision();
      expect(afterTurnEnd).toBe(raised + 1);
      await patchTab('turn-end-again', {
        turnEnds: { done: { outcome: 'completed', endedAt: 1 } },
      });
      // The same outcome, written again at another time, is no new end.
      await patchTab('turn-end-later', {
        turnEnds: { done: { outcome: 'completed', endedAt: 2 } },
      });
      expect(await markerRevision()).toBe(afterTurnEnd);
    });

    it('keeps a committed reply streamed when it carries the marker revision', async () => {
      await RAISES.unread['a repeated mark'].raise('first');
      const events: ChatStateChangedEvent[] = [];
      const stop = service().subscribe((event) => events.push(event));
      try {
        await RAISES.output['trailing output after the turn ended'].raise(
          'streamed',
        );
      } finally {
        stop();
      }
      const event = events.at(-1);
      expect(event?.changes.map((change) => change.type)).toEqual(
        expect.arrayContaining(['message.upserted', 'tab.metadata_patched']),
      );
      // Batched with the rest of the stream, not delivered on its own.
      expect(
        event !== undefined && isStreamedChatStateEvent(event, () => undefined),
      ).toBe(true);
      expect(pushed).toBe(await markerRevision());
    });

    it('adds no marker patch to a streamed commit that raised nothing', async () => {
      await RAISES.turnEnd["a prompt's turn"].setup?.('first');
      await RAISES.turnEnd["a prompt's turn"].raise('first');
      await RAISES.output['trailing output after the turn ended'].raise(
        'streamed',
      );
      const seen = await markerRevision();
      const runtime = (await service().getState(SCOPE)).runtimeByChatId[
        READ_CHAT
      ];
      expect(runtime?.turn?.endedTurnIds.length).toBeGreaterThan(0);
      if (!runtime) return;
      const events: ChatStateChangedEvent[] = [];
      const stop = service().subscribe((event) => events.push(event));
      try {
        // The same reply streaming on, beside the runtime that still lists
        // the turn that ended: neither moves the revision.
        await repository().transactWith(
          SCOPE,
          () => [
            {
              type: 'message.upserted',
              chatId: READ_CHAT,
              message: {
                id: 'trailing-streamed',
                role: 'assistant',
                timestamp: 3,
                blocks: [
                  { type: 'text', text: 'The rest of the reply, longer' },
                ],
              },
            },
            { type: 'runtime.patched', chatId: READ_CHAT, runtime },
          ],
          {
            source: 'provider',
            mutationId: 'trailing-streamed-more',
            chatIds: [READ_CHAT],
          },
        );
      } finally {
        stop();
      }
      expect(await markerRevision()).toBe(seen);
      const event = events.at(-1);
      expect(
        event?.changes.filter(
          (change) => change.type === 'tab.metadata_patched',
        ),
      ).toEqual([]);
    });

    it('classifies only a marker-only or empty metadata patch as streamed', () => {
      const classify = (patch: Partial<PersistedChatTab>): boolean =>
        isStreamedChatStateEvent(
          {
            schemaVersion: 1,
            eventId: 'cadence',
            occurredAt: '2026-01-01T00:00:00.000Z',
            projectId: SCOPE.projectId,
            worktreeId: SCOPE.worktreeId,
            baseRevision: 1,
            revision: 2,
            changes: [
              { type: 'tab.metadata_patched', tabId: READ_CHAT, patch },
            ],
          },
          () => undefined,
        );
      // A translator that drops the revision leaves nothing to show.
      expect(classify({})).toBe(true);
      expect(classify({ markerRevision: 2 })).toBe(true);
      // Every other patch is delivered at once, as before.
      expect(classify({ title: 'Renamed' })).toBe(false);
      expect(classify({ unread: true })).toBe(false);
      expect(classify({ unread: true, markerRevision: 2 })).toBe(false);
      expect(classify({ attentionDismissedAt: 1 })).toBe(false);
    });

    it('pushes the revision of every chat the commit raised, whichever change raised it', async () => {
      await RAISES.unread['a repeated mark'].raise('first');
      const state = await repository().getState(SCOPE);
      const raised = await markerRevision();
      const marker = (changes: ChatStateChange[]): ChatStateChange[] =>
        changes.filter((change) => change.type === 'tab.metadata_patched');
      // A raise behind a change that names no revision still reaches windows.
      expect(
        marker(
          projectChatStateChanges(
            [{ type: 'message.removed', chatId: READ_CHAT, messageId: 'gone' }],
            { snapshot: state, markerRaisedChatIds: [READ_CHAT] },
          ),
        ),
      ).toEqual([
        {
          type: 'tab.metadata_patched',
          tabId: READ_CHAT,
          patch: { markerRevision: raised },
        },
      ]);
      // A tab change already carrying it needs no second patch.
      expect(
        marker(
          projectChatStateChanges(
            [
              {
                type: 'tab.metadata_patched',
                tabId: READ_CHAT,
                patch: { unread: true },
              },
            ],
            { snapshot: state, markerRaisedChatIds: [READ_CHAT] },
          ),
        ),
      ).toEqual([
        {
          type: 'tab.metadata_patched',
          tabId: READ_CHAT,
          patch: { unread: true, markerRevision: raised },
        },
      ]);
      // A chat the commit didn't raise gets none.
      expect(
        marker(
          projectChatStateChanges(
            [
              {
                type: 'message.upserted',
                chatId: READ_CHAT,
                message: lateReply('streaming'),
              },
            ],
            { snapshot: state, markerRaisedChatIds: [] },
          ),
        ),
      ).toEqual([]);
    });

    it('raises once when a turn ends and its end is recorded in the same commit', async () => {
      // A real turn first, so the chat has turn state to extend.
      await RAISES.turnEnd["a prompt's turn"].setup?.('first');
      await RAISES.turnEnd["a prompt's turn"].raise('first');
      const seen = await markerRevision();
      const runtime = (await service().getState(SCOPE)).runtimeByChatId[
        READ_CHAT
      ];
      const turn = runtime?.turn;
      expect(turn).toBeDefined();
      if (!runtime || !turn) return;
      await repository().transactWith(
        SCOPE,
        () => [
          {
            type: 'runtime.patched',
            chatId: READ_CHAT,
            runtime: {
              ...runtime,
              turn: { ...turn, endedTurnIds: [...turn.endedTurnIds, 'late'] },
            },
          },
          {
            type: 'tab.metadata_patched',
            tabId: READ_CHAT,
            patch: { turnEnds: { late: { outcome: 'completed', endedAt: 5 } } },
          },
        ],
        { source: 'provider', mutationId: 'late-end', chatIds: [READ_CHAT] },
      );
      expect(await markerRevision()).toBe(seen + 1);
      await expect(
        acknowledge('one-raise', 'chat.mark_read', await view()),
      ).resolves.toMatchObject({ outcome: 'applied' });
    });

    it('raises once for a late reply, however its row is written again', async () => {
      const seen = await markerRevision();
      await wholeTabWrite('terminal-sync-first', [lateReply('first')]);
      expect(await markerRevision()).toBe(seen + 1);
      // The same whole-tab write again adds no row.
      await wholeTabWrite('terminal-sync-again', [lateReply('first')]);
      // The provider event that follows writes the same row, now committed.
      await repository().transactWith(
        SCOPE,
        () => [
          {
            type: 'message.upserted',
            chatId: READ_CHAT,
            message: lateReply('first', 'The late reply, final'),
          },
        ],
        {
          source: 'provider',
          mutationId: 'provider-event-first',
          chatIds: [READ_CHAT],
        },
      );
      expect(await markerRevision()).toBe(seen + 1);
      await expect(
        acknowledge('one-raise', 'chat.mark_read', await view()),
      ).resolves.toMatchObject({ outcome: 'applied' });
    });

    it('raises nothing for a replacement that only rewrites committed rows', async () => {
      await replaceTranscript('replacement-first', [lateReply('first')]);
      const raised = await markerRevision();
      await replaceTranscript('replacement-again', []);
      expect(await markerRevision()).toBe(raised);
    });

    it('raises nothing when the same output commit is replayed', async () => {
      const commit = (): Promise<unknown> =>
        repository().transactWith(
          SCOPE,
          () => [
            {
              type: 'message.upserted',
              chatId: READ_CHAT,
              message: {
                id: 'trailing-replayed',
                role: 'assistant',
                timestamp: 3,
                blocks: [{ type: 'text', text: 'The rest of the reply' }],
              },
            },
          ],
          {
            source: 'provider',
            mutationId: 'trailing-replayed',
            chatIds: [READ_CHAT],
          },
        );
      await commit();
      const raised = await markerRevision();
      expect(raised).toBeGreaterThan(0);
      await commit();
      expect(await markerRevision()).toBe(raised);
    });

    it('applies an acknowledgement after a write that touched neither revision, and refuses one the chat has not reached', async () => {
      await RAISES.unread['a repeated mark'].raise('first');
      const seen = await view();
      await local('retitle', {
        type: 'chat.patch_tab_settings',
        tabId: READ_CHAT,
        patch: { customTitle: 'Renamed' },
      });
      expect(await view()).toEqual(seen);
      await expect(
        acknowledge('future-read', 'chat.mark_read', {
          ...seen,
          marker: seen.marker + 1,
        }),
      ).resolves.toMatchObject({ outcome: 'conflict' });
      await expect(
        acknowledge('future-transcript', 'chat.mark_read', {
          ...seen,
          transcript: seen.transcript + 1,
        }),
      ).resolves.toMatchObject({ outcome: 'conflict' });
      await expect(
        acknowledge('read', 'chat.mark_read', seen),
      ).resolves.toMatchObject({ outcome: 'applied' });
      await expect(
        acknowledge('dismiss', 'chat.dismiss_attention', seen),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect((await readTab())?.unread).not.toBe(true);
    });

    it('fails closed: a transcript commit the marker missed keeps the marker until a window sees it', async () => {
      await RAISES.unread['a repeated mark'].raise('first');
      const seen = await view();
      // A row from a path that raises no marker: here a system row, standing
      // in for any raise point missed.
      await repository().transactWith(
        SCOPE,
        () => [
          {
            type: 'message.upserted',
            chatId: READ_CHAT,
            message: {
              id: 'unknown-path',
              role: 'system',
              timestamp: 6,
              blocks: [
                { type: 'text', text: 'Written by a path that raises nothing' },
              ],
            },
          },
        ],
        {
          source: 'provider',
          mutationId: 'unknown-path',
          chatIds: [READ_CHAT],
        },
      );
      const after = await view();
      expect(after.marker).toBe(seen.marker);
      expect(after.transcript).toBeGreaterThan(seen.transcript);
      await expect(
        acknowledge('stale-read', 'chat.mark_read', seen),
      ).resolves.toMatchObject({ outcome: 'conflict' });
      await expect(
        acknowledge('stale-dismiss', 'chat.dismiss_attention', seen),
      ).resolves.toMatchObject({ outcome: 'conflict' });
      expect(await readTab()).toMatchObject({ unread: true });
      // The next view clears it.
      await expect(
        acknowledge('read', 'chat.mark_read', after),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect((await readTab())?.unread).not.toBe(true);
    });

    it("keeps this computer's own acknowledgements, which name no revision, as before", async () => {
      await RAISES.unread['a repeated mark'].raise('first');
      await RAISES.question['a new question'].raise('second');
      await expect(
        local('local-read', { type: 'chat.mark_read', chatId: READ_CHAT }),
      ).resolves.toMatchObject({ outcome: 'applied' });
      await expect(
        local('local-dismiss', {
          type: 'chat.dismiss_attention',
          chatId: READ_CHAT,
        }),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect((await readTab())?.unread).not.toBe(true);
      expect((await readTab())?.attentionDismissedAt).toBeDefined();
    });

    it("marks a chat unread at the main window's request, raising its marker", async () => {
      await local('local-read', { type: 'chat.mark_read', chatId: READ_CHAT });
      const seen = await markerRevision();
      await expect(
        remote('remote-unread', {
          type: 'chat.mark_unread',
          chatId: READ_CHAT,
          manual: true,
        }),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect(await readTab()).toMatchObject({
        unread: true,
        unreadMarkedManually: true,
      });
      expect(await markerRevision()).toBeGreaterThan(seen);
    });

    it('saves nothing for read state unpaired before it commits', async () => {
      await RAISES.unread['a repeated mark'].raise('first');
      const seen = await markerRevision();
      commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => false);
      await expect(
        acknowledge('unpaired-read', 'chat.mark_read', await view()),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      await expect(
        remote('unpaired-unread', {
          type: 'chat.mark_unread',
          chatId: READ_CHAT,
          manual: true,
        }),
      ).resolves.toMatchObject({ outcome: 'rejected' });
      expect(await readTab()).toMatchObject({ unread: true });
      expect((await readTab())?.unreadMarkedManually).toBeUndefined();
      expect(await markerRevision()).toBe(seen);
    });

    it('lists the three commands under readState only, each with its exact fields and a revision on every acknowledgement', () => {
      const allowed = (
        command: Record<string, unknown>,
        capabilities: readonly string[] = ['readState'],
      ): boolean =>
        oneWindowInvocationAllowed(
          IPC_CHANNELS.chatCommand,
          [commandEnvelope('listed', command)],
          new Set(capabilities),
        );
      const read = {
        type: 'chat.mark_read',
        chatId: READ_CHAT,
        attentionVersion: 3,
        transcriptRevision: 4,
      };
      const dismiss = { ...read, type: 'chat.dismiss_attention' };
      const unread = { type: 'chat.mark_unread', chatId: READ_CHAT };
      expect(allowed(read)).toBe(true);
      expect(allowed(dismiss)).toBe(true);
      expect(allowed(unread)).toBe(true);
      expect(allowed({ ...unread, manual: true })).toBe(true);
      // An older host that doesn't announce readState serves none of them.
      for (const command of [read, dismiss, unread])
        expect(allowed(command, ['send', 'settings'])).toBe(false);
      // An acknowledgement must name the revision it saw, as a whole number.
      for (const ack of [read, dismiss]) {
        expect(allowed({ type: ack.type, chatId: READ_CHAT })).toBe(false);
        const { transcriptRevision: _transcript, ...markerOnly } = ack;
        void _transcript;
        expect(allowed(markerOnly)).toBe(false);
        const { attentionVersion: _marker, ...transcriptOnly } = ack;
        void _marker;
        expect(allowed(transcriptOnly)).toBe(false);
        expect(allowed({ ...ack, transcriptRevision: -1 })).toBe(false);
        expect(allowed({ ...ack, attentionVersion: -1 })).toBe(false);
        expect(allowed({ ...ack, attentionVersion: 1.5 })).toBe(false);
        expect(allowed({ ...ack, attentionVersion: '3' })).toBe(false);
        expect(allowed({ ...ack, extra: true })).toBe(false);
      }
      expect(allowed({ ...unread, manual: false })).toBe(false);
      expect(allowed({ ...unread, attentionVersion: 3 })).toBe(false);
    });
  });

  it("saves the host's deferred-tools and billing defaults on a one-window create, while leaving local creates unchanged", async () => {
    currentPreferences = makePreferences({
      deferredToolsWorktreeChatsEnabled: false,
      lastChatBillingFramework: 'subscription',
    });

    const result = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-defaults', {
        type: 'chat.create_tab',
        tabId: 'tab-one-window',
        model: DEFAULT_CLAUDE_MODEL,
        planMode: true,
      }),
    );

    expect(result).toMatchObject({
      commandId: 'cmd-defaults',
      outcome: 'applied',
      entityId: 'tab-one-window',
    });
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();
    const state = await service().getState(SCOPE);
    const created = state.tabsFile.tabs.find(
      (tab) => tab.id === 'tab-one-window',
    );
    expect(created).toMatchObject({
      id: 'tab-one-window',
      model: DEFAULT_CLAUDE_MODEL,
      providerType: 'claude',
      planMode: true,
      // Host preference is false, not left undefined (which sends treat as true).
      deferredToolsAllowed: false,
      subscriptionBillingOverride: true,
    });

    // Local creates bypass one-window host seeding and keep caller fields as-is.
    const localResult = await chatCommandHandler(
      makeEvent(LOCAL_SENDER_ID),
      commandEnvelope('cmd-local', {
        type: 'chat.create_tab',
        tabId: 'tab-local',
        model: DEFAULT_CLAUDE_MODEL,
      }),
    );
    expect(localResult.outcome).toBe('applied');
    const afterLocal = await service().getState(SCOPE);
    const localTab = afterLocal.tabsFile.tabs.find(
      (tab) => tab.id === 'tab-local',
    );
    expect(localTab?.deferredToolsAllowed).toBeUndefined();
    expect(localTab?.subscriptionBillingOverride).toBeUndefined();
  });

  it('pins a bare inheriting Agent to the admitted route while keeping the resolved AI Credits billing lane and controller request fingerprint', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_050_000);
    // Native auth is signed out; AI Credits is the resolved lane even though
    // lastChatBillingFramework still says subscription.
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    currentPreferences = makePreferences({
      defaultWorktreeProvider: 'claude',
      deferredToolsWorktreeChatsEnabled: false,
      lastChatBillingFramework: 'subscription',
    });
    const request = commandEnvelope('cmd-inheriting-agent', {
      type: 'chat.create_tab',
      tabId: 'tab-agent',
      model: INHERITING_AGENT_ID,
    });
    const first = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      request,
    );
    expect(first).toMatchObject({
      commandId: 'cmd-inheriting-agent',
      outcome: 'applied',
      entityId: 'tab-agent',
    });
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();

    const state = await service().getState(SCOPE);
    const created = state.tabsFile.tabs.find((tab) => tab.id === 'tab-agent');
    expect(created).toMatchObject({
      id: 'tab-agent',
      model: `${INHERITING_AGENT_ID}@${DEFAULT_CLAUDE_MODEL}`,
      providerType: 'claude',
      deferredToolsAllowed: false,
      aiCreditsRouting: {
        active: true,
        scope: 'persistent',
        activatedAt: 1_700_000_050_000,
      },
    });
    expect(created?.subscriptionBillingOverride).toBeUndefined();
    expect(created?.defaultStampModel).toBeUndefined();

    // Even if the host's default changes later, retrying the controller's
    // original bare Agent request returns the saved receipt without re-seeding.
    currentPreferences = makePreferences({
      defaultWorktreeProvider: 'codex',
    });
    const detailedReadsAfterFirst =
      mockReadPreferencesFileDetailed.mock.calls.length;
    const retry = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      request,
    );
    expect(retry).toEqual({
      commandId: 'cmd-inheriting-agent',
      revision: first.revision,
      outcome: 'already_applied',
      entityId: 'tab-agent',
    });
    expect(mockReadPreferencesFileDetailed.mock.calls.length).toBe(
      detailedReadsAfterFirst,
    );
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLane).toBe('ai-credits');
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'ai-credits',
    );
  });

  it('returns the saved receipt when retrying an AI Credits create with the same command ID, and conflicts on changed parameters both in-process and after a disk-backed restart', async () => {
    currentPreferences = makePreferences({
      deferredToolsWorktreeChatsEnabled: false,
      lastChatBillingFramework: 'ai-credits',
    });
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_001_000);

    try {
      const request = commandEnvelope('cmd-ai-credits-retry', {
        type: 'chat.create_tab',
        tabId: 'tab-credits',
        model: DEFAULT_CLAUDE_MODEL,
      });
      const first = await chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        request,
      );
      expect(first).toMatchObject({
        commandId: 'cmd-ai-credits-retry',
        outcome: 'applied',
        entityId: 'tab-credits',
      });
      const state = await service().getState(SCOPE);
      const savedTab = state.tabsFile.tabs.find(
        (tab) => tab.id === 'tab-credits',
      );
      expect(savedTab?.aiCreditsRouting).toEqual({
        active: true,
        scope: 'persistent',
        activatedAt: 1_700_000_001_000,
      });
      const readsAfterFirst = mockReadPreferencesFileDetailed.mock.calls.length;

      nowSpy.mockReturnValue(1_700_000_099_000);
      // Retrying the identical controller request after Date.now() advanced
      // must return the saved receipt without re-seeding or conflicting.
      const retry = await chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        request,
      );
      expect(retry).toEqual({
        commandId: 'cmd-ai-credits-retry',
        revision: first.revision,
        outcome: 'already_applied',
        entityId: 'tab-credits',
      });
      expect(mockReadPreferencesFileDetailed.mock.calls.length).toBe(
        readsAfterFirst,
      );
      expect(mockReadPreferencesFile).not.toHaveBeenCalled();

      // Reusing the command ID with different controller parameters conflicts in-process.
      await expect(
        chatCommandHandler(
          makeEvent(ONE_WINDOW_SENDER_ID),
          commandEnvelope('cmd-ai-credits-retry', {
            type: 'chat.create_tab',
            tabId: 'tab-other',
            model: DEFAULT_CLAUDE_MODEL,
          }),
        ),
      ).rejects.toThrow(/idempotency key was used with other parameters/i);

      // Full disk round-trip restart: close repository + service + runtime,
      // then reload from the same directory on disk.
      await mountFromDisk();
      const postRestartMismatch = await chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope('cmd-ai-credits-retry', {
          type: 'chat.create_tab',
          tabId: 'tab-other',
          model: DEFAULT_CLAUDE_MODEL,
        }),
      );
      expect(postRestartMismatch).toMatchObject({
        commandId: 'cmd-ai-credits-retry',
        outcome: 'conflict',
        reason: 'This idempotency key was used with other parameters.',
      });

      nowSpy.mockReturnValue(1_700_000_199_000);
      const postRestartRetry = await chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        request,
      );
      expect(postRestartRetry).toEqual({
        commandId: 'cmd-ai-credits-retry',
        revision: first.revision,
        outcome: 'already_applied',
        entityId: 'tab-credits',
      });
      expect(mockReadPreferencesFileDetailed.mock.calls.length).toBe(
        readsAfterFirst,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('defers lane persistence until commit, ignores unrelated preflights, and orders scoped vs scalar writes against newer commits', async () => {
    jest.useFakeTimers();
    mockNativeAuth.claude = true;
    mockNativeAuth.codex = false;
    currentPreferences = makePreferences({
      deferredToolsWorktreeChatsEnabled: false,
      lastResolvedDefaultLane: 'codex-native',
      lastResolvedDefaultLaneByScope: { worktree: 'codex-native' },
    });

    // 1. Pairing revoked at commit guard: zero preference writes, zero chat state.
    let checks = 0;
    commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => {
      checks += 1;
      return checks <= 4;
    });
    const refused = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-revoked-at-commit', {
        type: 'chat.create_tab',
        tabId: 'tab-revoked',
      }),
    );
    expect(checks).toBe(5);
    expect(refused).toMatchObject({
      commandId: 'cmd-revoked-at-commit',
      outcome: 'rejected',
      reason: 'The paired session no longer authorizes this chat creation.',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();
    expect(mockUpdatePreferencesFile).not.toHaveBeenCalled();
    expect(currentPreferences.lastResolvedDefaultLane).toBe('codex-native');
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'codex-native',
    );
    expect((await service().getState(SCOPE)).tabsFile.tabs).toHaveLength(0);

    // 2. Unrelated non-persisting preflight running while a worktree create
    // waits to commit must NOT drop the committed create's lane write.
    commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => true);
    const runBlockedCreate = async (
      commandId: string,
      tabId: string,
      whileWaiting: () => Promise<void>,
    ): Promise<ChatCommandResult> => {
      let releaseTransact: (() => void) | undefined;
      let enteredTransact: (() => void) | undefined;
      const transactEntered = new Promise<void>((resolve) => {
        enteredTransact = resolve;
      });
      const repo = repository();
      const originalTransactWith = repo.transactWith.bind(repo);
      const transactSpy = jest
        .spyOn(repo, 'transactWith')
        .mockImplementationOnce(async (...args) => {
          enteredTransact?.();
          await new Promise<void>((resolve) => {
            releaseTransact = resolve;
          });
          return originalTransactWith(...args);
        });
      try {
        const pending = chatCommandHandler(
          makeEvent(ONE_WINDOW_SENDER_ID),
          commandEnvelope(commandId, { type: 'chat.create_tab', tabId }),
        );
        await transactEntered;
        await whileWaiting();
        releaseTransact?.();
        return await pending;
      } finally {
        transactSpy.mockRestore();
      }
    };

    const withUnrelatedPreflight = await runBlockedCreate(
      'cmd-unrelated-preflight',
      'tab-unrelated-preflight',
      async () => {
        await resolveLaneAwareDefaultSelection(
          currentPreferences,
          'chat',
          { workspaceId: SCOPE.projectId },
          undefined,
          undefined,
          false,
          false,
        );
      },
    );
    expect(withUnrelatedPreflight).toMatchObject({
      commandId: 'cmd-unrelated-preflight',
      outcome: 'applied',
      entityId: 'tab-unrelated-preflight',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(mockUpdatePreferencesFile).toHaveBeenCalledTimes(1);
    expect(currentPreferences.lastResolvedDefaultLane).toBe('claude-native');
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'claude-native',
    );

    // 2b. A newer committed chat-scope lane keeps the scalar while still
    // letting a waiting worktree create persist its own worktree scope.
    mockNativeAuth.claude = true;
    mockNativeAuth.codex = false;
    currentPreferences = makePreferences({
      defaultWorktreeProvider: 'claude',
      lastResolvedDefaultLane: 'ai-credits',
      lastResolvedDefaultLaneByScope: {
        chat: 'ai-credits',
        worktree: 'ai-credits',
      },
    });
    const crossScope = await runBlockedCreate(
      'cmd-cross-scope',
      'tab-cross-scope',
      async () => {
        mockNativeAuth.claude = false;
        mockNativeAuth.codex = true;
        await resolveLaneAwareDefaultSelection(
          makePreferences({ defaultChatProvider: 'codex' }),
          'chat',
          { workspaceId: SCOPE.projectId },
          undefined,
          undefined,
          false,
          true,
        );
      },
    );
    expect(crossScope).toMatchObject({
      commandId: 'cmd-cross-scope',
      outcome: 'applied',
      entityId: 'tab-cross-scope',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLane).toBe('codex-native');
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.chat).toBe(
      'codex-native',
    );
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'claude-native',
    );

    // 3. A newer committed worktree lane must NOT be overwritten when an older
    // worktree create finishes committing.
    mockNativeAuth.claude = true;
    mockNativeAuth.codex = false;
    const staleWorktree = await runBlockedCreate(
      'cmd-stale-worktree',
      'tab-stale-worktree',
      async () => {
        mockNativeAuth.claude = false;
        mockNativeAuth.codex = true;
        currentPreferences = makePreferences({
          defaultWorktreeProvider: 'codex',
          lastResolvedDefaultLane: 'claude-native',
          lastResolvedDefaultLaneByScope: { worktree: 'claude-native' },
        });
        await resolveLaneAwareDefaultSelection(
          currentPreferences,
          'worktree',
          { workspaceId: SCOPE.projectId },
          undefined,
          undefined,
          false,
          true,
        );
      },
    );
    expect(staleWorktree).toMatchObject({
      commandId: 'cmd-stale-worktree',
      outcome: 'applied',
      entityId: 'tab-stale-worktree',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLane).toBe('codex-native');
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'codex-native',
    );

    // 4. An older create that stalls BEFORE resolveLaneAwareDefaultSelection
    // settles must still carry an earlier version than a newer create that
    // starts, resolves, and commits while the older create is mid-await.
    mockNativeAuth.claude = true;
    mockNativeAuth.codex = false;
    currentPreferences = makePreferences({
      defaultWorktreeProvider: 'claude',
      lastResolvedDefaultLane: 'ai-credits',
      lastResolvedDefaultLaneByScope: { worktree: 'ai-credits' },
    });
    let releaseOlderAuth: (() => void) | undefined;
    let enteredOlderAuth: (() => void) | undefined;
    const olderAuthEntered = new Promise<void>((resolve) => {
      enteredOlderAuth = resolve;
    });
    mockNativeAuthCheck.mockImplementationOnce(async () => {
      enteredOlderAuth?.();
      await new Promise<void>((resolve) => {
        releaseOlderAuth = resolve;
      });
      return true;
    });
    const olderCreate = chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-older-resolution', {
        type: 'chat.create_tab',
        tabId: 'tab-older-resolution',
      }),
    );
    await olderAuthEntered;

    mockNativeAuth.claude = false;
    mockNativeAuth.codex = true;
    currentPreferences = makePreferences({
      defaultWorktreeProvider: 'codex',
      lastResolvedDefaultLane: 'ai-credits',
      lastResolvedDefaultLaneByScope: { worktree: 'ai-credits' },
    });
    const newerCreate = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-newer-resolution', {
        type: 'chat.create_tab',
        tabId: 'tab-newer-resolution',
      }),
    );
    expect(newerCreate).toMatchObject({
      commandId: 'cmd-newer-resolution',
      outcome: 'applied',
      entityId: 'tab-newer-resolution',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLane).toBe('codex-native');
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'codex-native',
    );

    // Now let the older create finish resolving as claude-native and commit.
    mockNativeAuth.claude = true;
    mockNativeAuth.codex = false;
    releaseOlderAuth?.();
    const olderResult = await olderCreate;
    expect(olderResult).toMatchObject({
      commandId: 'cmd-older-resolution',
      outcome: 'applied',
      entityId: 'tab-older-resolution',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLane).toBe('codex-native');
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'codex-native',
    );
  });

  it('refuses unreadable preferences, unavailable models, disconnected runtimes, gateway exclusions, blocked models, no dispatchable model, or revoked pairing at entry without saving anything', async () => {
    // 0. Unreadable primary preferences reject without triggering recovery writes.
    mockReadPreferencesFileDetailed.mockResolvedValueOnce({
      preferences: makePreferences(),
      authority: 'unreadable',
    });
    const unreadable = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-unreadable-prefs', {
        type: 'chat.create_tab',
        tabId: 'tab-unreadable',
      }),
    );
    expect(unreadable).toEqual({
      commandId: 'cmd-unreadable-prefs',
      revision: 0,
      outcome: 'rejected',
      reason:
        'The default model could not be loaded. Try creating the chat again.',
    });
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();

    // 0b. Unavailable explicit model is refused instead of creating a dead tab.
    const unavailableModel = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-unavailable-model', {
        type: 'chat.create_tab',
        tabId: 'tab-unavailable',
        model: 'not-a-real-model-id',
      }),
    );
    expect(unavailableModel).toEqual({
      commandId: 'cmd-unavailable-model',
      revision: 0,
      outcome: 'rejected',
      reason:
        'Model "not-a-real-model-id" is not available on this computer. Choose another model.',
    });

    // 0b2. Uninstalled Ollama model with valid ollama- prefix bypasses the
    // generic unknown-model guard and is refused by the Ollama install check.
    const uninstalledOllamaModel = toOllamaModelId('not-installed:latest');
    expect(getProviderForModel(uninstalledOllamaModel)).toBe('ollama');
    expect(getExecutionHarnessForModel(uninstalledOllamaModel)).toBe('codex');
    mockCheckModelGatewayRoute.mockClear();
    const unavailableOllama = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-unavailable-ollama', {
        type: 'chat.create_tab',
        tabId: 'tab-unavailable-ollama',
        model: uninstalledOllamaModel,
      }),
    );
    expect(unavailableOllama).toEqual({
      commandId: 'cmd-unavailable-ollama',
      revision: 0,
      outcome: 'rejected',
      reason: `Model "${uninstalledOllamaModel}" is not available on this computer. Choose another model.`,
    });
    expect(mockCheckModelGatewayRoute).not.toHaveBeenCalled();

    // 0c. Disconnected Antigravity (Google) runtime is refused.
    mockAntigravityEnabled.mockResolvedValueOnce(false);
    const noAntigravity = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-no-antigravity', {
        type: 'chat.create_tab',
        tabId: 'tab-antigravity',
        model: 'antigravity:gemini-2.5-pro',
      }),
    );
    expect(noAntigravity).toEqual({
      commandId: 'cmd-no-antigravity',
      revision: 0,
      outcome: 'rejected',
      reason: 'Connect Google in the desktop app to use it here.',
    });

    // 0c'. A connected Google account with no Antigravity runtime installed is
    //      refused too: its first send couldn't launch.
    mockAntigravityRuntimeInstalled.mockResolvedValueOnce(false);
    const noAntigravityRuntime = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-no-antigravity-runtime', {
        type: 'chat.create_tab',
        tabId: 'tab-antigravity-no-runtime',
        model: 'antigravity:gemini-2.5-pro',
      }),
    );
    expect(noAntigravityRuntime).toEqual({
      commandId: 'cmd-no-antigravity-runtime',
      revision: 0,
      outcome: 'rejected',
      reason: 'Connect Google in the desktop app to use it here.',
    });

    // 0d. Organization gateway requirement refusal.
    mockCheckModelGatewayRoute.mockResolvedValueOnce({
      ok: false,
      message:
        'Acme allows only models from its AI gateway. Choose one to send this.',
    });
    const gatewayExcluded = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-gateway-excluded', {
        type: 'chat.create_tab',
        tabId: 'tab-gateway-excluded',
        model: DEFAULT_CLAUDE_MODEL,
      }),
    );
    expect(gatewayExcluded).toEqual({
      commandId: 'cmd-gateway-excluded',
      revision: 0,
      outcome: 'rejected',
      reason:
        'Acme allows only models from its AI gateway. Choose one to send this.',
    });

    // 1. Policy-blocked model.
    mockModelBlocked.mockResolvedValueOnce(true);
    const blocked = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-blocked', {
        type: 'chat.create_tab',
        tabId: 'tab-blocked',
        model: DEFAULT_CLAUDE_MODEL,
      }),
    );
    expect(blocked).toEqual({
      commandId: 'cmd-blocked',
      revision: 0,
      outcome: 'rejected',
      reason: 'This model is blocked by your organization policy.',
    });

    // 2. Disconnected Cursor runtime probes fresh preferences with recovery disabled.
    mockCursorAvailable.mockResolvedValueOnce(false);
    const noCursor = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-no-cursor', {
        type: 'chat.create_tab',
        tabId: 'tab-cursor',
        model: 'cursor:composer-1',
      }),
    );
    expect(noCursor).toEqual({
      commandId: 'cmd-no-cursor',
      revision: 0,
      outcome: 'rejected',
      reason: 'Connect Cursor in the desktop app to use it here.',
    });
    expect(mockCursorAvailable).toHaveBeenCalledWith({
      allowPreferenceRecovery: false,
    });

    // 3. No dispatchable model on model-less create.
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    mockCreditsContext.mockResolvedValueOnce({
      context: { creditsEligibilityKnown: true, creditsEligible: false },
      degraded: false,
    });
    const noModel = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-no-model', {
        type: 'chat.create_tab',
        tabId: 'tab-no-model',
      }),
    );
    expect(noModel).toEqual({
      commandId: 'cmd-no-model',
      revision: 0,
      outcome: 'rejected',
      reason:
        'No model is available for a new chat. Add a billing source, then try again.',
    });

    // 4. Pairing already revoked at IPC entry fails before reading preferences.
    const readsBeforeRevoked =
      mockReadPreferencesFileDetailed.mock.calls.length;
    commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => false);
    const revokedAtEntry = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-revoked-entry', {
        type: 'chat.create_tab',
        tabId: 'tab-revoked-entry',
      }),
    );
    expect(revokedAtEntry).toEqual({
      commandId: 'cmd-revoked-entry',
      revision: 0,
      outcome: 'rejected',
      reason: 'The paired session no longer authorizes this chat creation.',
    });
    expect(mockReadPreferencesFileDetailed.mock.calls.length).toBe(
      readsBeforeRevoked,
    );
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();

    const state = await service().getState(SCOPE);
    expect(state.tabsFile.tabs).toHaveLength(0);
    expect(mockUpdatePreferencesFile).not.toHaveBeenCalled();
  });

  it('gates chat.create_tab on the host announcing createChat separately from send', () => {
    const local = {
      appVersion: '1.0.0',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
    };
    const policy = createOneWindowSessionPolicy(local);
    const baseFeatures = {
      controllerProfiles: true,
      pairingProof: true,
      hostedDelegation: true,
    };
    const sendOnlyHello: HelloResult = {
      name: 'Older Host',
      platform: 'darwin',
      appVersion: '1.0.0',
      version: local,
      features: {
        ...baseFeatures,
        oneWindow: { capabilities: ['chats', 'composer', 'send'] },
      },
    };
    const withCreateHello: HelloResult = {
      ...sendOnlyHello,
      name: 'Newer Host',
      features: {
        ...baseFeatures,
        oneWindow: {
          capabilities: ['chats', 'composer', 'send', 'createChat'],
        },
      },
    };
    const createArgs = [
      commandEnvelope('cmd-cap-create', {
        type: 'chat.create_tab',
        tabId: 'tab-cap',
      }),
    ];
    const sendArgs = [
      commandEnvelope('cmd-cap-send', {
        type: 'chat.send_message',
        chatId: 'tab-cap',
        userMessageId: 'msg-1',
        text: 'hello',
      }),
    ];

    expect(oneWindowHostCapabilities(sendOnlyHello, local)).toEqual([
      'chats',
      'composer',
      'send',
    ]);
    expect(
      policy.allowsInvocation(
        IPC_CHANNELS.chatCommand,
        sendArgs,
        sendOnlyHello,
      ),
    ).toBe(true);
    expect(
      policy.allowsInvocation(
        IPC_CHANNELS.chatCommand,
        createArgs,
        sendOnlyHello,
      ),
    ).toBe(false);

    expect(oneWindowHostCapabilities(withCreateHello, local)).toEqual([
      'chats',
      'composer',
      'createChat',
      'send',
    ]);
    expect(
      policy.allowsInvocation(
        IPC_CHANNELS.chatCommand,
        createArgs,
        withCreateHello,
      ),
    ).toBe(true);
  });

  it('refreshes a cold or stale proxy snapshot during one-window preflight without repairing keys or recovering preferences, and keeps local repair working', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_100_000_000);
    mockAccountProxyFlagEnabled = true;
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;

    const readyClaudeCredentialsBody = {
      files: [
        {
          id: 'claude-acct-1',
          auth_index: 'a1b2c3d0',
          provider: 'claude',
          status: 'active',
          email: 'team@example.com',
        },
      ],
    };

    // A. Cold cache on keyed proxy with missing local client key:
    //    1) one-window preflight refreshes the snapshot with reads only, and
    //       repairs no key, saves no credentials and recovers no preferences;
    //    2) local previewAccountProxySessionRoute still repairs and routes.
    let serverKeys = ['existing-other-device-key'];
    mockAccountProxyCredentials.mockResolvedValue({
      managementKey: 'mgmt-secret',
      clientKey: null,
      keyRejection: null,
    });
    mockAccountProxyManagement.mockImplementation((req) => {
      if (req.path === '/credentials') {
        return Promise.resolve({ body: readyClaudeCredentialsBody });
      }
      if (req.path === '/config') {
        return Promise.resolve({ body: {} });
      }
      if (req.path === '/config/access/api-keys') {
        if (req.method === 'PUT' && Array.isArray(req.body)) {
          serverKeys = req.body.filter(
            (entry): entry is string => typeof entry === 'string',
          );
          return Promise.resolve({ body: serverKeys });
        }
        return Promise.resolve({ body: [...serverKeys] });
      }
      return Promise.resolve({ body: {} });
    });

    currentPreferences = makePreferences({
      accountProxyEnabled: true,
      accountProxyConnection: {
        id: 'conn-keyed-needs-repair',
        kind: 'server',
        url: 'https://proxy.example.test',
      },
      defaultWorktreeProvider: 'claude',
    });
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: false },
      degraded: false,
    });

    const remoteColdKeyed = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-proxy-keyed-remote', {
        type: 'chat.create_tab',
        tabId: 'tab-proxy-keyed-remote',
      }),
    );
    expect(remoteColdKeyed).toMatchObject({
      commandId: 'cmd-proxy-keyed-remote',
      outcome: 'rejected',
    });
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.path === '/credentials',
      ),
    ).toBe(true);
    expect(
      mockAccountProxyManagement.mock.calls.filter(
        ([req]) => req.method !== 'GET',
      ),
    ).toEqual([]);
    expect(mockSaveAccountProxyCredentials).not.toHaveBeenCalled();
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();

    // Local caller (session-manager / chat-service) with default allowRepair=true
    // repairs the missing key and keeps proxy routing enabled.
    const localPreviewPromise = previewAccountProxySessionRoute({
      harness: 'claude',
      model: DEFAULT_CLAUDE_MODEL,
      resolveWorkOwner: () => Promise.resolve({ kind: 'personal' }),
    });
    let localSettled = false;
    void localPreviewPromise.finally(() => {
      localSettled = true;
    });
    for (let step = 0; step < 10 && !localSettled; step += 1) {
      await jest.advanceTimersByTimeAsync(500);
    }
    await expect(localPreviewPromise).resolves.toBe(true);
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) =>
          req.method === 'PUT' && req.path === '/config/access/api-keys',
      ),
    ).toBe(true);
    expect(mockSaveAccountProxyCredentials).toHaveBeenCalledTimes(1);

    // B. Healthy keyless proxy with warm cache (populated by local preview):
    //    one-window remote create routes using the fresh cached snapshot and
    //    makes ZERO network requests to the proxy.
    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();
    mockSaveAccountProxyCredentials.mockClear();
    mockReadPreferencesFile.mockClear();
    serverKeys = [];
    currentPreferences = makePreferences({
      accountProxyEnabled: true,
      accountProxyConnection: {
        id: 'conn-keyless-healthy',
        kind: 'server',
        url: 'https://open-proxy.example.test',
      },
      defaultWorktreeProvider: 'claude',
    });

    // Warm cache via local preview first (no PUT / no credential write for open server).
    const localKeylessPreview = previewAccountProxySessionRoute({
      harness: 'claude',
      model: DEFAULT_CLAUDE_MODEL,
      resolveWorkOwner: () => Promise.resolve({ kind: 'personal' }),
    });
    let keylessSettled = false;
    void localKeylessPreview.finally(() => {
      keylessSettled = true;
    });
    for (let step = 0; step < 10 && !keylessSettled; step += 1) {
      await jest.advanceTimersByTimeAsync(500);
    }
    await expect(localKeylessPreview).resolves.toBe(true);
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.method === 'PUT',
      ),
    ).toBe(false);
    expect(mockSaveAccountProxyCredentials).not.toHaveBeenCalled();

    // Now one-window create uses the fresh cached snapshot with ZERO proxy requests.
    mockAccountProxyManagement.mockClear();
    mockReadPreferencesFile.mockClear();
    const remoteKeyless = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-proxy-keyless-remote', {
        type: 'chat.create_tab',
        tabId: 'tab-proxy-keyless-remote',
      }),
    );
    expect(remoteKeyless).toMatchObject({
      commandId: 'cmd-proxy-keyless-remote',
      outcome: 'applied',
      entityId: 'tab-proxy-keyless-remote',
    });
    expect(mockAccountProxyManagement).not.toHaveBeenCalled();
    expect(mockSaveAccountProxyCredentials).not.toHaveBeenCalled();
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLane).toBe('claude-native');

    // Once the cached snapshot goes stale, preflight refreshes it with reads
    // only. The open server's last key check is now stale too, and preflight
    // never re-checks keys, so this proxy stays unconfirmed and the create is
    // refused rather than billed elsewhere.
    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();
    mockReadPreferencesFile.mockClear();
    const remoteStale = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-proxy-stale-remote', {
        type: 'chat.create_tab',
        tabId: 'tab-proxy-stale-remote',
      }),
    );
    expect(remoteStale).toMatchObject({
      commandId: 'cmd-proxy-stale-remote',
      outcome: 'rejected',
    });
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.path === '/credentials',
      ),
    ).toBe(true);
    expect(
      mockAccountProxyManagement.mock.calls.filter(
        ([req]) => req.method !== 'GET',
      ),
    ).toEqual([]);
    expect(mockSaveAccountProxyCredentials).not.toHaveBeenCalled();
    expect(mockReadPreferencesFile).not.toHaveBeenCalled();
  });

  it('records a 401 from the one-window preflight refresh to disk once and never sends the refused key again', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_200_000_000);
    mockAccountProxyFlagEnabled = true;
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: false },
      degraded: false,
    });
    mockAccountProxyCredentials.mockResolvedValue({
      managementKey: 'mgmt-rejected-key',
      clientKey: 'client-key-1',
      keyRejection: null,
    });
    mockAccountProxyManagement.mockRejectedValue(
      new AccountProxyManagementError('unauthorized'),
    );
    currentPreferences = makePreferences({
      accountProxyEnabled: true,
      accountProxyConnection: {
        id: 'conn-401-read-only-then-persist',
        kind: 'server',
        url: 'https://rejected-proxy.example.test',
      },
      defaultWorktreeProvider: 'claude',
    });

    // 1. One-window preflight refreshes the cold snapshot through the shared
    //    refresh, which sends the key once, hits the 401 and records the
    //    rejection to disk, then refuses the create.
    const preflight = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-proxy-401-preflight', {
        type: 'chat.create_tab',
        tabId: 'tab-proxy-401-preflight',
      }),
    );
    expect(preflight).toMatchObject({
      commandId: 'cmd-proxy-401-preflight',
      outcome: 'rejected',
    });
    expect(mockAccountProxyManagement).toHaveBeenCalledTimes(1);
    expect(mockMarkAccountProxyKeyRejected).toHaveBeenCalledTimes(1);
    expect(mockMarkAccountProxyKeyRejected).toHaveBeenCalledWith(
      'conn-401-read-only-then-persist',
      expect.objectContaining({ code: 'unauthorized' }),
      'mgmt-rejected-key',
    );

    // 2. A later persisting refresh keeps the rejection and sends nothing.
    mockAccountProxyManagement.mockClear();
    await getAccountProxyStatus({ refresh: true });
    expect(mockAccountProxyManagement).not.toHaveBeenCalled();
    expect(mockMarkAccountProxyKeyRejected).toHaveBeenCalledTimes(1);

    // 3. Another preflight, even after the refresh limit passes, sends nothing.
    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();
    const afterReject = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-proxy-401-after', {
        type: 'chat.create_tab',
        tabId: 'tab-proxy-401-after',
      }),
    );
    expect(afterReject).toMatchObject({
      commandId: 'cmd-proxy-401-after',
      outcome: 'rejected',
    });
    expect(mockAccountProxyManagement).not.toHaveBeenCalled();
  });

  it('refreshes a cold or stale account-proxy snapshot for one-window and hosted bare inheriting Agent creates', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_250_000_000);
    mockAccountProxyFlagEnabled = true;
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: false },
      degraded: false,
    });
    mockAccountProxyCredentials.mockResolvedValue({
      managementKey: 'mgmt-hosted-key',
      clientKey: 'client-key-hosted',
      keyRejection: null,
    });
    mockAccountProxyManagement.mockImplementation((req) => {
      if (req.path === '/credentials') {
        return Promise.resolve({
          body: {
            files: [
              {
                id: 'claude-hosted-1',
                auth_index: 'a1b2c3d2',
                provider: 'claude',
                status: 'active',
                email: 'team@example.com',
              },
            ],
          },
        });
      }
      if (req.path === '/config') {
        return Promise.resolve({ body: {} });
      }
      if (req.path === '/config/access/api-keys') {
        return Promise.resolve({ body: ['client-key-hosted'] });
      }
      return Promise.resolve({ body: {} });
    });
    currentPreferences = makePreferences({
      accountProxyEnabled: true,
      accountProxyConnection: {
        id: 'conn-hosted-stale',
        kind: 'server',
        url: 'https://hosted-proxy.example.test',
      },
      defaultWorktreeProvider: 'claude',
    });

    // 1. One-window preflight refreshes the cold snapshot and admits the bare
    //    inheriting Agent on the proxy's Claude route.
    const oneWindowCold = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-one-window-agent-cold-proxy', {
        type: 'chat.create_tab',
        tabId: 'tab-one-window-agent-cold-proxy',
        model: INHERITING_AGENT_ID,
      }),
    );
    expect(oneWindowCold).toMatchObject({
      commandId: 'cmd-one-window-agent-cold-proxy',
      outcome: 'applied',
    });
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.path === '/credentials',
      ),
    ).toBe(true);

    // 2. Hosted admission (remoteCreateTabModelRefusal) refreshes the cold
    //    proxy snapshot and admits the bare inheriting Agent.
    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();
    const hostedColdRefusal = await remoteCreateTabModelRefusal(
      { ...SCOPE, chatId: 'tab-hosted-agent-cold' },
      { model: INHERITING_AGENT_ID },
    );
    expect(hostedColdRefusal).toBeNull();
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.path === '/credentials',
      ),
    ).toBe(true);

    // 3. After the cached snapshot goes stale, both one-window and hosted
    //    admission refresh it and still admit.
    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();

    const oneWindowStale = await chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-one-window-agent-stale-proxy', {
        type: 'chat.create_tab',
        tabId: 'tab-one-window-agent-stale-proxy',
        model: INHERITING_AGENT_ID,
      }),
    );
    expect(oneWindowStale).toMatchObject({
      commandId: 'cmd-one-window-agent-stale-proxy',
      outcome: 'applied',
    });
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.path === '/credentials',
      ),
    ).toBe(true);

    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();
    const hostedStaleRefusal = await remoteCreateTabModelRefusal(
      { ...SCOPE, chatId: 'tab-hosted-agent-stale' },
      { model: INHERITING_AGENT_ID },
    );
    expect(hostedStaleRefusal).toBeNull();
    expect(
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.path === '/credentials',
      ),
    ).toBe(true);
    await jest.advanceTimersByTimeAsync(5_000);
  });

  it("keeps a one-window new chat's plugin selections, and conflicts on a retry that names others (CAN-7868)", async () => {
    const selections = {
      collectionIds: [],
      skillRefs: [{ sourceId: 'local', skillName: 'review' }],
      pluginRefs: [],
    };
    const create = (
      pluginSelections: typeof selections,
    ): Promise<ChatCommandResult> =>
      chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope('create-with-plugins', {
          type: 'chat.create_tab',
          tabId: 'tab-plugins',
          model: DEFAULT_CLAUDE_MODEL,
          pluginSelections,
        }),
      );
    await expect(create(selections)).resolves.toMatchObject({
      outcome: 'applied',
    });
    const saved = (await service().getState(SCOPE)).tabsFile.tabs.find(
      (tab) => tab.id === 'tab-plugins',
    );
    expect(saved?.pluginSelections?.skillRefs).toEqual(selections.skillRefs);
    // The same request again returns its receipt; other selections conflict.
    await expect(create(selections)).resolves.toMatchObject({
      outcome: 'already_applied',
    });
    await expect(create({ ...selections, skillRefs: [] })).rejects.toThrow(
      /idempotency key was used with other parameters/i,
    );
  });

  it("refuses another device's Auto for a started chat Auto would move to another provider, while this computer's own window may turn it on (CAN-7868)", async () => {
    // Chats as this computer saved them: started or not, on a harness.
    const seed = async (
      tabId: string,
      executionHarness: ModelHarness,
      started: boolean,
      providerType?: AgentProviderType,
    ): Promise<void> => {
      await expect(
        service().command({
          schemaVersion: 1,
          commandId: `seed-${tabId}`,
          ...SCOPE,
          command: {
            type: 'chat.create_tab',
            tabId,
            seedTab: {
              id: tabId,
              title: 'Chat',
              createdAt: '2026-11-27T12:00:00.000Z',
              model: DEFAULT_CLAUDE_MODEL,
              executionHarness,
              ...(providerType === undefined ? {} : { providerType }),
              messages: started
                ? [
                    {
                      id: `${tabId}-message`,
                      role: 'user',
                      timestamp: 1,
                      blocks: [{ type: 'text', text: 'Hello' }],
                    },
                  ]
                : [],
            },
          },
        }),
      ).resolves.toMatchObject({ outcome: 'applied' });
    };
    const auto = (
      senderId: number,
      tabId: string,
      attempt = 1,
    ): Promise<ChatCommandResult> =>
      chatCommandHandler(
        makeEvent(senderId),
        commandEnvelope(`auto-${senderId}-${tabId}-${attempt}`, {
          type: 'chat.patch_tab_settings',
          tabId,
          patch: { modelSelectionMode: 'auto' },
        }),
      );
    const mode = async (tabId: string): Promise<unknown> =>
      (await service().getState(SCOPE)).tabsFile.tabs.find(
        (tab) => tab.id === tabId,
      )?.modelSelectionMode;

    await seed('cursor-started', 'cursor', true);
    await seed('copilot-started', 'copilot', true);
    await seed('claude-started', 'claude', true);
    await seed('cursor-new', 'cursor', false);
    // Ollama runs on Codex's harness, but Auto has no Ollama candidate
    // there, so it would move the chat to a hosted Codex model.
    await seed('ollama-started', 'codex', true, 'ollama');
    // A started Cursor or Copilot chat: Auto would route it to Claude or
    // Codex with its transcript, so another device's Auto is refused and
    // nothing changes.
    for (const tabId of [
      'cursor-started',
      'copilot-started',
      'ollama-started',
    ]) {
      await expect(auto(ONE_WINDOW_SENDER_ID, tabId)).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REMOTE_AUTO_PROVIDER_REFUSAL,
      });
      await expect(mode(tabId)).resolves.toBeUndefined();
    }
    // Auto keeps a started Claude chat on Claude, and a chat with no
    // conversation has nothing to carry over.
    for (const tabId of ['claude-started', 'cursor-new']) {
      await expect(auto(ONE_WINDOW_SENDER_ID, tabId)).resolves.toMatchObject({
        outcome: 'applied',
      });
      await expect(mode(tabId)).resolves.toBe('auto');
    }
    // A send that passed its checks while the Cursor chat had no
    // conversation commits its prompt after that Auto (CAN-8186, CAN-8210). The commit
    // that starts the chat keeps it off Auto, so the next send doesn't route
    // the started chat to another provider, and another device's Auto is
    // refused again.
    await expect(
      service().ingestProviderEvent({
        ...SCOPE,
        chatId: 'cursor-new',
        providerType: 'cursor',
        data: {
          type: 'canopy_user_prompt',
          original_text: 'Hello',
          canopy_turn_user_message_id: 'cursor-new-message',
          provider: 'cursor',
          canopy_persisted_messages: [
            {
              id: 'cursor-new-message',
              role: 'user',
              timestamp: 2,
              blocks: [{ type: 'text', text: 'Hello' }],
            },
          ],
        },
      }),
    ).resolves.toBe(true);
    await expect(mode('cursor-new')).resolves.toBeUndefined();
    await expect(
      auto(ONE_WINDOW_SENDER_ID, 'cursor-new', 2),
    ).resolves.toMatchObject({
      outcome: 'rejected',
      reason: REMOTE_AUTO_PROVIDER_REFUSAL,
    });
    // The person on this computer may choose it for the started chat.
    await expect(
      auto(LOCAL_SENDER_ID, 'cursor-started'),
    ).resolves.toMatchObject({ outcome: 'applied' });
    await expect(mode('cursor-started')).resolves.toBe('auto');
  });

  it("keeps the host's selected tab when a one-window session creates a chat in a scope that already has one", async () => {
    const create = (
      senderId: number,
      tabId: string,
    ): Promise<ChatCommandResult> =>
      chatCommandHandler(
        makeEvent(senderId),
        commandEnvelope(`cmd-${tabId}`, {
          type: 'chat.create_tab',
          tabId,
          model: DEFAULT_CLAUDE_MODEL,
        }),
      );

    // A one-window create in a scope with no selected tab selects it.
    await expect(
      create(ONE_WINDOW_SENDER_ID, 'tab-remote-first'),
    ).resolves.toMatchObject({ outcome: 'applied' });
    expect((await service().getState(SCOPE)).tabsFile.activeTabId).toBe(
      'tab-remote-first',
    );

    // The host user's own create still selects its tab.
    await expect(create(LOCAL_SENDER_ID, 'tab-host')).resolves.toMatchObject({
      outcome: 'applied',
    });
    expect((await service().getState(SCOPE)).tabsFile.activeTabId).toBe(
      'tab-host',
    );

    // A later one-window create adds its tab without moving the selection.
    await expect(
      create(ONE_WINDOW_SENDER_ID, 'tab-remote-second'),
    ).resolves.toMatchObject({ outcome: 'applied' });
    const state = await service().getState(SCOPE);
    expect(state.tabsFile.tabs.map((tab) => tab.id)).toContain(
      'tab-remote-second',
    );
    expect(state.tabsFile.activeTabId).toBe('tab-host');
  });

  it('refreshes a stale proxy snapshot before choosing the lane, so a one-window create never silently bills AI Credits, and refuses while the proxy stays unconfirmed', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_260_000_000);
    mockAccountProxyFlagEnabled = true;
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    // AI Credits are eligible, so a skipped proxy would bill paid credits.
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: true },
      degraded: false,
    });
    mockAccountProxyCredentials.mockResolvedValue({
      managementKey: 'mgmt-credits-key',
      clientKey: 'client-key-credits',
      keyRejection: null,
    });
    let proxyReachable = true;
    mockAccountProxyManagement.mockImplementation((req) => {
      if (!proxyReachable) {
        return Promise.reject(new Error('connect ECONNREFUSED'));
      }
      if (req.path === '/credentials') {
        return Promise.resolve({
          body: {
            files: [
              {
                id: 'claude-credits-1',
                auth_index: 'a1b2c3d1',
                provider: 'claude',
                status: 'active',
                email: 'team@example.com',
              },
            ],
          },
        });
      }
      if (req.path === '/config/access/api-keys') {
        return Promise.resolve({ body: ['client-key-credits'] });
      }
      return Promise.resolve({ body: {} });
    });
    currentPreferences = makePreferences({
      accountProxyEnabled: true,
      accountProxyConnection: {
        id: 'conn-stale-with-credits',
        kind: 'server',
        url: 'https://credits-proxy.example.test',
      },
      defaultWorktreeProvider: 'claude',
    });
    const createDefault = (tabId: string): Promise<ChatCommandResult> =>
      chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope(`cmd-${tabId}`, { type: 'chat.create_tab', tabId }),
      );
    const refreshedProxy = (): boolean =>
      mockAccountProxyManagement.mock.calls.some(
        ([req]) => req.path === '/credentials',
      );
    const expectProxyLane = async (tabId: string): Promise<void> => {
      const tab = (await service().getState(SCOPE)).tabsFile.tabs.find(
        (candidate) => candidate.id === tabId,
      );
      expect(tab).toMatchObject({
        model: DEFAULT_CLAUDE_MODEL,
        providerType: 'claude',
      });
      expect(tab?.aiCreditsRouting).toBeUndefined();
    };

    // 1. A cold snapshot is refreshed first, so the create takes the proxy's
    //    Claude lane instead of AI Credits.
    await expect(createDefault('tab-proxy-cold')).resolves.toMatchObject({
      outcome: 'applied',
    });
    expect(refreshedProxy()).toBe(true);
    await expectProxyLane('tab-proxy-cold');

    // 2. Past the snapshot's age limit, the next create refreshes it again
    //    before choosing and still takes the proxy's lane.
    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();
    await expect(createDefault('tab-proxy-stale')).resolves.toMatchObject({
      outcome: 'applied',
    });
    expect(refreshedProxy()).toBe(true);
    await expectProxyLane('tab-proxy-stale');

    // 3. When the refresh fails, the proxy can't be confirmed, so the create
    //    is refused instead of falling back to AI Credits. A retry within the
    //    refresh limit sends nothing and is refused the same way.
    proxyReachable = false;
    await jest.advanceTimersByTimeAsync(65_000);
    mockAccountProxyManagement.mockClear();
    const refusal = {
      outcome: 'rejected',
      reason:
        'The default model could not be loaded. Try creating the chat again.',
    };
    await expect(createDefault('tab-proxy-down')).resolves.toMatchObject(
      refusal,
    );
    expect(refreshedProxy()).toBe(true);
    mockAccountProxyManagement.mockClear();
    await expect(createDefault('tab-proxy-down-retry')).resolves.toMatchObject(
      refusal,
    );
    expect(mockAccountProxyManagement).not.toHaveBeenCalled();
    const ids = (await service().getState(SCOPE)).tabsFile.tabs.map(
      (tab) => tab.id,
    );
    expect(ids).not.toContain('tab-proxy-down');
    expect(ids).not.toContain('tab-proxy-down-retry');

    // 4. Once the proxy answers again, the next create past the limit
    //    refreshes and takes its lane.
    proxyReachable = true;
    await jest.advanceTimersByTimeAsync(65_000);
    await expect(createDefault('tab-proxy-recovered')).resolves.toMatchObject({
      outcome: 'applied',
    });
    await expectProxyLane('tab-proxy-recovered');
    await jest.advanceTimersByTimeAsync(5_000);
  });

  it('chooses the lane from the same proxy read the AI Credits guard uses, so a snapshot expiring mid-preflight never saves AI Credits', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_270_000_000);
    mockAccountProxyFlagEnabled = true;
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: true },
      degraded: false,
    });
    mockAccountProxyCredentials.mockResolvedValue({
      managementKey: 'mgmt-race-key',
      clientKey: 'client-key-race',
      keyRejection: null,
    });
    mockAccountProxyManagement.mockImplementation((req) => {
      if (req.path === '/credentials') {
        return Promise.resolve({
          body: {
            files: [
              {
                id: 'claude-race-1',
                auth_index: 'a1b2c3d3',
                provider: 'claude',
                status: 'active',
                email: 'team@example.com',
              },
            ],
          },
        });
      }
      if (req.path === '/config/access/api-keys') {
        return Promise.resolve({ body: ['client-key-race'] });
      }
      return Promise.resolve({ body: {} });
    });
    currentPreferences = makePreferences({
      accountProxyEnabled: true,
      accountProxyConnection: {
        id: 'conn-expires-mid-preflight',
        kind: 'server',
        url: 'https://race-proxy.example.test',
      },
      defaultWorktreeProvider: 'claude',
    });

    // Warm the snapshot, then let it age to just under its 60-second limit.
    await expect(
      chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope('cmd-race-warm', {
          type: 'chat.create_tab',
          tabId: 'tab-race-warm',
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'applied' });
    await jest.advanceTimersByTimeAsync(59_000);

    // The clock crosses the snapshot's limit while the first route read loads
    // the proxy's keys, so any later proxy read in this create sees it
    // expired and would skip the proxy for AI Credits.
    let crossLimitOnKeyLoad = true;
    mockAccountProxyCredentials.mockImplementation(() => {
      if (crossLimitOnKeyLoad) {
        crossLimitOnKeyLoad = false;
        jest.setSystemTime(Date.now() + 5_000);
      }
      return Promise.resolve({
        managementKey: 'mgmt-race-key',
        clientKey: 'client-key-race',
        keyRejection: null,
      });
    });
    const created = chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-race-expiring', {
        type: 'chat.create_tab',
        tabId: 'tab-race-expiring',
      }),
    );
    await expect(created).resolves.toMatchObject({ outcome: 'applied' });
    const tab = (await service().getState(SCOPE)).tabsFile.tabs.find(
      (candidate) => candidate.id === 'tab-race-expiring',
    );
    expect(tab).toMatchObject({ providerType: 'claude' });
    expect(tab?.aiCreditsRouting).toBeUndefined();
    await jest.advanceTimersByTimeAsync(5_000);
  });

  it("doesn't route a one-window create to a proxy with no usable account for that harness", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_280_000_000);
    mockAccountProxyFlagEnabled = true;
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = false;
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: false },
      degraded: false,
    });
    mockAccountProxyCredentials.mockResolvedValue({
      managementKey: 'mgmt-codex-only-key',
      clientKey: 'client-key-codex-only',
      keyRejection: null,
    });
    // The proxy holds only Codex accounts.
    mockAccountProxyManagement.mockImplementation((req) => {
      if (req.path === '/credentials') {
        return Promise.resolve({
          body: {
            files: [
              {
                id: 'codex-only-1',
                auth_index: 'a1b2c3d4',
                provider: 'codex',
                status: 'active',
                email: 'team@example.com',
              },
            ],
          },
        });
      }
      if (req.path === '/config/access/api-keys') {
        return Promise.resolve({ body: ['client-key-codex-only'] });
      }
      return Promise.resolve({ body: {} });
    });
    currentPreferences = makePreferences({
      accountProxyEnabled: true,
      accountProxyConnection: {
        id: 'conn-codex-only',
        kind: 'server',
        url: 'https://codex-only-proxy.example.test',
      },
      defaultWorktreeProvider: 'claude',
    });

    // Claude is the preferred default, but the proxy can't serve Claude, so
    // the create takes the proxy's Codex lane instead of a Claude chat whose
    // first send would fail.
    await expect(
      chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope('cmd-codex-only-proxy', {
          type: 'chat.create_tab',
          tabId: 'tab-codex-only-proxy',
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'applied' });
    const tab = (await service().getState(SCOPE)).tabsFile.tabs.find(
      (candidate) => candidate.id === 'tab-codex-only-proxy',
    );
    expect(tab).toMatchObject({ providerType: 'codex' });
    await jest.advanceTimersByTimeAsync(5_000);
  });

  it('orders remembered lanes by when each one-window create started, so an older create held in preflight cannot overwrite a newer one', async () => {
    jest.useFakeTimers();
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: false },
      degraded: false,
    });
    currentPreferences = makePreferences({ defaultWorktreeProvider: 'claude' });

    // The older create is held at its preferences read.
    let releaseOlder!: () => void;
    let notifyOlderHeld!: () => void;
    const olderHeld = new Promise<void>((resolve) => {
      notifyOlderHeld = resolve;
    });
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    mockReadPreferencesFileDetailed.mockImplementationOnce(async () => {
      notifyOlderHeld();
      await olderGate;
      return {
        preferences: structuredClone(currentPreferences),
        authority: 'ok',
      };
    });
    const older = chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-older-held', {
        type: 'chat.create_tab',
        tabId: 'tab-older-held',
      }),
    );
    await olderHeld;

    // A newer create commits on the Claude lane meanwhile.
    mockNativeAuth.claude = true;
    mockNativeAuth.codex = false;
    await expect(
      chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope('cmd-newer', {
          type: 'chat.create_tab',
          tabId: 'tab-newer',
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'applied' });

    // The older create then resolves the Codex lane and commits last.
    mockNativeAuth.claude = false;
    mockNativeAuth.codex = true;
    releaseOlder();
    await expect(older).resolves.toMatchObject({ outcome: 'applied' });
    const olderTab = (await service().getState(SCOPE)).tabsFile.tabs.find(
      (candidate) => candidate.id === 'tab-older-held',
    );
    expect(olderTab).toMatchObject({ providerType: 'codex' });

    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLaneByScope?.worktree).toBe(
      'claude-native',
    );
    expect(currentPreferences.lastResolvedDefaultLane).toBe('claude-native');
  });

  it('enforces the organization model gateway check on installed Ollama models during one-window create', async () => {
    initOllamaModels([
      {
        id: 'ollama-llama3.2',
        rawModelId: 'llama3.2',
        label: 'Llama 3.2',
        show: { capabilities: ['completion', 'tools'] },
      },
    ]);
    try {
      mockCheckModelGatewayRoute.mockResolvedValueOnce({
        ok: false,
        message:
          'Your organization requires routing through the configured model gateway.',
      });

      const result = await chatCommandHandler(
        makeEvent(ONE_WINDOW_SENDER_ID),
        commandEnvelope('cmd-ollama-gateway-blocked', {
          type: 'chat.create_tab',
          tabId: 'tab-ollama-gateway-blocked',
          model: 'ollama-llama3.2',
        }),
      );
      expect(result).toEqual({
        commandId: 'cmd-ollama-gateway-blocked',
        revision: 0,
        outcome: 'rejected',
        reason:
          'Your organization requires routing through the configured model gateway.',
      });
      expect(mockCheckModelGatewayRoute).toHaveBeenCalledWith(
        'ollama-llama3.2',
        { kind: 'personal' },
      );
      const state = await service().getState(SCOPE);
      expect(state.tabsFile.tabs).toHaveLength(0);
      expect(
        await service().getCommandReceipt({
          ...SCOPE,
          commandId: 'cmd-ollama-gateway-blocked',
        }),
      ).toBeNull();
    } finally {
      initOllamaModels([]);
    }
  });

  it('versions cleared default billing lanes per lane so clearing codex-native does not drop a concurrent claude-native write', async () => {
    jest.useFakeTimers();
    mockNativeAuth.claude = true;
    mockNativeAuth.codex = false;
    mockCreditsContext.mockResolvedValue({
      context: { creditsEligibilityKnown: true, creditsEligible: false },
      degraded: false,
    });
    currentPreferences = makePreferences({
      defaultWorktreeProvider: 'claude',
      defaultChatProvider: 'codex',
      lastResolvedDefaultLane: 'codex-native',
      lastResolvedDefaultLaneByScope: { chat: 'codex-native' },
    });

    let releaseWorktreeClaudeAuth!: (value: boolean) => void;
    let notifyWorktreeAuthEntered!: () => void;
    const worktreeAuthEntered = new Promise<void>((resolve) => {
      notifyWorktreeAuthEntered = resolve;
    });
    let pausedOnce = false;
    mockNativeAuthCheck.mockImplementation((provider) => {
      if (provider === 'claude' && !pausedOnce) {
        pausedOnce = true;
        notifyWorktreeAuthEntered();
        return new Promise<boolean>((resolve) => {
          releaseWorktreeClaudeAuth = resolve;
        });
      }
      return Promise.resolve(mockNativeAuth[provider] === true);
    });

    const createPromise = chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-claude-survives-codex-clear', {
        type: 'chat.create_tab',
        tabId: 'tab-claude-survives-codex-clear',
      }),
    );

    await worktreeAuthEntered;

    // Confirm codex-native unavailable while the claude-native create is in
    // flight (triggers clearStoredLaneDebounced('codex-native')).
    mockNativeAuth.claude = false;
    await resolveLaneAwareDefaultSelection(
      currentPreferences,
      'chat',
      { workspaceId: 'cowork-1' },
      undefined,
      undefined,
      false,
      true,
    );

    mockNativeAuth.claude = true;
    releaseWorktreeClaudeAuth(true);
    const created = await createPromise;
    expect(created).toMatchObject({
      commandId: 'cmd-claude-survives-codex-clear',
      outcome: 'applied',
      entityId: 'tab-claude-survives-codex-clear',
    });

    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLaneByScope).toEqual({
      worktree: 'claude-native',
    });
    expect(currentPreferences.lastResolvedDefaultLane).toBe('claude-native');

    // Clearing claude-native itself still suppresses an older claude-native
    // deferred write captured before the clear.
    const staleVersion = captureDeferredDefaultLaneVersion();
    mockNativeAuth.claude = false;
    await resolveLaneAwareDefaultSelection(
      currentPreferences,
      'worktree',
      { workspaceId: SCOPE.projectId },
      undefined,
      undefined,
      false,
      true,
    );
    rememberResolvedDefaultLane('worktree', 'claude-native', staleVersion);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(currentPreferences.lastResolvedDefaultLaneByScope).toEqual({});
    expect(currentPreferences.lastResolvedDefaultLane).toBeUndefined();
  });

  it('rejects one-window creates for unregistered or concurrently deleted targets without writing storage or preferences, while leaving local creates unchanged', async () => {
    mockNativeAuth.claude = true;
    const filesBefore = storageDir ? readdirSync(storageDir) : [];

    registeredWorkEntries.set(
      APP_ADVISOR_PROJECT_ID,
      new Set(['advisor-entry-1']),
    );
    for (const [commandId, projectId, worktreeId] of [
      ['cmd-unreg-ws', 'unknown-workspace', 'wt-1'],
      ['cmd-unreg-wt', SCOPE.projectId, 'deleted-worktree'],
      ['cmd-unreg-entry', 'cowork-1', 'deleted-entry'],
      ['cmd-advisor-default', APP_ADVISOR_PROJECT_ID, APP_ADVISOR_WORKTREE_ID],
      ['cmd-advisor-entry', APP_ADVISOR_PROJECT_ID, 'advisor-entry-1'],
    ] as const) {
      const result = await chatCommandHandler(makeEvent(ONE_WINDOW_SENDER_ID), {
        schemaVersion: 1,
        commandId,
        projectId,
        worktreeId,
        command: { type: 'chat.create_tab', tabId: 'tab-' + commandId },
      });
      expect(result).toEqual({
        commandId,
        revision: 0,
        outcome: 'rejected',
        reason: ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
      });
    }
    expect(mockReadPreferencesFileDetailed).not.toHaveBeenCalled();
    expect(mockUpdatePreferencesFile).not.toHaveBeenCalled();
    expect(storageDir ? readdirSync(storageDir) : []).toEqual(filesBefore);

    // Target registered at preflight, then deleted concurrently before commit.
    let releaseAuth!: (value: boolean) => void;
    let notifyRaceAuthEntered!: () => void;
    const raceAuthEntered = new Promise<void>((resolve) => {
      notifyRaceAuthEntered = resolve;
    });
    let paused = false;
    mockNativeAuthCheck.mockImplementation((provider) => {
      if (provider === 'claude' && !paused) {
        paused = true;
        notifyRaceAuthEntered();
        return new Promise<boolean>((resolve) => {
          releaseAuth = resolve;
        });
      }
      return Promise.resolve(true);
    });

    const racingCreate = chatCommandHandler(
      makeEvent(ONE_WINDOW_SENDER_ID),
      commandEnvelope('cmd-deleted-mid-preflight', {
        type: 'chat.create_tab',
        tabId: 'tab-deleted-mid-preflight',
      }),
    );

    await raceAuthEntered;

    registeredWorktrees.get(SCOPE.projectId)?.delete(SCOPE.worktreeId);
    releaseAuth(true);

    const racedResult = await racingCreate;
    expect(racedResult).toEqual({
      commandId: 'cmd-deleted-mid-preflight',
      revision: 0,
      outcome: 'rejected',
      reason: ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
    });
    const stateAfterRace = await service().getState(SCOPE);
    expect(stateAfterRace.tabsFile.tabs).toHaveLength(0);
    expect(
      await service().getCommandReceipt({
        ...SCOPE,
        commandId: 'cmd-deleted-mid-preflight',
      }),
    ).toBeNull();
    expect(mockUpdatePreferencesFile).not.toHaveBeenCalled();

    // Local creates remain unchanged (tracked separately in CAN-7990).
    const localCreate = await chatCommandHandler(makeEvent(LOCAL_SENDER_ID), {
      schemaVersion: 1,
      commandId: 'cmd-local-unregistered-unchanged',
      projectId: 'local-only-project',
      worktreeId: 'local-only-worktree',
      command: {
        type: 'chat.create_tab',
        tabId: 'tab-local-unchanged',
        model: DEFAULT_CLAUDE_MODEL,
      },
    });
    expect(localCreate).toMatchObject({
      commandId: 'cmd-local-unregistered-unchanged',
      outcome: 'applied',
      entityId: 'tab-local-unchanged',
    });
  });

  describe('thinking and speed from another computer (CAN-8142)', () => {
    const effects = {
      planMode: jest.fn((): Promise<void> => Promise.resolve()),
      thinkingLevel: jest.fn((): Promise<void> => Promise.resolve()),
      speed: jest.fn((): Promise<void> => Promise.resolve()),
    };
    // Holds the chat's settings lock, as a change already running does.
    let heldLock: Promise<void> | undefined;

    const tab = async (tabId: string): Promise<PersistedChatTab | undefined> =>
      (await service().getState(SCOPE)).tabsFile.tabs.find(
        (candidate) => candidate.id === tabId,
      );
    const seed = async (
      tabId: string,
      fields: Partial<PersistedChatTab>,
    ): Promise<void> => {
      await expect(
        service().command({
          schemaVersion: 1,
          commandId: `seed-${tabId}`,
          ...SCOPE,
          command: {
            type: 'chat.create_tab',
            tabId,
            seedTab: {
              id: tabId,
              title: 'Chat',
              createdAt: '2026-11-30T12:00:00.000Z',
              messages: [],
              ...fields,
            },
          },
        }),
      ).resolves.toMatchObject({ outcome: 'applied' });
    };
    const patch = (
      tabId: string,
      value: Record<string, unknown>,
      senderId = ONE_WINDOW_SENDER_ID,
    ): Promise<ChatCommandResult> =>
      chatCommandHandler(
        makeEvent(senderId),
        commandEnvelope(`modes-${senderId}-${tabId}-${randomUUID()}`, {
          type: 'chat.patch_tab_settings',
          tabId,
          patch: value,
        }),
      );

    beforeEach(async () => {
      for (const effect of Object.values(effects)) effect.mockClear();
      heldLock = undefined;
      setCoreChatSettingsHost(
        createCoreChatSettingsHost({
          withChatSettingsLock: async (_target, work) => {
            await heldLock;
            return work();
          },
          readTab: (target) => tab(target.chatId),
          effects,
          changeModel: () => Promise.reject(new Error('Not in this suite.')),
        }),
      );
      await seed('claude-chat', {
        model: DEFAULT_CLAUDE_MODEL,
        providerType: 'claude',
        executionHarness: 'claude',
      });
      await seed('codex-chat', {
        model: DEFAULT_CODEX_MODEL,
        providerType: 'codex',
        executionHarness: 'codex',
      });
    });

    afterEach(() => {
      setCoreChatSettingsHost(null);
      jest.restoreAllMocks();
    });

    it('commits each through the settings host and applies it to the live session', async () => {
      await expect(
        patch('claude-chat', { modelConfig: { thinkingLevel: 'high' } }),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect((await tab('claude-chat'))?.modelConfig?.thinkingLevel).toBe(
        'high',
      );
      expect(effects.thinkingLevel).toHaveBeenCalledWith(
        { ...SCOPE, chatId: 'claude-chat' },
        'high',
      );

      await expect(
        patch('codex-chat', { modelConfig: { speed: 'fast' } }),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect((await tab('codex-chat'))?.modelConfig?.speed).toBe('fast');
      expect(effects.speed).toHaveBeenCalledWith(
        { ...SCOPE, chatId: 'codex-chat' },
        'fast',
      );
    });

    it.each([
      [
        'a thinking level',
        'claude-chat',
        { modelConfig: { thinkingLevel: 'high' } },
      ],
      ['a speed', 'codex-chat', { modelConfig: { speed: 'fast' } }],
    ] as const)(
      'refuses %s once unpaired while it waited on the settings lock, saving nothing',
      async (_name, tabId, value) => {
        let connected = true;
        commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => connected);
        let release = (): void => undefined;
        heldLock = new Promise<void>((resolve) => {
          release = resolve;
        });
        const before = await tab(tabId);
        const waiting = patch(tabId, value);
        await new Promise<void>((resolve) => setImmediate(resolve));
        connected = false;
        release();

        await expect(waiting).resolves.toMatchObject({ outcome: 'rejected' });
        expect((await tab(tabId))?.modelConfig).toEqual(before?.modelConfig);
        expect(effects.thinkingLevel).not.toHaveBeenCalled();
        expect(effects.speed).not.toHaveBeenCalled();
      },
    );

    it("refuses what the chat can't take, decided on the saved chat", async () => {
      await expect(
        patch('claude-chat', { modelConfig: { speed: 'fast' } }),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REMOTE_SPEED_PROVIDER_REFUSAL,
      });
      expect((await tab('claude-chat'))?.modelConfig?.speed).toBeUndefined();
      expect(effects.speed).not.toHaveBeenCalled();
      // A thinking level the chat's route doesn't support is clamped at turn
      // time, as for this computer's own setters, so it is not refused.
      await expect(
        patch('codex-chat', { modelConfig: { thinkingLevel: 'max' } }),
      ).resolves.toMatchObject({ outcome: 'applied' });

      // This computer's own window is unchanged.
      await expect(
        patch(
          'claude-chat',
          { modelConfig: { speed: 'fast' } },
          LOCAL_SENDER_ID,
        ),
      ).resolves.toMatchObject({ outcome: 'applied' });
    });

    it.each([
      [
        'a thinking level',
        'claude-chat',
        { modelConfig: { thinkingLevel: 'high' } },
      ],
      ['a speed', 'codex-chat', { modelConfig: { speed: 'fast' } }],
    ] as const)(
      "refuses %s while the chat's Claude terminal runs, saving nothing",
      async (_name, tabId, value) => {
        // A terminal of either kind (the terminal golden covers both) takes
        // these only by relaunching, which would end its session there.
        jest
          .spyOn(getClaudeTerminalSessionService(), 'runsLiveTerminal')
          .mockReturnValue(true);
        const before = await tab(tabId);
        await expect(patch(tabId, value)).resolves.toMatchObject({
          outcome: 'rejected',
          reason: REMOTE_TERMINAL_MODES_REFUSAL,
        });
        expect((await tab(tabId))?.modelConfig).toEqual(before?.modelConfig);
        expect(effects.thinkingLevel).not.toHaveBeenCalled();
        expect(effects.speed).not.toHaveBeenCalled();
      },
    );

    it('changes nothing live when a saved change is retried', async () => {
      effects.thinkingLevel.mockImplementationOnce(() =>
        Promise.reject(new Error('The session is busy.')),
      );
      const send = (): Promise<unknown> =>
        chatCommandHandler(
          makeEvent(ONE_WINDOW_SENDER_ID),
          commandEnvelope('retried-thinking', {
            type: 'chat.patch_tab_settings',
            tabId: 'claude-chat',
            patch: { modelConfig: { thinkingLevel: 'high' } },
          }),
        ).catch(() => undefined);
      await send();
      expect((await tab('claude-chat'))?.modelConfig?.thinkingLevel).toBe(
        'high',
      );
      // Only the call whose commit applied the change reaches the session.
      await send();
      expect(effects.thinkingLevel).toHaveBeenCalledTimes(1);
    });

    it("refuses a top-level thinking level change while the chat's terminal runs", async () => {
      // An older chat's level, and the one a separate Remote Control window
      // can send, live outside modelConfig; the terminal reads either.
      await seed('legacy-claude-chat', {
        model: DEFAULT_CLAUDE_MODEL,
        providerType: 'claude',
        executionHarness: 'claude',
        thinkingLevel: 'low',
      });
      jest
        .spyOn(getClaudeTerminalSessionService(), 'runsLiveTerminal')
        .mockReturnValue(true);
      await expect(
        service().command(
          {
            schemaVersion: 1,
            commandId: 'top-level-thinking',
            ...SCOPE,
            command: {
              type: 'chat.patch_tab_settings',
              tabId: 'legacy-claude-chat',
              patch: { thinkingLevel: 'high' },
            },
          },
          { remoteController: true },
        ),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REMOTE_TERMINAL_MODES_REFUSAL,
      });
      expect((await tab('legacy-claude-chat'))?.thinkingLevel).toBe('low');
    });

    it("takes a legacy chat's current thinking level and fast mode as no change", async () => {
      // An older chat keeps these outside modelConfig, as the terminal reads.
      await seed('legacy-cursor-chat', {
        model: 'cursor-fixture-model',
        providerType: 'cursor',
        executionHarness: 'cursor',
        thinkingLevel: 'high',
        codexFastModeEnabled: true,
      });
      for (const value of [
        { modelConfig: { thinkingLevel: 'high' } },
        { modelConfig: { speed: 'fast' } },
      ]) {
        await expect(patch('legacy-cursor-chat', value)).resolves.toMatchObject(
          { outcome: 'applied' },
        );
      }
    });

    it('changes nothing live for a chat it did not save to, paired or not', async () => {
      for (const connected of [true, false]) {
        commitGuardBySender.set(ONE_WINDOW_SENDER_ID, () => connected);
        for (const value of [
          { modelConfig: { thinkingLevel: 'high' } },
          { modelConfig: { speed: 'fast' } },
        ]) {
          const result = await patch('missing-chat', value);
          expect(result.outcome).not.toBe('applied');
        }
      }
      expect(effects.thinkingLevel).not.toHaveBeenCalled();
      expect(effects.speed).not.toHaveBeenCalled();
    });

    it('refuses Ultra fast for a Codex chat in Auto, which Auto routing cannot honor', async () => {
      await seed('codex-auto-chat', {
        model: DEFAULT_CODEX_MODEL,
        providerType: 'codex',
        executionHarness: 'codex',
        modelSelectionMode: 'auto',
      });
      const result = await patch('codex-auto-chat', {
        modelConfig: { speed: 'ultrafast' },
      });
      expect(result.outcome).toBe('rejected');
      expect(result.reason).toMatch(/Ultra fast/);
      expect(
        (await tab('codex-auto-chat'))?.modelConfig?.speed,
      ).toBeUndefined();
      expect(effects.speed).not.toHaveBeenCalled();
      // Fast is fine under Auto.
      await expect(
        patch('codex-auto-chat', { modelConfig: { speed: 'fast' } }),
      ).resolves.toMatchObject({ outcome: 'applied' });
    });

    it("refuses a hosted controller's legacy fast mode on a chat not on Codex", async () => {
      await expect(
        service().command(
          {
            schemaVersion: 1,
            commandId: 'hosted-fast-mode',
            ...SCOPE,
            command: {
              type: 'chat.patch_tab_settings',
              tabId: 'claude-chat',
              patch: { modelConfig: { fastMode: true } },
            },
          },
          { remoteController: true },
        ),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: REMOTE_SPEED_PROVIDER_REFUSAL,
      });
      expect((await tab('claude-chat'))?.modelConfig?.fastMode).toBeUndefined();
    });

    it('allows only one thinking or speed setting under `modes`, never plan mode', () => {
      const allowed = (
        value: unknown,
        capabilities: readonly string[] = ['modes'],
      ): boolean =>
        oneWindowInvocationAllowed(
          IPC_CHANNELS.chatCommand,
          [
            commandEnvelope('listed', {
              type: 'chat.patch_tab_settings',
              tabId: 'claude-chat',
              patch: value,
            }),
          ],
          new Set(capabilities),
        );
      expect(allowed({ modelConfig: { thinkingLevel: 'low' } })).toBe(true);
      expect(allowed({ modelConfig: { speed: 'ultrafast' } })).toBe(true);
      // One setting per patch, so each remote call makes one live change.
      expect(
        allowed({
          planMode: true,
          modelConfig: { thinkingLevel: 'high' },
        }),
      ).toBe(false);
      expect(
        allowed({ modelConfig: { thinkingLevel: 'high', speed: 'fast' } }),
      ).toBe(false);
      // A host that doesn't announce `modes` serves none of them.
      expect(
        allowed({ modelConfig: { thinkingLevel: 'low' } }, ['settings']),
      ).toBe(false);
      // Plan mode stays off until its launch state is designed (CAN-8360).
      expect(allowed({ planMode: true })).toBe(false);
      expect(allowed({ planMode: true }, ['settings', 'modes'])).toBe(false);
      // Never mixed with Auto or plugins, which stay under `settings`.
      expect(
        allowed(
          { modelConfig: { thinkingLevel: 'low' }, modelSelectionMode: 'auto' },
          ['settings', 'modes'],
        ),
      ).toBe(false);
      expect(allowed({ modelSelectionMode: 'auto' })).toBe(false);
      // Exact keys and values.
      for (const refused of [
        {},
        { planMode: 'yes' },
        { modelConfig: {} },
        { modelConfig: { fastMode: true } },
        { modelConfig: { thinkingLevel: 'enormous' } },
        { modelConfig: { speed: 'warp' } },
        { modelConfig: 'high' },
        { thinkingLevel: 'high' },
      ])
        expect(allowed(refused)).toBe(false);
    });
  });
});
